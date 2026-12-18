// Turbinador â fica na frente do backend locucao-ja e resolve o timeout do Leona.
// Fluxo:
//   POST /gerar-audio-async {texto, idioma, modo, musica?}  -> responde NA HORA com {audio_url:"/audio/<id>.mp3"}
//                                                              e dispara a geracao em segundo plano.
//   GET  /audio/<id>.mp3  -> segura ate ficar pronto (long-poll ate ~110s) e entrega o MP3.
// Nao mexe no backend atual: so chama /api/gerar-audio dele por HTTP.

const http = require('http');

const BACKEND = (process.env.BACKEND_URL || 'https://locucao-ja-production.up.railway.app').replace(/\/+$/, '');
const PORT = process.env.PORT || 3000;

// jobid -> { status:'pending'|'done'|'error', buf, contentType, err, t }
const jobs = new Map();

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

async function generate(jobid, body) {
  try {
    const r = await fetch(BACKEND + '/api/gerar-audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!j || !j.audio_url) throw new Error('backend sem audio_url: ' + JSON.stringify(j));
    const audioUrl = j.audio_url.startsWith('http') ? j.audio_url : BACKEND + j.audio_url;
    const a = await fetch(audioUrl);
    if (!a.ok) throw new Error('download audio HTTP ' + a.status);
    const buf = Buffer.from(await a.arrayBuffer());
    jobs.set(jobid, { status: 'done', buf, contentType: a.headers.get('content-type') || 'audio/mpeg', t: Date.now() });
    console.log('[job ' + jobid + '] pronto (' + buf.length + ' bytes)');
  } catch (e) {
    jobs.set(jobid, { status: 'error', err: String(e), t: Date.now() });
    console.error('[job ' + jobid + '] erro: ' + e);
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');

  if (req.method === 'POST' && u.pathname === '/gerar-audio-async') {
    const raw = await readBody(req);
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (e) {}
    const jobid = uid();
    jobs.set(jobid, { status: 'pending', t: Date.now() });
    generate(jobid, body); // dispara e nao espera
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ audio_url: '/audio/' + jobid + '.mp3', job_id: jobid }));
    console.log('[job ' + jobid + '] iniciado modo=' + (body.modo || '?'));
    return;
  }

  if (req.method === 'GET' && u.pathname.startsWith('/audio/')) {
    const jobid = u.pathname.slice('/audio/'.length).replace(/\.mp3$/i, '');
    const deadline = Date.now() + 110000; // long-poll ate 110s
    while (Date.now() < deadline) {
      const job = jobs.get(jobid);
      if (job && job.status === 'done') {
        res.writeHead(200, { 'Content-Type': job.contentType, 'Content-Length': job.buf.length });
        return res.end(job.buf);
      }
      if (job && job.status === 'error') {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        return res.end('erro na geracao: ' + job.err);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    res.writeHead(504, { 'Content-Type': 'text/plain' });
    return res.end('timeout esperando o audio');
  }

  if (u.pathname === '/health' || u.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('turbinador ok -> ' + BACKEND);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

// limpa jobs velhos (mais de 15 min) a cada 2 min
setInterval(() => {
  const cut = Date.now() - 15 * 60 * 1000;
  for (const [k, v] of jobs) if (v.t < cut) jobs.delete(k);
}, 120000);

server.listen(PORT, () => console.log('turbinador na porta ' + PORT + ' -> ' + BACKEND));
