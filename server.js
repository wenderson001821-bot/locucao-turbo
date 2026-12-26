// Turbinador - fica na frente dos servidores de locucao (BR e MX) e resolve:
//   1) timeout do Leona: responde na hora e grava em segundo plano
//   2) AUDIO_CLOUD_NORMALIZE_FAILED: entrega OGG/Opus (voz nativa do WhatsApp)
// BR: POST /gerar-audio-async {texto, idioma, modo, musica?, voz?} -> {audio_url:"/audio/<id>.ogg", job_id}
// MX: POST /mx/gerar  (mesmo corpo de /api/wa/gerar) -> {ok, id, muestra_url}  (na hora)
//     POST /mx/final  id=<id>                        -> {ok, id, final_url}
// GET|HEAD /audio/<id>.ogg -> espera ficar pronto (ate ~110s) e entrega o audio

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BACKEND = (process.env.BACKEND_URL || 'https://locucao-ja-production.up.railway.app').replace(/\/+$/, '');
const BACKEND_MX = (process.env.BACKEND_MX_URL || 'https://locucion-ya-mx-production.up.railway.app').replace(/\/+$/, '');
const PORT = process.env.PORT || 3000;
const DIR = process.env.DATA_DIR || path.join(os.tmpdir(), 'turbo');
const GUARDA_MS = 5 * 24 * 60 * 60 * 1000; // guarda os audios por 5 dias
const ESPERA_MS = 110000;
const MAX_CORPO = 64 * 1024;
fs.mkdirSync(DIR, { recursive: true });

const jobs = new Map(); // id -> { status, arquivo?, contentType?, mxId?, err?, t }

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const metaPath = (id) => path.join(DIR, id + '.json');

function salvar(id, job) {
  jobs.set(id, job);
  if (job.status !== 'pending') {
    try { fs.writeFileSync(metaPath(id), JSON.stringify(job)); } catch (e) { console.error('meta: ' + e); }
  }
}
// recupera o que ja estava em disco (se o servico reiniciar)
for (const f of fs.readdirSync(DIR)) {
  if (!f.endsWith('.json')) continue;
  try { jobs.set(f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))); } catch (e) {}
}

function toOggOpus(buf) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-i', 'pipe:0', '-vn', '-c:a', 'libopus', '-b:a', '48k', '-ar', '48000', '-ac', '1', '-f', 'ogg', 'pipe:1']);
    const chunks = [];
    let log = '';
    ff.stdout.on('data', (c) => chunks.push(c));
    ff.stderr.on('data', (c) => { log += c; });
    ff.on('error', (e) => reject(new Error('ffmpeg nao executou: ' + e.message)));
    ff.on('close', (code) => (code === 0 && chunks.length)
      ? resolve(Buffer.concat(chunks))
      : reject(new Error('ffmpeg saiu com ' + code + ': ' + log.slice(-300))));
    ff.stdin.on('error', () => {});
    ff.stdin.end(buf);
  });
}

async function baixarEConverter(url) {
  const a = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!a.ok) throw new Error('download audio HTTP ' + a.status);
  return toOggOpus(Buffer.from(await a.arrayBuffer()));
}

async function pedir(url, opts) {
  const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(180000), ...opts });
  const txt = await r.text();
  let j = null;
  try { j = JSON.parse(txt); } catch (e) {}
  if (!r.ok || !j) throw new Error('backend HTTP ' + r.status + ': ' + txt.slice(0, 200));
  return j;
}

// roda em segundo plano; uma segunda tentativa se a primeira falhar
async function processar(id, obter) {
  for (let n = 1; n <= 2; n++) {
    try {
      const { url, mxId } = await obter();
      const ogg = await baixarEConverter(url);
      const arquivo = path.join(DIR, id + '.ogg');
      fs.writeFileSync(arquivo, ogg);
      salvar(id, { status: 'done', arquivo, contentType: 'audio/ogg', mxId, t: Date.now() });
      console.log('[' + id + '] pronto: ' + ogg.length + 'B');
      return;
    } catch (e) {
      console.error('[' + id + '] tentativa ' + n + ' falhou: ' + e);
      if (n === 2) salvar(id, { status: 'error', err: String(e), t: Date.now() });
    }
  }
}

function novoJob(obter) {
  const id = uid();
  salvar(id, { status: 'pending', t: Date.now() });
  processar(id, obter);
  return id;
}

async function esperar(id) {
  const fim = Date.now() + ESPERA_MS;
  for (;;) {
    const job = jobs.get(id);
    if (!job || job.status !== 'pending' || Date.now() > fim) return job;
    await new Promise((r) => setTimeout(r, 500));
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const partes = [];
    let n = 0;
    req.on('data', (c) => { n += c.length; if (n > MAX_CORPO) { reject(new Error('corpo grande demais')); req.destroy(); } else partes.push(c); });
    req.on('end', () => resolve(Buffer.concat(partes).toString('utf8')));
    req.on('error', reject);
  });
}

const json = (res, code, o) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(o));
};
const texto = (res, code, s) => {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(s);
};
const base = (req) => 'https://' + (process.env.RAILWAY_PUBLIC_DOMAIN || req.headers.host);

async function tratar(req, res) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;

  if (req.method === 'POST' && p === '/gerar-audio-async') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { erro: 'JSON invalido' }); }
    if (!body || !String(body.texto || '').trim()) return json(res, 400, { erro: 'texto vazio' });
    const id = novoJob(async () => {
      const j = await pedir(BACKEND + '/api/gerar-audio', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!j.audio_url) throw new Error('backend sem audio_url');
      return { url: new URL(j.audio_url, BACKEND).href };
    });
    return json(res, 200, { audio_url: '/audio/' + id + '.ogg', job_id: id });
  }

  if (req.method === 'POST' && p === '/mx/gerar') {
    const raw = await readBody(req);
    const m = raw.match(/^texto=([\s\S]*)$/m);
    if (!m || !m[1].replace(/\[[^\]]*\]/g, '').trim()) return json(res, 400, { ok: false, erro: 'texto vazio' });
    const id = novoJob(async () => {
      const j = await pedir(BACKEND_MX + '/api/wa/gerar', { headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: raw });
      if (!j.id || !j.muestra_url) throw new Error('backend MX sem muestra_url');
      return { url: j.muestra_url, mxId: j.id };
    });
    return json(res, 200, { ok: true, id, muestra_url: base(req) + '/audio/' + id + '.ogg' });
  }

  if (req.method === 'POST' && p === '/mx/final') {
    const m = (await readBody(req)).match(/^id=([a-z0-9]+)\s*$/im);
    const orig = m && jobs.get(m[1]);
    if (!orig) return json(res, 404, { ok: false, erro: 'id nao encontrado' });
    const id = novoJob(async () => {
      const pronto = await esperar(m[1]);
      if (!pronto || !pronto.mxId) throw new Error('gravacao original nao ficou pronta');
      const j = await pedir(BACKEND_MX + '/api/wa/final', { headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'id=' + pronto.mxId });
      if (!j.final_url) throw new Error('backend MX sem final_url');
      return { url: j.final_url, mxId: pronto.mxId };
    });
    return json(res, 200, { ok: true, id, final_url: base(req) + '/audio/' + id + '.ogg' });
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/audio/')) {
    const id = p.slice(7).replace(/\.(ogg|mp3)$/i, '');
    const job = await esperar(id);
    if (!job) return texto(res, 404, 'audio nao encontrado');
    if (job.status === 'error') return texto(res, 502, 'erro na geracao');
    if (job.status === 'pending') return texto(res, 504, 'timeout esperando o audio');
    let buf;
    try { buf = fs.readFileSync(job.arquivo); } catch (e) { return texto(res, 404, 'audio nao encontrado'); }
    res.writeHead(200, { 'Content-Type': job.contentType, 'Content-Length': buf.length });
    return res.end(req.method === 'HEAD' ? undefined : buf);
  }

  if (p === '/health' || p === '/') return texto(res, 200, 'turbinador v3 ok (ogg/opus, BR+MX)');
  return texto(res, 404, 'not found');
}

const server = http.createServer((req, res) => {
  tratar(req, res).catch((e) => {
    console.error('erro na rota: ' + e);
    if (!res.headersSent && !res.destroyed) json(res, 500, { erro: 'erro interno' });
  });
});

setInterval(() => {
  const corte = Date.now() - GUARDA_MS;
  for (const [id, j] of jobs) if (j.t < corte) {
    jobs.delete(id);
    for (const f of [j.arquivo, metaPath(id)]) if (f) fs.rm(f, { force: true }, () => {});
  }
}, 600000).unref();

server.listen(PORT, () => console.log('turbinador v3 na porta ' + PORT));
