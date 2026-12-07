// Webhooks salientes hacia «Growthfy Watch»: armado del POST, firma opcional, tabla de reintentos, lote sin cortarse y sin filtrar la key
// (supabase/functions/webhook-dispatch/webhook.js) y el receptor local de prueba (scripts/webhook-receiver.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as W from '../supabase/functions/webhook-dispatch/webhook.js';
import { startReceiver, verifySignature, safeEqual, parseArgs } from '../scripts/webhook-receiver.mjs';

const MIGRATION = readFileSync(new URL('../supabase/migrations/20261207000100_webhooks.sql', import.meta.url), 'utf8');
const DOC = readFileSync(new URL('../docs/WEBHOOKS.md', import.meta.url), 'utf8');
const KEY = 'Bearer sk-watch-ultra-secreta-123';
const ID = '0b6c1c9e-1111-4222-8333-944455556666';
const ENV = { WATCH_WEBHOOK_URL: 'http://127.0.0.1:8787/hook', WATCH_WEBHOOK_AUTH: KEY, APP_URL: 'https://app.test/' };
const ev = (over = {}) => ({
  id: ID, event_type: 'task.updated', attempts: 1,
  payload: { id: ID, version: 1, event_type: 'task.updated', entity: { type: 'task', id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Grilla' }, path: '#/tareas/aaaaaaaa-0000-4000-8000-000000000001' },
  ...over,
});

test('los tipos de evento de la base están documentados en docs/WEBHOOKS.md', () => {
  const types = MIGRATION.match(/webhook_event_type_check CHECK \(event_type IN \(([\s\S]*?)\)\)/)[1].match(/'([a-z_.]+)'/g).map(s => s.slice(1, -1));
  assert.equal(types.length, 10);
  for (const t of types) assert.ok(DOC.includes('`' + t + '`'), 'falta documentar ' + t);
});

test('appLink: APP_URL + ruta interna (con id), nunca una URL arbitraria', () => {
  assert.equal(W.appLink('https://app.test/', '#/tareas/aaaaaaaa-0000-4000-8000-000000000001'), 'https://app.test/#/tareas/aaaaaaaa-0000-4000-8000-000000000001');
  assert.equal(W.appLink('https://app.test', '#/conexiones'), 'https://app.test/#/conexiones');
  assert.equal(W.appLink('https://app.test', 'https://malo.test'), 'https://app.test/#/inicio');
  assert.equal(W.appLink('https://app.test', '#/tareas/../../x'), 'https://app.test/#/inicio');
  assert.equal(W.appLink('', '#/tareas'), '');
  assert.equal(W.appLink('javascript:alert(1)', '#/tareas'), '');
});

test('buildRequest: Authorization tal cual, headers del evento, url absoluta y sin la ruta', async () => {
  const r = await W.buildRequest(ev(), ENV);
  assert.equal(r.url, ENV.WATCH_WEBHOOK_URL);
  assert.equal(r.method, 'POST');
  assert.equal(r.headers.Authorization, KEY, 'se manda sin tocar');
  assert.equal(r.headers['Content-Type'], 'application/json');
  assert.equal(r.headers['X-Growthfy-Event'], 'task.updated');
  assert.equal(r.headers['X-Growthfy-Event-Id'], ID);
  assert.equal(r.headers['X-Growthfy-Signature'], undefined, 'sin secreto no hay firma');
  const body = JSON.parse(r.body);
  assert.equal(body.url, 'https://app.test/#/tareas/aaaaaaaa-0000-4000-8000-000000000001');
  assert.equal(body.path, undefined);
  assert.equal(body.id, ID);
  assert.ok(!r.body.includes(KEY), 'la key no va en el cuerpo');
  const noKeyAuth = await W.buildRequest(ev(), { ...ENV, WATCH_WEBHOOK_AUTH: 'Token abc' });
  assert.equal(noKeyAuth.headers.Authorization, 'Token abc', 'no se le agrega «Bearer»');
});

test('HMAC opcional: t=<unix>,v1=<hex> de "<t>.<body>", verificable por el receptor', async () => {
  const now = 1_763_000_000_000;
  const r = await W.buildRequest(ev(), { ...ENV, WATCH_WEBHOOK_HMAC_SECRET: 'hmac-secreto' }, now);
  const sig = r.headers['X-Growthfy-Signature'];
  assert.match(sig, /^t=1763000000,v1=[0-9a-f]{64}$/);
  assert.ok(verifySignature(sig, r.body, 'hmac-secreto', 1_763_000_010));
  assert.ok(!verifySignature(sig, r.body + ' ', 'hmac-secreto', 1_763_000_010), 'otro cuerpo no verifica');
  assert.ok(!verifySignature(sig, r.body, 'otro', 1_763_000_010), 'otro secreto no verifica');
  assert.ok(!verifySignature(sig, r.body, 'hmac-secreto', 1_763_001_000), 'vieja (> 5 min) no verifica');
});

test('configured: hace falta la URL y la key', () => {
  assert.ok(W.configured(ENV));
  assert.ok(!W.configured({ ...ENV, WATCH_WEBHOOK_URL: '' }));
  assert.ok(!W.configured({ ...ENV, WATCH_WEBHOOK_AUTH: '  ' }));
  assert.ok(!W.configured({ ...ENV, WATCH_WEBHOOK_URL: 'ftp://x' }));
});

test('tabla de reintentos: 2xx delivered; red/408/429/5xx 20; 401/403 6; otros 4xx 3 (igual que la base)', () => {
  assert.equal(W.classify(200), 'delivered');
  assert.equal(W.classify(204, 19), 'delivered');
  for (const s of [null, 0, 408, 429, 500, 502, 503]) { assert.equal(W.classify(s, 19), 'retry', String(s)); assert.equal(W.classify(s, 20), 'dead', String(s)); }
  for (const s of [401, 403]) { assert.equal(W.classify(s, 5), 'retry'); assert.equal(W.classify(s, 6), 'dead'); }
  for (const s of [400, 404, 410, 422, 301]) { assert.equal(W.classify(s, 2), 'retry'); assert.equal(W.classify(s, 3), 'dead'); }
  assert.deepEqual([1, 2, 3, 5, 6, 10].map(W.backoffMinutes), [2, 4, 8, 32, 60, 60]);
  // la base usa los mismos topes
  assert.match(MIGRATION, /p_code IS NULL OR p_code = 0 OR p_code IN \(408, 429\) OR p_code BETWEEN 500 AND 599 THEN 20\s+WHEN p_code IN \(401, 403\) THEN 6\s+ELSE 3/);
});

test('errorText: genérico, nunca el cuerpo ni la key', () => {
  assert.equal(W.errorText(401), 'Autorización rechazada (401)');
  assert.equal(W.errorText(403), 'Autorización rechazada (403)');
  assert.equal(W.errorText(500), 'HTTP 500');
  assert.equal(W.errorText(null, Object.assign(new Error('x'), { name: 'TimeoutError' })), 'Sin respuesta del receptor (timeout)');
  assert.equal(W.errorText(null, new TypeError('fetch failed ' + KEY)), 'Sin respuesta del receptor (error de red)');
  assert.equal(W.redact('error con ' + KEY + ' adentro', [KEY]), 'error con [oculto] adentro');
});

const fakeMark = (calls, finals = {}) => async (id, ok, code, error) => { calls.push({ id, ok, code, error }); return finals[id] || (ok ? 'delivered' : 'queued'); };

test('processBatch: un error no corta el lote y la key no aparece en resultados ni errores', async () => {
  const calls = [], sent = [];
  const items = ['1', '2', '3', '4'].map(n => ev({ id: n }));
  const send = async (req) => {
    sent.push(req);
    if (req.headers['X-Growthfy-Event-Id'] === '2') throw new Error('se cayó con ' + KEY);
    if (req.headers['X-Growthfy-Event-Id'] === '3') return { status: 401 };
    return { status: 200 };
  };
  const r = await W.processBatch(items, { env: ENV, send, mark: fakeMark(calls, { 3: 'dead' }) });
  assert.equal(sent.length, 4, 'se intentan todos');
  assert.deepEqual({ d: r.delivered, r: r.retried, x: r.dead, a: r.aborted }, { d: 2, r: 1, x: 1, a: false });
  assert.deepEqual(calls.map(c => [c.id, c.ok, c.code]), [['1', true, 200], ['2', false, null], ['3', false, 401], ['4', true, 200]]);
  assert.equal(calls[1].error, 'Sin respuesta del receptor (error de red)');
  assert.equal(calls[2].error, 'Autorización rechazada (401)');
  assert.ok(!JSON.stringify(r).includes('sk-watch'), 'resultados sin la key');
  assert.ok(!JSON.stringify(calls).includes('sk-watch'), 'errores sin la key');
  assert.ok(sent.every(s => s.headers.Authorization === KEY));
});

test('processBatch: si se cae marcar, sigue con el resto', async () => {
  const calls = [];
  const mark = async (id, ok, code, error) => { calls.push(id); if (id === '1') throw new Error('PostgREST 500 ' + KEY); return 'delivered'; };
  const r = await W.processBatch([ev({ id: '1' }), ev({ id: '2' })], { env: ENV, send: async () => ({ status: 200 }), mark });
  assert.deepEqual(calls, ['1', '2']);
  assert.deepEqual([r.delivered, r.retried], [1, 1]);
  assert.ok(!JSON.stringify(r).includes('sk-watch'));
});

test('processBatch: receptor caído (3 fallos de red seguidos al empezar) corta la corrida', async () => {
  const calls = []; let sends = 0;
  const items = ['1', '2', '3', '4', '5'].map(n => ev({ id: n }));
  const r = await W.processBatch(items, { env: ENV, send: async () => { sends++; throw new TypeError('fetch failed'); }, mark: fakeMark(calls) });
  assert.equal(sends, 3, 'no sigue intentando');
  assert.ok(r.aborted);
  assert.equal(calls.length, 5, 'el resto se marca para reintentar con backoff');
  assert.deepEqual(calls.slice(3).map(c => [c.ok, c.code, c.error]), [[false, null, 'Sin respuesta del receptor (corrida cortada)'], [false, null, 'Sin respuesta del receptor (corrida cortada)']]);
  // un fallo de red entre envíos buenos no corta
  let i = 0;
  const r2 = await W.processBatch(items, { env: ENV, send: async () => { if (i++ === 1) throw new TypeError('fetch failed'); return { status: 200 }; }, mark: fakeMark([]) });
  assert.ok(!r2.aborted);
  assert.equal(r2.delivered, 4);
});

test('receptor local: Authorization en tiempo constante, 401 si no coincide, duplicados y caídas', async () => {
  assert.ok(safeEqual('a', 'a')); assert.ok(!safeEqual('a', 'b')); assert.ok(!safeEqual('a', undefined));
  assert.deepEqual(parseArgs(['--port', '9', '--auth', 'Bearer x y', '--fail=down']), { port: 9, host: '127.0.0.1', auth: 'Bearer x y', hmac: '', fail: 'down' });
  const quiet = () => {};
  const ok = await startReceiver({ port: 0, host: '127.0.0.1', auth: KEY, hmac: 'h', fail: '' }, quiet);
  const down = await startReceiver({ port: 0, host: '127.0.0.1', auth: KEY, hmac: '', fail: 'down' }, quiet);
  const env = { ...ENV, WATCH_WEBHOOK_URL: `http://127.0.0.1:${ok.port}/hook`, WATCH_WEBHOOK_HMAC_SECRET: 'h' };
  const send = async (q) => { const res = await fetch(q.url, { method: q.method, headers: q.headers, body: q.body }); await res.text(); return { status: res.status }; };
  try {
    const calls = [];
    const r = await W.processBatch([ev(), ev(), ev({ id: 'x2', payload: { ...ev().payload, id: 'x2' } })], { env, send, mark: fakeMark(calls) });
    assert.equal(r.delivered, 3);
    assert.deepEqual(ok.events.map(e => e._duplicate), [false, true, false], 'el mismo id dos veces se marca duplicado');
    assert.equal(ok.events[0].url, 'https://app.test/#/tareas/aaaaaaaa-0000-4000-8000-000000000001');
    assert.ok(ok.events[0]._headers.signed);
    const bad = await W.processBatch([ev()], { env: { ...env, WATCH_WEBHOOK_AUTH: 'Bearer otra' }, send, mark: fakeMark(calls) });
    assert.equal(calls.at(-1).code, 401);
    assert.equal(calls.at(-1).error, 'Autorización rechazada (401)');
    assert.equal(bad.retried, 1);
    const unsigned = await W.processBatch([ev()], { env: { ...env, WATCH_WEBHOOK_HMAC_SECRET: '' }, send, mark: fakeMark(calls) });
    assert.equal(unsigned.retried, 1, 'sin firma, el receptor con --hmac responde 401');
    const fell = await W.processBatch([ev(), ev(), ev(), ev()], { env: { ...env, WATCH_WEBHOOK_URL: `http://127.0.0.1:${down.port}/hook` }, send, mark: fakeMark(calls) });
    assert.ok(fell.aborted, 'caído: corta la corrida');
  } finally {
    ok.server.close(); down.server.close();
  }
});

// 20261208000100_mcp_watch_reads: content.rescheduled y los campos alineados con list_content_calendar del MCP.
const WATCH = readFileSync(new URL('../supabase/migrations/20261208000100_mcp_watch_reads.sql', import.meta.url), 'utf8');

test('content.rescheduled: tipo propio, los 10 de antes siguen y todos están documentados', () => {
  const types = WATCH.match(/webhook_event_type_check CHECK \(event_type IN \(([\s\S]*?)\)\)/)[1].match(/'([a-z_.]+)'/g).map(s => s.slice(1, -1));
  const before = MIGRATION.match(/webhook_event_type_check CHECK \(event_type IN \(([\s\S]*?)\)\)/)[1].match(/'([a-z_.]+)'/g).map(s => s.slice(1, -1));
  assert.equal(types.length, 11);
  assert.deepEqual(types.filter(t => !before.includes(t)), ['content.rescheduled']);
  for (const t of before) assert.ok(types.includes(t), 'se mantiene ' + t);
  for (const t of types) assert.ok(DOC.includes('`' + t + '`'), 'falta documentar ' + t);
  assert.match(WATCH, /r := NEW; v_type := 'content\.rescheduled';/, 'la reprogramación sale como content.rescheduled');
  for (const k of ['calendar_status', 'status_label', 'published_at']) assert.ok(DOC.includes('`' + k + '`'), 'falta documentar ' + k);
});

test('estados del calendario: los mismos seis en la base, el catálogo del MCP y docs/WEBHOOKS.md', () => {
  const fn = WATCH.match(/FUNCTION private\.content_calendar_status[\s\S]*?\$\$([\s\S]*?)\$\$/)[1];
  const mapped = [...fn.matchAll(/WHEN '([a-z_]+)' THEN '([a-z_]+)'/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(mapped.map(m => m[0]).sort(), ['approved', 'changes_requested', 'client_review', 'idea', 'in_progress', 'internal_review', 'published', 'scheduled']);
  const cal = [...new Set(mapped.map(m => m[1]))].sort();
  assert.deepEqual(cal, ['approved', 'draft', 'pending_approval', 'published', 'rejected', 'scheduled']);
  const tool = WATCH.match(/"name":"list_content_calendar"[\s\S]*?"status":\{"type":"string","enum":\[([^\]]*)\]/)[1].match(/"([a-z_]+)"/g).map(s => s.slice(1, -1)).sort();
  assert.deepEqual(tool, cal);
  for (const c of cal) assert.ok(DOC.includes('`' + c + '`'), 'falta documentar ' + c);
});

test('las rutas nuevas son las mismas pantallas que ya usan los webhooks', () => {
  const used = [...new Set([...WATCH.matchAll(/'#\/([a-z-]+)/g)].map(x => x[1]))].sort();
  assert.deepEqual(used, ['contenidos', 'tareas']);
});

// 20261210000100_task_approved: task.approved (la señal para el bot) y la excepción de privacidad documentada.
const APPROVED = readFileSync(new URL('../supabase/migrations/20261210000100_task_approved.sql', import.meta.url), 'utf8');
const PRIVACY = readFileSync(new URL('../privacidad.html', import.meta.url), 'utf8');
const ROLLBACK = readFileSync(new URL('../supabase/rollback/20261210000100_task_approved_drop.sql', import.meta.url), 'utf8');
const typesOf = sql => sql.match(/webhook_event_type_check CHECK \(event_type IN \(([\s\S]*?)\)\)/)[1].match(/'([a-z_.]+)'/g).map(s => s.slice(1, -1));

test('task.approved: tipo propio, los 11 de antes siguen, todos documentados y la vuelta atrás deja los 11', () => {
  const types = typesOf(APPROVED), before = typesOf(WATCH);
  assert.equal(types.length, 12);
  assert.deepEqual(types.filter(t => !before.includes(t)), ['task.approved']);
  for (const t of before) assert.ok(types.includes(t), 'se mantiene ' + t);
  for (const t of types) assert.ok(DOC.includes('`' + t + '`'), 'falta documentar ' + t);
  assert.deepEqual(typesOf(ROLLBACK).sort(), [...before].sort());
});

test('task.approved: los campos del payload están documentados con un ejemplo', () => {
  const detail = [...APPROVED.match(/jsonb_build_object\(\s*'status_label'[\s\S]*?'links', v_links\)/)[0].matchAll(/'([a-z_]+)',/g)].map(m => m[1]);
  assert.deepEqual(detail, ['status_label', 'description', 'description_truncated', 'priority', 'priority_label', 'project', 'estimate_minutes',
    'out_of_scope', 'approved_by', 'created_by', 'links']);
  const example = JSON.parse(DOC.match(/```json\n(\{\n  "id": "5d0f3a52[\s\S]*?\n\})\n```/)[1].replace(/…/g, ''));
  assert.equal(example.event_type, 'task.approved');
  assert.deepEqual(Object.keys(example.detail), detail, 'el ejemplo tiene los mismos campos que arma la base');
  for (const k of ['approved_at', 'start_date', 'due_date', 'created_at']) assert.ok(k in example.dates, 'dates.' + k);
  assert.ok(DOC.includes('Cómo habilitarlo'), 'dice cómo se habilita');
});

test('task.approved y task.ai_requested: la descripción es la única excepción de privacidad y está informada', () => {
  assert.match(DOC, /Única excepción: `task\.approved` y `task\.ai_requested` llevan `detail\.description`/);
  assert.match(PRIVACY, /aprueba una tarea[\s\S]*le pide a la IA que la trabaje[\s\S]*descripción de esa tarea/);
  assert.match(APPROVED, /left\(v_desc, 8000\)/, 'el brief va recortado');
  // los demás eventos siguen sin descripción: la migración de webhooks original nunca la nombra
  assert.doesNotMatch(MIGRATION.replace(/^--.*$/gm, ''), /description/);
  assert.doesNotMatch(APPROVED.replace(/^--.*$/gm, ''), /\.copy\b|review_note|email|_cents/);
});

test('las rutas de task.approved son las pantallas que ya abren los links directos', () => {
  const used = [...new Set([...APPROVED.matchAll(/'#\/([a-z-]+)/g)].map(x => x[1]))].sort();
  assert.deepEqual(used, ['contenidos', 'tareas']);
});


// ---------------------------------------------------------------- agentes de IA con rutina propia (20261214000100_ai_agents)
test('buildRequest: un evento para un agente con rutina va a su URL con su key (no a Growthfy Watch) y NUNCA expone X-Growthfy-Signature', async () => {
  const envWithHmac = { ...ENV, WATCH_WEBHOOK_HMAC_SECRET: 'secreto-global-watch' };
  const req = await W.buildRequest(ev({ id: 'a1', dest: { agent_id: 'g1', url: 'https://hooks.grok.example/sol', auth: 'sk-sol-1234' } }), envWithHmac);
  assert.equal(req.url, 'https://hooks.grok.example/sol');
  assert.equal(req.headers.Authorization, 'sk-sol-1234');
  assert.equal(req.headers['X-Growthfy-Signature'], undefined, 'nunca firmar hacia URLs configuradas por agencias');
  const watch = await W.buildRequest(ev({ id: 'w1' }), envWithHmac);
  assert.equal(watch.headers.Authorization, KEY, 'los demás, a Growthfy Watch');
  assert.ok(watch.headers['X-Growthfy-Signature'], 'el destino global sí recibe la firma HMAC');
  const half = await W.buildRequest(ev({ id: 'h1', dest: { agent_id: 'g1', url: 'https://x.example' } }), ENV);
  assert.equal(half.headers.Authorization, KEY, 'sin key descifrada no se usa la rutina');
});

test('processBatch: sin globalCfg igual entrega los eventos con dest.url propio sin abortar la cola', async () => {
  const calls = [], sent = [];
  const noGlobalEnv = { WATCH_WEBHOOK_URL: '', WATCH_WEBHOOK_AUTH: '', APP_URL: 'https://app.test/' };
  const items = [
    ev({ id: 'global1' }),
    ev({ id: 'agent1', dest: { agent_id: 'g1', url: 'https://hooks.grok.example/a1', auth: 'sk-a1' } }),
    ev({ id: 'agent2', dest: { agent_id: 'g2', url: 'https://hooks.grok.example/a2', auth: 'sk-a2' } }),
  ];
  const r = await W.processBatch(items, {
    env: noGlobalEnv,
    send: async (req) => { sent.push(req); return { status: 200 }; },
    mark: fakeMark(calls),
  });
  assert.equal(r.aborted, false);
  assert.equal(r.delivered, 2);
  assert.equal(r.retried, 1);
  assert.deepEqual(sent.map(s => s.url), ['https://hooks.grok.example/a1', 'https://hooks.grok.example/a2']);
});

test('resolveDests: descifra la key; si no puede, el evento no sale a ningún lado (dest.error)', async () => {
  const items = [ev({ id: '1' }), ev({ id: '2', dest: { agent_id: 'g', url: 'https://a.example', auth_enc: 'v1:ok' } }), ev({ id: '3', dest: { agent_id: 'g', url: 'https://a.example', auth_enc: 'v1:roto' } })];
  const out = await W.resolveDests(items, async box => { if (box === 'v1:roto') throw new Error('mal'); return 'sk-agente'; });
  assert.equal(out[0].dest, undefined);
  assert.deepEqual(out[1].dest, { agent_id: 'g', url: 'https://a.example', auth: 'sk-agente' });
  assert.equal(out[2].dest.error, 'No se pudo leer la key de la rutina del agente');
  assert.ok(!JSON.stringify(out).includes('auth_enc'), 'la caja cifrada no sigue viaje');
  const calls = [], sent = [];
  const r = await W.processBatch(out, { env: ENV, send: async req => { sent.push(req); return { status: 200 }; }, mark: fakeMark(calls) });
  assert.equal(sent.length, 2, 'el que no se pudo descifrar no se manda');
  assert.deepEqual(calls.map(c => [c.id, c.ok, c.ok ? '' : c.error]), [['1', true, ''], ['2', true, ''], ['3', false, 'No se pudo leer la key de la rutina del agente']]);
  assert.equal(r.retried, 1);
});

test('processBatch: la rutina de un agente caída no corta los avisos a Growthfy Watch, y su key no aparece en errores', async () => {
  const calls = [], sent = [];
  const agent = n => ev({ id: 'g' + n, dest: { agent_id: 'g', url: 'https://caido.example', auth: 'sk-agente-secreta' } });
  const items = [agent(1), agent(2), agent(3), ev({ id: 'w1' })];
  const send = async req => { sent.push(req); if (req.url === 'https://caido.example') throw new Error('fetch failed sk-agente-secreta'); return { status: 200 }; };
  const r = await W.processBatch(items, { env: ENV, send, mark: fakeMark(calls) });
  assert.equal(r.aborted, false);
  assert.equal(sent.length, 4);
  assert.deepEqual(calls.map(c => [c.id, c.ok]), [['g1', false], ['g2', false], ['g3', false], ['w1', true]]);
  assert.ok(!JSON.stringify(calls).includes('sk-agente-secreta'));
});

test('authValue: si se pegó la línea entera del header, se manda solo el valor', async () => {
  assert.equal(W.authValue('Authorization: Bearer abc123'), 'Bearer abc123');
  assert.equal(W.authValue('  authorization:Bearer abc123 '), 'Bearer abc123');
  assert.equal(W.authValue('"Bearer abc123"'), 'Bearer abc123');
  assert.equal(W.authValue('sk-sin-bearer'), 'sk-sin-bearer');
  const r1 = await W.buildRequest(ev({ id: 'x', dest: { agent_id: 'g', url: 'https://a.example', auth: 'Authorization: Bearer agente' } }), ENV);
  assert.equal(r1.headers.Authorization, 'Bearer agente');
  const r2 = await W.buildRequest(ev({ id: 'y' }), { ...ENV, WATCH_WEBHOOK_AUTH: 'Authorization: ' + KEY });
  assert.equal(r2.headers.Authorization, KEY, 'también la de Growthfy Watch (secreto)');
});
