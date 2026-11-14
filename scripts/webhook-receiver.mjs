#!/usr/bin/env node
// Receptor de prueba LOCAL para los webhooks de Growthfy (imita a la rutina de «Growthfy Watch»). Sin dependencias. Nunca usar receptores públicos.
//
//   node scripts/webhook-receiver.mjs --port 8787 --auth "Bearer test-key" [--hmac <secreto>] [--fail=500|401|down] [--host 127.0.0.1]
//
//   POST /hook  compara Authorization con --auth en tiempo constante (401 si no coincide). Con --hmac verifica también X-Growthfy-Signature
//               (t=<unix>,v1=<hex> = HMAC-SHA256(secreto, "<t>.<body>"), hasta 5 minutos de diferencia).
//   --fail=500  responde 500 · --fail=401 responde 401 · --fail=down corta la conexión sin responder (receptor caído).
//   Imprime cada evento (tipo, id, entidad, url) y avisa «duplicado» si repite un id. GET /events devuelve lo recibido (para pruebas).
// La key no se imprime nunca.
import { createServer } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function parseArgs(argv) {
  const o = { port: 8787, host: '127.0.0.1', auth: '', hmac: '', fail: '' };
  for (let i = 0; i < argv.length; i++) {
    const [k, inline] = argv[i].split(/=(.*)/s);
    const val = () => (inline !== undefined ? inline : argv[++i]);
    if (k === '--port') o.port = Number(val());
    else if (k === '--host') o.host = val();
    else if (k === '--auth') o.auth = val();
    else if (k === '--hmac') o.hmac = val();
    else if (k === '--fail') o.fail = val();
  }
  return o;
}

/** Igualdad en tiempo constante (compara los SHA-256: mismo largo siempre). */
export function safeEqual(a, b) {
  const h = s => createHash('sha256').update(String(s ?? '')).digest();
  return timingSafeEqual(h(a), h(b)) && String(a ?? '').length === String(b ?? '').length;
}

export function verifySignature(header, body, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(header || ''));
  if (!m) return false;
  if (Math.abs(nowSec - Number(m[1])) > 300) return false;
  const want = createHmac('sha256', secret).update(`${m[1]}.${body}`).digest('hex');
  return safeEqual(want, m[2]);
}

export function startReceiver(opts, log = console.log) {
  const seen = new Set(), events = [];
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(events));
    }
    if (req.method !== 'POST' || req.url !== '/hook') { res.writeHead(404); return res.end(); }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', d => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      if (opts.fail === 'down') { req.socket.destroy(); log('  ✗ caído (--fail=down): conexión cortada'); return; }
      if (!safeEqual(req.headers.authorization, opts.auth)) { res.writeHead(401); res.end('{"error":"unauthorized"}'); log('  ✗ 401 Authorization no coincide'); return; }
      if (opts.hmac && !verifySignature(req.headers['x-growthfy-signature'], body, opts.hmac)) {
        res.writeHead(401); res.end('{"error":"bad signature"}'); log('  ✗ 401 firma HMAC inválida'); return;
      }
      if (opts.fail === '500' || opts.fail === '401') { res.writeHead(Number(opts.fail)); res.end(); log(`  ✗ ${opts.fail} simulado (--fail)`); return; }
      let ev;
      try { ev = JSON.parse(body); } catch { res.writeHead(400); res.end(); log('  ✗ 400 cuerpo inválido'); return; }
      const dup = seen.has(ev.id); seen.add(ev.id);
      events.push({ ...ev, _duplicate: dup, _headers: { event: req.headers['x-growthfy-event'], id: req.headers['x-growthfy-event-id'], signed: !!req.headers['x-growthfy-signature'] } });
      log(`  ${dup ? '↺ duplicado' : '✓'} ${ev.event_type}  ${ev.id}  ${ev.entity?.type}:${ev.entity?.name ?? ''}  ${ev.url ?? ''}`);
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}');
    });
  });
  return new Promise(resolve => server.listen(opts.port, opts.host, () => resolve({ server, events, port: server.address().port })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.auth) { console.error('Falta --auth "<valor del header Authorization>"'); process.exit(2); }
  const { port } = await startReceiver(opts);
  console.log(`Receptor de webhooks en http://${opts.host}:${port}/hook${opts.hmac ? ' (verifica HMAC)' : ''}${opts.fail ? ` · simulando --fail=${opts.fail}` : ''}`);
}
