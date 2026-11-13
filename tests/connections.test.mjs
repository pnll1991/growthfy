// node --test tests/connections.test.mjs — Conexiones: reglas y MCP (js/data/connections.js), cifrado del token (supabase/functions/connections/crypto.js)
// y funciones puras y demo del módulo (js/modules/connections.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as D from '../js/data/connections.js';
import * as K from '../supabase/functions/connections/crypto.js';

// core.js lee window/location al importarse: se simula un navegador mínimo en modo demo.
globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const M = await import('../js/modules/connections.js');
const { table } = await import('../js/demo/db.js');

// ---------------------------------------------------------------- js/data/connections.js
test('la Edge Function usa una copia idéntica de las reglas', () => {
  assert.equal(readFileSync(new URL('../js/data/connections.js', import.meta.url), 'utf8'), readFileSync(new URL('../supabase/functions/connections/connections.js', import.meta.url), 'utf8'));
});

test('catálogo: se conectan un servidor MCP (token) y Search Console (inicio de sesión); el resto, próximamente', () => {
  assert.deepEqual(D.PROVIDERS.filter(p => p.available).map(p => [p.id, p.auth]), [['mcp', 'token'], ['search_console', 'oauth']]);
  assert.deepEqual(D.PROVIDERS.filter(p => !p.available).map(p => p.id), ['ga4', 'google_ads', 'meta_ads']);
  assert.deepEqual(D.PROVIDERS.filter(p => p.syncs).map(p => p.id), ['search_console'], 'solo Search Console trae datos');
  assert.equal(D.providerOf('ga4').label, 'Google Analytics 4');
  assert.equal(D.providerOf('otro'), null);
  for (const p of D.PROVIDERS) assert.ok(p.label && p.hint && p.icon && p.accountLabel && p.accountHint, p.id);
});

test('endpointError: solo https hacia un servidor público', () => {
  for (const ok of ['https://mcp.windsor.ai/mcp', 'https://mcp.facebook.com/ads', '  https://api.ejemplo.com.ar:8443/mcp?x=1  ', 'https://8.8.8.8/mcp', 'https://172.32.0.1/mcp', 'https://100.63.0.1/']) assert.equal(D.endpointError(ok), '', ok);
  assert.match(D.endpointError(''), /Escribí la dirección/);
  assert.match(D.endpointError(null), /Escribí la dirección/);
  assert.match(D.endpointError('mcp.windsor.ai'), /no es válida/);
  assert.match(D.endpointError('http://mcp.windsor.ai/mcp'), /https:\/\//);
  assert.match(D.endpointError('ftp://mcp.windsor.ai'), /https:\/\//);
  assert.match(D.endpointError('https://usuario:clave@mcp.windsor.ai/mcp'), /usuario ni contraseña/);
  assert.match(D.endpointError('https://token@mcp.windsor.ai/mcp'), /usuario ni contraseña/);
  for (const bad of ['https://localhost/mcp', 'https://localhost:8080', 'https://app.localhost/', 'https://servidor/mcp', 'https://nas.local/mcp', 'https://db.internal/', 'https://router.lan/',
    'https://10.0.0.5/mcp', 'https://192.168.1.10/mcp', 'https://172.16.0.1/', 'https://172.31.255.255/', 'https://169.254.169.254/latest', 'https://127.0.0.1:3000/mcp', 'https://0.0.0.0/',
    'https://100.64.0.1/', 'https://224.0.0.1/', 'https://[::1]/mcp', 'https://[2001:db8::1]/mcp', 'https://2130706433/'])
    assert.match(D.endpointError(bad), /servidor público/, bad);
  assert.match(D.endpointError('https://a.com/' + 'x'.repeat(D.URL_MAX)), /hasta 500/);
});

test('isPrivateHost', () => {
  for (const h of ['', 'localhost', 'LOCALHOST', 'x.localhost', 'impresora.local', 'svc.internal', 'pc.lan', 'intranet', '10.1.2.3', '127.0.0.1', '172.20.0.1', '192.168.0.1', '169.254.1.1',
    '100.100.0.1', '0.1.2.3', '239.1.1.1', '255.255.255.255', '::1', '[::1]', 'fe80::1', '2130706433', 'localhost.']) assert.equal(D.isPrivateHost(h), true, h);
  for (const h of ['mcp.windsor.ai', 'ejemplo.com.', '8.8.8.8', '172.15.0.1', '172.32.0.1', '192.169.0.1', '11.0.0.1', '169.253.0.1']) assert.equal(D.isPrivateHost(h), false, h);
});

test('connectionErrors: proveedor, nombre y dirección por campo', () => {
  assert.deepEqual(D.connectionErrors({ provider: 'mcp', name: 'Windsor', endpoint_url: 'https://mcp.windsor.ai/mcp' }), {});
  const e = D.connectionErrors({ provider: 'mcp', name: '  ', endpoint_url: 'http://x.com' });
  assert.match(e.name, /Ponele un nombre/); assert.match(e.endpoint_url, /https/); assert.equal(e.provider, undefined);
  assert.match(D.connectionErrors({ provider: 'mcp', name: 'x'.repeat(81), endpoint_url: 'https://a.com' }).name, /hasta 80/);
  assert.match(D.connectionErrors({ provider: 'nada', name: 'x' }).provider, /Elegí qué querés conectar/);
  assert.match(D.connectionErrors({ id: 'x', provider: 'ga4', name: 'GA' }).provider, /Google Analytics 4 todavía no se puede conectar/);
  assert.match(D.connectionErrors({ provider: 'ga4', name: 'GA' }).provider, /Google Analytics 4 todavía no se puede conectar/);
  assert.equal(D.connectionErrors({ provider: 'ga4', name: 'GA' }).endpoint_url, undefined, 'la dirección solo se pide para MCP');
  // Search Console: no se crea por formulario, pero la que ya existe se puede renombrar (sin dirección)
  assert.deepEqual(D.connectionErrors({ provider: 'search_console', name: 'SC' }), { provider: 'Google Search Console se conecta iniciando sesión, no con un formulario.' });
  assert.deepEqual(D.connectionErrors({ id: 'cn3', provider: 'search_console', name: 'SC', endpoint_url: '' }), {});
  assert.match(D.connectionErrors({ id: 'cn3', provider: 'search_console', name: ' ' }).name, /Ponele un nombre/);
  assert.ok(D.connectionErrors(null).provider && D.connectionErrors(undefined).name);
});

test('tokenError', () => {
  assert.equal(D.tokenError('  abcdefgh  '), '');
  assert.match(D.tokenError(''), /Pegá el token/);
  assert.match(D.tokenError(null), /Pegá el token/);
  assert.match(D.tokenError('abc'), /corto/);
  assert.match(D.tokenError('x'.repeat(D.TOKEN_MAX + 1)), /largo/);
  assert.match(D.tokenError('abcdefgh\nijklmnop'), /una sola línea/);
});

test('accountErrors', () => {
  assert.deepEqual(D.accountErrors({ external_id: 'act_123', name: '' }), {});
  assert.deepEqual(D.accountErrors({ external_id: 'act_123' }), {});
  assert.match(D.accountErrors({ external_id: '  ' }).external_id, /Escribí el identificador/);
  assert.match(D.accountErrors(null).external_id, /Escribí el identificador/);
  assert.match(D.accountErrors({ external_id: 'x'.repeat(201) }).external_id, /hasta 200/);
  assert.match(D.accountErrors({ external_id: 'a', name: 'x'.repeat(81) }).name, /hasta 80/);
});

test('connectionStatus: cada estado tiene palabra y tono', () => {
  assert.equal(D.connectionStatus(null), 'needs_secret');
  assert.equal(D.connectionStatus({ secret_set_at: null, last_check_ok: true }), 'needs_secret');
  assert.equal(D.connectionStatus({ secret_set_at: 't', last_check_ok: null }), 'untested');
  assert.equal(D.connectionStatus({ secret_set_at: 't' }), 'untested');
  assert.equal(D.connectionStatus({ secret_set_at: 't', last_check_ok: true }), 'ok');
  assert.equal(D.connectionStatus({ secret_set_at: 't', last_check_ok: false }), 'error');
  for (const s of ['needs_secret', 'untested', 'ok', 'error']) assert.ok(D.STATUS_TEXT[s] && D.STATUS_TONE[s], s);
  assert.equal(D.statusText({ provider: 'mcp' }), 'Falta el token');
  assert.equal(D.statusText({ provider: 'search_console' }), 'Falta conectar la cuenta');
  assert.equal(D.statusText({ provider: 'search_console', secret_set_at: 't', last_check_ok: true }), 'Conectada');
});

test('parseMcpResponse: JSON, SSE y errores', () => {
  assert.deepEqual(D.parseMcpResponse('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}', 'application/json', 1), { protocolVersion: '2025-06-18' });
  assert.deepEqual(D.parseMcpResponse('[{"jsonrpc":"2.0","id":7,"result":{"a":1}},{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}]', 'application/json; charset=utf-8', 2), { tools: [] });
  assert.deepEqual(D.parseMcpResponse('{"jsonrpc":"2.0","id":1}', '', 1), {}, 'sin result devuelve un objeto vacío');
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n: comentario\n\ndata: no es json\n\nevent: message\r\ndata: {"jsonrpc":"2.0","id":2,\r\ndata: "result":{"tools":[{"name":"t"}]}}\r\n\r\n';
  assert.deepEqual(D.parseMcpResponse(sse, 'text/event-stream', 2), { tools: [{ name: 't' }] });
  assert.throws(() => D.parseMcpResponse(sse, 'text/event-stream', 9), /no respondió como un servidor MCP/);
  assert.throws(() => D.parseMcpResponse('<html>404</html>', 'text/html', 1), /no respondió como un servidor MCP/);
  assert.throws(() => D.parseMcpResponse('{"jsonrpc":"2.0","id":3,"result":{}}', 'application/json', 1), /no respondió como un servidor MCP/);
  assert.throws(() => D.parseMcpResponse('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}', 'application/json', 1), /respondió con un error: Method not found/);
  assert.throws(() => D.parseMcpResponse('data: {"jsonrpc":"2.0","id":1,"error":{"code":-1}}\n\n', 'text/event-stream', 1), /sin detalle/);
  const long = (() => { try { D.parseMcpResponse(JSON.stringify({ id: 1, error: { message: 'x'.repeat(900) } }), '', 1); } catch (e) { return e.message; } })();
  assert.ok(long.length < 260, 'el mensaje del servidor se recorta');
});

test('toolsFrom: limpia, recorta y limita', () => {
  assert.deepEqual(D.toolsFrom(null), []);
  assert.deepEqual(D.toolsFrom({ tools: 'no' }), []);
  const t = D.toolsFrom({ tools: [{ name: ' get_insights ', description: 'Métricas\n  de una   cuenta', inputSchema: {} }, null, { name: '' }, { name: 5 }, { description: 'sin nombre' }, { name: 'x'.repeat(300), description: 'y'.repeat(900) }, { name: 'sin_desc' }] });
  assert.deepEqual(t[0], { name: 'get_insights', description: 'Métricas de una cuenta', input_schema: { type: 'object' }, read_only: false });
  assert.equal(t.length, 3);
  assert.equal(t[1].name.length, 120); assert.ok(t[1].name.endsWith('…')); assert.equal(t[1].description.length, 240);
  assert.deepEqual(t[2], { name: 'sin_desc', description: '', input_schema: { type: 'object' }, read_only: false });
  assert.equal(D.toolsFrom({ tools: Array.from({ length: 250 }, (_, i) => ({ name: 't' + i })) }).length, D.MAX_TOOLS);
});

test('httpFailure, checkMessage y tokenHint', () => {
  assert.match(D.httpFailure(401), /rechazó el token \(401\)/);
  assert.match(D.httpFailure(403), /rechazó el token \(403\)/);
  assert.match(D.httpFailure(404), /no hay un servidor MCP/);
  assert.match(D.httpFailure(429), /esperar/);
  assert.match(D.httpFailure(503), /falló \(503\)/);
  assert.equal(D.httpFailure(400), 'El servidor respondió 400.');
  assert.equal(D.checkMessage('Meta Ads', [{}, {}, {}]), 'Conectó con Meta Ads: 3 herramientas.');
  assert.equal(D.checkMessage('', [{}]), 'Conectó con el servidor: 1 herramienta.');
  assert.equal(D.tokenHint('sk-live-0000a1b2'), '…a1b2');
  assert.equal(D.tokenHint('corto123'), '…', 'un token corto no deja ver nada');
  assert.equal(D.mcpHeaders('abc').Authorization, 'Bearer abc');
  assert.equal(D.mcpInitialize().params.protocolVersion, D.MCP_PROTOCOL);
  assert.equal(D.mcpListTools(2).method, 'tools/list');
});

// ---------------------------------------------------------------- cifrado del token
test('el token se cifra con AES-GCM (la base nunca lo guarda en claro)', async () => {
  const key = K.randomKey(), token = 'sk-live-0000a1b2-ñandú';
  const box = await K.encrypt(token, key);
  assert.match(box, /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  assert.equal(box.includes('sk-live'), false);
  assert.notEqual(box, await K.encrypt(token, key), 'cada cifrado usa un vector nuevo');
  assert.equal(await K.decrypt(box, key), token);
  await assert.rejects(K.decrypt(box, K.randomKey()));
  await assert.rejects(K.decrypt('v2:a:b', key), /formato desconocido/);
  await assert.rejects(K.decrypt('', key), /formato desconocido/);
  await assert.rejects(K.encrypt('x', 'corta'), /CONNECTIONS_SECRET_KEY/);
});

// ---------------------------------------------------------------- js/modules/connections.js
test('hostOf', () => {
  assert.equal(M.hostOf('https://mcp.windsor.ai/mcp?x=1'), 'mcp.windsor.ai');
  assert.equal(M.hostOf(' https://api.ejemplo.com:8443/a '), 'api.ejemplo.com:8443');
  assert.equal(M.hostOf('sin esquema'), '');
  assert.equal(M.hostOf(null), '');
});

test('accountCounts y countsText', () => {
  const k = M.accountCounts([{ connection_id: 'a', client_id: 'c1' }, { connection_id: 'a', client_id: null }, { connection_id: 'b', client_id: null }]);
  assert.deepEqual(k, { a: { total: 2, unassigned: 1 }, b: { total: 1, unassigned: 1 } });
  assert.deepEqual(M.accountCounts(), {});
  assert.equal(M.countsText({ tools: 3, accounts: 3, unassigned: 1 }), '3 herramientas · 3 cuentas · 1 sin asignar');
  assert.equal(M.countsText({ tools: 1, accounts: 1 }), '1 herramienta · 1 cuenta');
  assert.equal(M.countsText({}), 'Sin cuentas');
  assert.equal(M.countsText(), 'Sin cuentas');
});

test('connectionSummary: estado con palabra y tono, host y contadores', () => {
  const c = { id: 'a', provider: 'mcp', name: 'Meta', endpoint_url: 'https://mcp.facebook.com/ads', secret_set_at: 't', last_check_ok: true, tools: [{ name: 'x' }, { name: 'y' }] };
  const s = M.connectionSummary(c, { a: { total: 3, unassigned: 1 } });
  assert.deepEqual({ status: s.status, statusText: s.statusText, tone: s.tone, provider: s.provider, host: s.host, tools: s.tools, accounts: s.accounts, unassigned: s.unassigned },
    { status: 'ok', statusText: 'Conectada', tone: 'ok', provider: 'Servidor MCP', host: 'mcp.facebook.com', tools: 2, accounts: 3, unassigned: 1 });
  assert.equal(s.counts, '2 herramientas · 3 cuentas · 1 sin asignar');
  const n = M.connectionSummary({ id: 'b', provider: 'raro', endpoint_url: null, tools: null });
  assert.deepEqual([n.status, n.statusText, n.tone, n.provider, n.host, n.tools, n.accounts, n.counts], ['needs_secret', 'Falta el token', 'warn', 'raro', '', 0, 0, 'Sin cuentas']);
  assert.equal(M.connectionSummary({ ...c, last_check_ok: false }).statusText, 'Con error');
});

// ---------------------------------------------------------------- Search Console
const SC = { id: 's', provider: 'search_console', name: 'Search Console · a@b.com', slug: 'search_console_a', assistant_enabled: false, assistant_write: false, endpoint_url: null,
  account_label: 'a@b.com', secret_set_at: 't', last_check_ok: true, tools: [], last_sync_at: '2026-11-10T08:00:00Z', last_sync_ok: true, last_sync_message: '2 sitios · 26 meses guardados' };

test('googleReturn: el resultado de la vuelta de Google se lee de la ruta', () => {
  assert.deepEqual(M.googleReturn('#/conexiones?google=ok&id=abc-123'), { result: 'ok', id: 'abc-123' });
  assert.deepEqual(M.googleReturn('#conexiones?id=x&google=ok'), { result: 'ok', id: 'x' });
  assert.deepEqual(M.googleReturn('#/conexiones?google=ok'), { result: 'ok', id: null }, 'sin id igual es un ok');
  assert.deepEqual(M.googleReturn('#/conexiones?google=cancelada&id=x'), { result: 'cancelada', id: null }, 'el id solo acompaña a ok');
  assert.deepEqual(M.googleReturn('#/conexiones?google=error'), { result: 'error', id: null });
  assert.deepEqual(M.googleReturn('#/conexiones?google=otra-cosa'), { result: 'error', id: null }, 'un valor desconocido es un error');
  assert.deepEqual(M.googleReturn('#/conexiones?google='), { result: 'error', id: null });
  for (const h of ['', '#/conexiones', '#/conexiones?otra=1', '#/clientes?google=ok&id=x', '#/conexiones-viejas?google=ok', '#access_token=x&google=ok', null, undefined]) assert.equal(M.googleReturn(h), null, String(h));
});

test('withoutGoogleReturn: limpia el resultado de la dirección y conserva lo demás', () => {
  assert.equal(M.withoutGoogleReturn('#/conexiones?google=ok&id=abc'), '#/conexiones');
  assert.equal(M.withoutGoogleReturn('#/conexiones?google=error'), '#/conexiones');
  assert.equal(M.withoutGoogleReturn('#/conexiones?x=1&google=cancelada'), '#/conexiones?x=1');
  assert.equal(M.withoutGoogleReturn('#/conexiones'), '#/conexiones');
  assert.equal(M.googleReturn(M.withoutGoogleReturn('#/conexiones?google=ok&id=abc')), null, 'refrescar no lo repite');
});

test('connectionSummary de Search Console: cuenta, sitios y última sincronización en vez de dirección y herramientas', () => {
  const s = M.connectionSummary(SC, { s: { total: 3, unassigned: 1 } });
  assert.deepEqual({ oauth: s.oauth, status: s.status, statusText: s.statusText, tone: s.tone, provider: s.provider, account: s.account, host: s.host, tools: s.tools, counts: s.counts, assistant: s.assistant, sync: s.sync, syncAt: s.syncAt },
    { oauth: true, status: 'ok', statusText: 'Conectada', tone: 'ok', provider: 'Google Search Console', account: 'a@b.com', host: '', tools: 0, counts: '3 sitios\u00a0· 1 sin asignar', assistant: '',
      sync: '2 sitios · 26 meses guardados', syncAt: '2026-11-10T08:00:00Z' });
  assert.equal(M.connectionSummary(SC, { s: { total: 1, unassigned: 0 } }).counts, '1 sitio');
  assert.equal(M.connectionSummary(SC).counts, 'Sin sitios');
  const failed = M.connectionSummary({ ...SC, last_sync_ok: false, last_sync_message: 'Google pidió esperar.' });
  assert.equal(failed.sync, 'La última sincronización falló: Google pidió esperar.', 'el resultado va con palabras, no solo con color');
  const never = M.connectionSummary({ ...SC, last_sync_at: null, last_sync_ok: null, last_sync_message: null });
  assert.deepEqual([never.sync, never.syncAt], ['Todavía no se sincronizó.', null]);
  const off = M.connectionSummary({ ...SC, secret_set_at: null });
  assert.deepEqual([off.status, off.statusText, off.tone], ['needs_secret', 'Falta conectar la cuenta', 'warn'], 'no habla de un token');
  assert.match(off.sync, /Conectá la cuenta de Google/);
  assert.equal(M.connectionSummary({ ...SC, assistant_enabled: true, slug: 'x' }).assistant, '', 'el asistente no aplica');
  const mcp = M.connectionSummary({ id: 'a', provider: 'mcp', endpoint_url: 'https://a.com/x', account_label: 'no@va.com' });
  assert.deepEqual([mcp.oauth, mcp.account, mcp.sync, mcp.syncAt, mcp.host], [false, '', '', null, 'a.com'], 'un servidor MCP se sigue mostrando igual');
  assert.equal(M.isOauth(SC), true); assert.equal(M.isOauth({ provider: 'mcp' }), false); assert.equal(M.isOauth(null), false);
});

test('syncState y lastSync: cuándo se puede sincronizar (con el motivo) y cómo salió la última', () => {
  const acc = [{ connection_id: 's', client_id: 'c1' }, { connection_id: 's', client_id: null }, { connection_id: 'otra', client_id: 'c2' }];
  assert.deepEqual(M.syncState(SC, acc), { can: true, reason: '', assigned: 1 });
  assert.deepEqual(M.syncState(SC, [acc[1], acc[2]]), { can: false, reason: 'Asigná al menos un sitio a un cliente para traer sus datos.', assigned: 0 }, 'las cuentas de otra conexión no cuentan');
  assert.deepEqual(M.syncState(SC), { can: false, reason: 'Asigná al menos un sitio a un cliente para traer sus datos.', assigned: 0 });
  assert.deepEqual(M.syncState({ ...SC, secret_set_at: null }, acc), { can: false, reason: 'Falta conectar la cuenta de Google.', assigned: 1 }, 'primero la cuenta');
  assert.equal(M.syncState(SC, acc, [{ id: 'c1', archived_at: '2026-01-01' }]).can, false, 'un cliente archivado no trae datos');
  assert.equal(M.syncState(SC, acc, [{ id: 'c1', archived_at: null }]).can, true);
  assert.equal(M.syncState(null, acc).can, false);
  assert.deepEqual(M.lastSync(SC), { ok: true, label: 'Sincronizó bien', message: '2 sitios · 26 meses guardados', at: SC.last_sync_at });
  assert.deepEqual(M.lastSync({ ...SC, last_sync_ok: false, last_sync_message: 'Falta conectar la cuenta de Google.' }), { ok: false, label: 'Falló', message: 'Falta conectar la cuenta de Google.', at: SC.last_sync_at });
  assert.ok(M.lastSync({ last_sync_at: 't', last_sync_ok: false }).message && M.lastSync({ last_sync_at: 't', last_sync_ok: true }).message, 'sin mensaje guardado igual dice algo');
  assert.equal(M.lastSync({ ...SC, last_sync_at: null }), null); assert.equal(M.lastSync(null), null);
});

test('sitesText y demoTotals', () => {
  assert.equal(M.sitesText({ accounts: 2, unassigned: 2 }), '2 sitios\u00a0· 2 sin asignar');
  assert.equal(M.sitesText(), 'Sin sitios');
  const a = M.demoTotals('sc-domain:a.com', '2026-10-01');
  assert.deepEqual(a, M.demoTotals('sc-domain:a.com', '2026-10-01'), 'deterministas');
  assert.notDeepEqual(a, M.demoTotals('sc-domain:a.com', '2026-09-01'));
  for (const site of ['sc-domain:a.com', 'https://www.b.com.ar/', 'ñ']) for (let m = 1; m <= 12; m++) {
    const t = M.demoTotals(site, `2026-${String(m).padStart(2, '0')}-01`);
    assert.ok(Number.isInteger(t.clicks) && Number.isInteger(t.impressions) && t.clicks > 0 && t.clicks <= t.impressions, JSON.stringify(t));
  }
});

// ---------------------------------------------------------------- asistente de IA
const CONN = { id: 'a', provider: 'mcp', name: 'Meta', slug: 'meta', assistant_enabled: true, assistant_write: false, endpoint_url: 'https://mcp.facebook.com/ads', secret_set_at: 't', last_check_ok: true,
  tools: [{ name: 'get_insights', description: 'Métricas', read_only: true }, { name: 'pause_campaign', description: 'Pausa', read_only: false }, { name: 'sin_declarar' }, { name: 'con espacios', read_only: true }, { name: '_privada', read_only: true }] };

test('hasAssistant, isMissingColumn y assistantBlock', () => {
  assert.equal(M.hasAssistant(CONN), true);
  assert.equal(M.hasAssistant({ id: 'a', name: 'Vieja', tools: [] }), false, 'fila de una base sin la migración');
  assert.equal(M.hasAssistant({ slug: 'x' }), false);
  assert.equal(M.hasAssistant(null), false);
  assert.deepEqual(['42703', 'PGRST204', '23505', undefined].map(code => M.isMissingColumn({ code })), [true, true, false, false]);
  assert.equal(M.isMissingColumn(null), false);
  assert.equal(M.assistantBlock(CONN), '');
  assert.equal(M.assistantBlock({ ...CONN, last_check_ok: null }), '', 'sin probar todavía, el asistente la ve');
  assert.equal(M.assistantBlock({ ...CONN, last_check_ok: false }), 'check');
  assert.equal(M.assistantBlock({ ...CONN, secret_set_at: null, last_check_ok: false }), 'token');
});

test('toolRow: lectura o modifica, si el asistente la ofrece, el motivo y el nombre que ve la IA', () => {
  const rows = M.toolRows(CONN);
  assert.deepEqual(rows[0], { name: 'get_insights', description: 'Métricas', readOnly: true, offered: true, why: '', reason: '', aiName: 'meta__get_insights' });
  assert.deepEqual(rows[1], { name: 'pause_campaign', description: 'Pausa', readOnly: false, offered: false, why: 'write', reason: 'no se permite modificar datos', aiName: null });
  assert.deepEqual([rows[2].readOnly, rows[2].why, rows[2].description], [false, 'write', ''], 'sin read_only declarado, puede modificar');
  assert.deepEqual([rows[3].offered, rows[3].why, rows[3].reason, rows[3].aiName], [false, 'name', 'el nombre no es compatible', null]);
  assert.equal(rows[4].why, 'name', 'las que empiezan con «_» no se ofrecen nunca');
  assert.deepEqual(M.toolRows({ ...CONN, assistant_write: true }).map(r => r.offered), [true, true, true, false, false]);
  assert.equal(M.toolRow({ ...CONN, assistant_write: true }, CONN.tools[1]).aiName, 'meta__pause_campaign');
  const off = M.toolRows({ ...CONN, assistant_enabled: false, assistant_write: true });
  assert.deepEqual(off.map(r => r.why), ['disabled', 'disabled', 'disabled', 'name', 'name']);
  assert.equal(off[0].reason, 'la conexión no está habilitada');
  assert.deepEqual(M.toolRows({ ...CONN, secret_set_at: null }).map(r => r.why), ['token', 'write', 'write', 'name', 'name']);
  assert.deepEqual([M.toolRow({ ...CONN, last_check_ok: false }, CONN.tools[0]).why, M.toolRow({ ...CONN, last_check_ok: false }, CONN.tools[0]).aiName], ['check', null]);
  assert.equal(M.toolRow({ ...CONN, slug: 'x'.repeat(16) }, { name: 'y'.repeat(47), read_only: true }).why, 'name', 'más de 64 caracteres con el slug');
  assert.equal(M.toolRow({ id: 'v', tools: [] }, { name: 'x', read_only: true }).offered, false, 'sin slug (base sin la migración) no se ofrece');
  assert.deepEqual(M.toolRows(null), []); assert.deepEqual(M.toolRows({ tools: null }), []);
  for (const r of rows) if (!r.offered) assert.ok(M.TOOL_WHY[r.why] === r.reason && r.reason);
});

test('assistantSummary: el renglón de la lista', () => {
  assert.equal(M.assistantSummary(CONN), 'Asistente: sí · 1 herramienta');
  assert.equal(M.assistantSummary({ ...CONN, assistant_write: true }), 'Asistente: sí · 3 herramientas');
  assert.equal(M.assistantSummary({ ...CONN, tools: [] }), 'Asistente: sí · sin herramientas');
  assert.equal(M.assistantSummary({ ...CONN, assistant_enabled: false }), '');
  assert.equal(M.assistantSummary({ ...CONN, secret_set_at: null }), 'Asistente: no la ve (falta cargar el token)');
  assert.equal(M.assistantSummary({ ...CONN, last_check_ok: false }), 'Asistente: no la ve (la última prueba falló)');
  assert.equal(M.assistantSummary({ id: 'v', name: 'Vieja', assistant_enabled: true }), '', 'sin slug: la base no tiene la función');
  assert.equal(M.connectionSummary(CONN).assistant, 'Asistente: sí · 1 herramienta');
  assert.equal(M.connectionSummary({ id: 'b', provider: 'mcp' }).assistant, '');
});

test('freeSlug y assistantPatch', () => {
  assert.equal(M.freeSlug('Meta Ads (oficial)'), 'meta_ads_oficial');
  assert.equal(M.freeSlug('Meta Ads (oficial)', ['meta_ads_oficial']), 'meta_ads_ofici_2', 'recorta para no pasar de 16');
  assert.equal(M.freeSlug('Windsor', ['windsor', 'windsor_2']), 'windsor_3');
  assert.equal(M.freeSlug('ab cd ef gh ij kl', ['ab_cd_ef_gh_ij_k']), 'ab_cd_ef_gh_ij_2', 'sin «_» doble al recortar');
  assert.equal(M.freeSlug('¡¡!!', ['conexion']), 'conexion_2');
  const many = Array.from({ length: 12 }, (_, i) => (i ? 'abcdefghijklmnop'.slice(0, 16 - String(i + 1).length - 1) + '_' + (i + 1) : 'abcdefghijklmnop'));
  const s = M.freeSlug('abcdefghijklmnopqrst', many.slice(0, 10));
  assert.equal(s, 'abcdefghijklm_11'); assert.ok(s.length <= D.SLUG_MAX);
  for (const x of ['meta_ads_ofici_2', 'windsor_3', s]) assert.match(x, /^[a-z0-9]+(_[a-z0-9]+)*$/);
  const cur = { assistant_enabled: true, assistant_write: true };
  assert.deepEqual(M.assistantPatch(cur, { assistant_enabled: false }), { assistant_enabled: false, assistant_write: false }, 'apagar «disponible» apaga «modificar»');
  assert.deepEqual(M.assistantPatch({ assistant_enabled: false, assistant_write: false }, { assistant_write: true }), { assistant_enabled: false, assistant_write: false });
  assert.deepEqual(M.assistantPatch({ assistant_enabled: true, assistant_write: false }, { assistant_write: true }), { assistant_enabled: true, assistant_write: true });
  assert.deepEqual(M.assistantPatch(cur, {}), cur);
  assert.deepEqual(M.assistantPatch(cur, { assistant_enabled: true, assistant_write: false, name: 'x', slug: 'y' }), { assistant_enabled: true, assistant_write: false }, 'solo esos dos campos');
  assert.deepEqual(M.assistantPatch(null), { assistant_enabled: false, assistant_write: false });
});

test('clientChoices: ni internos ni archivados, por nombre; el asignado se conserva', () => {
  const clients = [{ id: 'c2', name: 'Zeta' }, { id: 'c0', name: 'Agencia', is_internal: true }, { id: 'c1', name: 'ábaco' }, { id: 'c3', name: 'Viejo', archived_at: '2026-01-01' }];
  assert.deepEqual(M.clientChoices(clients), [{ id: 'c1', label: 'ábaco' }, { id: 'c2', label: 'Zeta' }]);
  assert.deepEqual(M.clientChoices(clients, 'c3').map(o => o.label), ['ábaco', 'Viejo (archivado)', 'Zeta']);
  assert.deepEqual(M.clientChoices(clients, 'c0').map(o => o.id), ['c1', 'c2'], 'el interno nunca');
  assert.deepEqual(M.clientChoices(), []);
});

test('losesToken: solo si cambia la dirección de una conexión con token', () => {
  const saved = { secret_set_at: 't', endpoint_url: 'https://a.com/mcp' };
  assert.equal(M.losesToken(saved, { endpoint_url: 'https://b.com/mcp' }), true);
  assert.equal(M.losesToken(saved, { endpoint_url: '  https://a.com/mcp ' }), false);
  assert.equal(M.losesToken({ ...saved, secret_set_at: null }, { endpoint_url: 'https://b.com/mcp' }), false);
  assert.equal(M.losesToken(null, { endpoint_url: 'https://b.com' }), false);
});

test('nameTaken, writeError y sortAccounts', () => {
  const list = [{ id: 'a', name: 'Windsor.ai' }, { id: 'b', name: 'Meta' }];
  assert.equal(M.nameTaken(list, '  WINDSOR.AI '), true);
  assert.equal(M.nameTaken(list, 'windsor.ai', 'a'), false, 'la propia no cuenta');
  assert.equal(M.nameTaken(list, 'Otra'), false);
  assert.equal(M.writeError({ code: '23505' }), 'Ya hay una conexión con ese nombre.');
  assert.equal(M.writeError({ code: '23505' }, 'account'), 'Esa cuenta ya está cargada en esta conexión.');
  assert.match(M.writeError({ code: '42501' }), /No tenés permiso/);
  assert.equal(M.writeError({ code: '23514', message: 'x' }), null);
  const acc = [{ id: 1, connection_id: 'a', external_id: 'act_9', name: 'Zeta', client_id: 'c' }, { id: 2, connection_id: 'a', external_id: 'act_5', name: null, client_id: 'c' },
    { id: 3, connection_id: 'a', external_id: 'act_1', name: 'Nueva', client_id: null }, { id: 4, connection_id: 'b', external_id: 'x', client_id: null }];
  assert.deepEqual(M.sortAccounts(acc, 'a').map(a => a.id), [3, 2, 1], 'sin asignar primero, después por nombre o identificador');
  assert.deepEqual(M.sortAccounts(acc, 'z'), []);
});

// ---------------------------------------------------------------- demo: las mismas reglas que la base
test('demo: alta, nombres únicos y cambio de dirección', async () => {
  const api = M.demoApi, seed = (await api.load()).connections;
  assert.ok(seed.length >= 2 && (await api.load()).clients.length);
  await assert.rejects(api.createConnection({ provider: 'search_console', name: 'SC a mano', endpoint_url: '' }), /Google Search Console se conecta iniciando sesión, no con un formulario/);
  await assert.rejects(api.createConnection({ provider: 'nada', name: 'x', endpoint_url: '' }), /Elegí qué querés conectar/);
  assert.equal((await api.load()).connections.length, seed.length, 'un alta rechazada no deja nada');
  await assert.rejects(api.createConnection({ provider: 'mcp', name: ' ' + seed[0].name.toUpperCase(), endpoint_url: 'https://mcp.ejemplo.com/mcp' }), e => e.code === '23505' && /Ya hay una conexión/.test(e.message));
  await assert.rejects(api.createConnection({ provider: 'mcp', name: 'Local', endpoint_url: 'https://localhost/mcp' }), /servidor público/);
  await assert.rejects(api.createConnection({ provider: 'ga4', name: 'GA', endpoint_url: '' }), /Google Analytics 4 todavía no se puede conectar/);
  const c = await api.createConnection({ provider: 'mcp', name: '  Propio ', endpoint_url: ' https://mcp.ejemplo.com/mcp ' });
  assert.deepEqual([c.name, c.endpoint_url, c.secret_set_at, c.last_check_ok, c.tools], ['Propio', 'https://mcp.ejemplo.com/mcp', null, null, []]);
  assert.deepEqual([c.slug, c.assistant_enabled, c.assistant_write], ['propio', false, false]);

  await assert.rejects(api.test(c.id), /Falta cargar el token de esta conexión\./);
  await assert.rejects(api.setSecret(c.id, 'corto'), /demasiado corto/);
  const token = 'sk-demo-secreto-9f3a';
  const s = await api.setSecret(c.id, token);
  assert.ok(s.secret_set_at); assert.equal(s.secret_hint, '…9f3a');
  assert.equal(JSON.stringify(table('connection').rows()).includes(token), false, 'el token no queda guardado en ningún lado');
  const t = await api.test(c.id);
  assert.equal(t.ok, true); assert.match(t.message, /Conectó con Propio: 2 herramientas\./);
  assert.equal(t.connection.last_check_ok, true); assert.equal(t.connection.tools.length, 2);
  for (const tool of t.connection.tools) assert.ok(tool.input_schema?.type === 'object' && typeof tool.read_only === 'boolean', tool.name);

  const same = await api.updateConnection(c.id, { name: 'Propio 2', endpoint_url: 'https://mcp.ejemplo.com/mcp' });
  assert.ok(same.secret_set_at && same.last_check_ok, 'cambiar solo el nombre no toca el token');
  assert.equal(same.slug, 'propio', 'renombrar no cambia el slug');
  await assert.rejects(api.updateConnection(c.id, { name: seed[1].name, endpoint_url: same.endpoint_url }), e => e.code === '23505');
  const moved = await api.updateConnection(c.id, { name: 'Propio 2', endpoint_url: 'https://otro.ejemplo.com/mcp' });
  assert.deepEqual([moved.secret_set_at, moved.secret_hint, moved.last_check_at, moved.last_check_ok, moved.last_check_message, moved.tools], [null, null, null, null, null, []]);

  // cuentas
  const a = await api.addAccount({ connection_id: c.id, external_id: ' act_1 ', name: ' ', client_id: '' });
  assert.deepEqual([a.external_id, a.name, a.client_id], ['act_1', null, null]);
  await assert.rejects(api.addAccount({ connection_id: c.id, external_id: 'act_1' }), e => e.code === '23505' && /ya está cargada/.test(e.message));
  await assert.rejects(api.addAccount({ connection_id: c.id, external_id: '' }), /Escribí el identificador/);
  const client = (await api.load()).clients.find(x => !x.is_internal);
  assert.equal((await api.setAccountClient(a.id, client.id)).client_id, client.id);
  assert.equal((await api.setAccountClient(a.id, '')).client_id, null);
  await api.removeConnection(c.id);
  const after = await api.load();
  assert.equal(after.connections.some(x => x.id === c.id), false);
  assert.equal(after.accounts.some(x => x.connection_id === c.id), false, 'quitar la conexión se lleva sus cuentas');
});

test('demo: slug único por agencia e interruptores del asistente', async () => {
  const api = M.demoApi, seed = (await api.load()).connections;
  assert.ok(seed.every(M.hasAssistant), 'la demo trae slug y los interruptores');
  const a = await api.createConnection({ provider: 'mcp', name: 'Meta Ads / Oficial', endpoint_url: 'https://mcp.ejemplo.com/a' });
  const b = await api.createConnection({ provider: 'mcp', name: 'Meta Ads: oficial', endpoint_url: 'https://mcp.ejemplo.com/b' });
  assert.ok(seed.some(c => c.slug === 'meta_ads_oficial'));
  assert.deepEqual([a.slug, b.slug], ['meta_ads_ofici_2', 'meta_ads_ofici_3']);

  assert.deepEqual(await api.setAssistant(a.id, { assistant_write: true }).then(r => [r.assistant_enabled, r.assistant_write]), [false, false], '«modificar» no se enciende con la conexión apagada');
  assert.deepEqual(await api.setAssistant(a.id, { assistant_enabled: true }).then(r => [r.assistant_enabled, r.assistant_write]), [true, false]);
  const w = await api.setAssistant(a.id, { assistant_enabled: true, assistant_write: true, name: 'Otro nombre', slug: 'otro', secret_set_at: 'x' });
  assert.deepEqual([w.assistant_enabled, w.assistant_write, w.name, w.slug, w.secret_set_at], [true, true, 'Meta Ads / Oficial', 'meta_ads_ofici_2', null], 'solo toca los dos interruptores');
  assert.deepEqual(await api.setAssistant(a.id, { assistant_enabled: false }).then(r => [r.assistant_enabled, r.assistant_write]), [false, false], 'apagar «disponible» apaga «modificar»');
  await assert.rejects(api.setAssistant('no-existe', { assistant_enabled: true }), e => e.code === 'P0002');
  await api.removeConnection(a.id); await api.removeConnection(b.id);
});

test('demo: topes de conexiones y de cuentas', async () => {
  const api = M.demoApi, rows = table('connection').rows(), made = [];
  while (rows.length < D.MAX_CONNECTIONS) { const r = table('connection').insert({ provider: 'mcp', name: 'Relleno ' + rows.length, endpoint_url: 'https://a.com/' + rows.length, tools: [] }); made.push(r.id); }
  await assert.rejects(api.createConnection({ provider: 'mcp', name: 'Una más', endpoint_url: 'https://mcp.ejemplo.com/mcp' }), /máximo de 20 conexiones/);
  const id = made[0], acc = table('connection_account');
  for (let i = 0; i < D.MAX_ACCOUNTS; i++) acc.insert({ connection_id: id, external_id: 'x' + i, name: null, client_id: null });
  await assert.rejects(api.addAccount({ connection_id: id, external_id: 'otra' }), /máximo de 200 cuentas/);
  for (const a of acc.list(a => made.includes(a.connection_id))) acc.remove(a.id);
  for (const m of made) table('connection').remove(m);
});

test('demo: Search Console se conecta iniciando sesión, lee sus sitios y solo deja cambiar el nombre', async () => {
  const api = M.demoApi, before = await api.load();
  await assert.rejects(api.oauthStart('ga4'), /todavía no se puede conectar/);
  const r = await api.oauthStart('search_console'), c = r.connection;
  assert.equal(r.demo, true);
  assert.deepEqual([c.provider, c.endpoint_url, c.account_label, c.name, c.last_check_ok, c.last_check_message, c.last_sync_at, c.tools],
    ['search_console', null, M.DEMO_GOOGLE.account, 'Search Console · ' + M.DEMO_GOOGLE.account, true, 'Conectó con Google: 3 sitios.', null, []]);
  assert.ok(c.secret_set_at && M.hasAssistant(c) && c.assistant_enabled === false);
  assert.match(c.slug, /^[a-z0-9]+(_[a-z0-9]+)*$/); assert.ok(c.slug.length <= D.SLUG_MAX);
  assert.equal(before.connections.some(x => x.slug === c.slug), false, 'slug único en la agencia');
  assert.equal(D.statusText(c), 'Conectada');
  const sites = (await api.load()).accounts.filter(a => a.connection_id === c.id);
  assert.deepEqual(sites.map(a => a.external_id), M.DEMO_GOOGLE.sites);
  assert.ok(sites.every(a => a.client_id === null && a.name && !/^sc-domain:|^https?:/.test(a.name)), 'tres sitios sin asignar, con nombre legible');

  // volver a conectar con la misma cuenta reutiliza la conexión y no duplica ni desasigna sitios
  const client = before.clients.find(x => !x.is_internal && !x.archived_at);
  await api.setAccountClient(sites[0].id, client.id);
  table('connection').update(c.id, { secret_set_at: null });
  assert.equal(D.statusText(table('connection').get(c.id)), 'Falta conectar la cuenta');
  assert.deepEqual(await api.test(c.id), { ok: false, message: 'Falta conectar la cuenta de Google.', sites: 0 }, 'sin cuenta, actualizar sitios no es un error: ok false');
  const again = await api.oauthStart('search_console');
  assert.equal(again.connection.id, c.id); assert.ok(again.connection.secret_set_at);
  const after = await api.load();
  assert.equal(after.connections.length, before.connections.length + 1);
  assert.equal(after.accounts.filter(a => a.connection_id === c.id).length, 3);
  assert.equal(after.accounts.find(a => a.id === sites[0].id).client_id, client.id);

  // «Actualizar sitios»
  const t = await api.test(c.id);
  assert.deepEqual([t.ok, t.message, t.sites, t.connection.last_check_ok, t.connection.last_check_message, t.connection.tools], [true, 'Conectó con Google: 3 sitios.', 3, true, 'Conectó con Google: 3 sitios.', []]);
  for (const a of after.accounts.filter(a => a.connection_id === c.id)) await api.removeAccount(a.id);
  const one = await api.test(c.id);
  assert.deepEqual([one.ok, one.message, one.sites], [true, 'Conectó con Google: 1 sitio.', 1], 'sin ninguno, suma un sitio de ejemplo');
  assert.equal((await api.load()).accounts.filter(a => a.connection_id === c.id).length, 1);

  // solo el nombre
  await assert.rejects(api.updateConnection(c.id, { name: ' ', endpoint_url: '' }), /Ponele un nombre/);
  await assert.rejects(api.updateConnection(c.id, { name: before.connections[0].name, endpoint_url: '' }), e => e.code === '23505');
  const renamed = await api.updateConnection(c.id, { name: ' SEO de la agencia ', endpoint_url: 'https://no-se-guarda.com/mcp' });
  assert.deepEqual([renamed.name, renamed.endpoint_url, renamed.slug, renamed.account_label], ['SEO de la agencia', null, c.slug, M.DEMO_GOOGLE.account]);
  assert.ok(renamed.secret_set_at && renamed.last_check_ok, 'renombrar no desconecta la cuenta');

  // con ese nombre libre, otra cuenta igual llamada no choca: el nombre nuevo se numera
  table('connection').update(c.id, { account_label: 'otra@cuenta.com', name: 'Search Console · ' + M.DEMO_GOOGLE.account });
  const second = (await api.oauthStart('search_console')).connection;
  assert.notEqual(second.id, c.id); assert.equal(second.name, 'Search Console · ' + M.DEMO_GOOGLE.account + ' (2)'); assert.notEqual(second.slug, c.slug);
  await api.removeConnection(c.id); await api.removeConnection(second.id);
  assert.equal((await api.load()).accounts.some(a => [c.id, second.id].includes(a.connection_id)), false);
});

test('demo: sincronizar guarda los KPIs de SEO de los sitios asignados y no pisa lo cargado a mano', async () => {
  const api = M.demoApi, kpi = table('kpi_snapshot'), seo = id => kpi.rows().filter(k => k.channel === 'seo' && k.client_id === id);
  const mcp = (await api.load()).connections.find(c => c.provider === 'mcp');
  await assert.rejects(api.sync(mcp.id), /no trae datos a Growthfy/);
  await assert.rejects(api.sync('no-existe'), e => e.code === 'P0002');
  const c = (await api.oauthStart('search_console')).connection, kpisBefore = kpi.rows().length;

  // sin sitios asignados: no es un error, queda anotado como sincronización fallida
  const none = await api.sync(c.id);
  assert.deepEqual([none.ok, none.message, none.written, none.skipped], [false, 'Asigná al menos un sitio a un cliente para traer sus datos.', 0, 0]);
  assert.deepEqual([none.connection.last_sync_ok, none.connection.last_sync_message, !!none.connection.last_sync_at], [false, none.message, true]);
  assert.equal(kpi.rows().length, kpisBefore);

  const clients = (await api.load()).clients.filter(x => !x.is_internal && !x.archived_at && !seo(x.id).length).slice(0, 2);
  const sites = (await api.load()).accounts.filter(a => a.connection_id === c.id);
  await api.setAccountClient(sites[0].id, clients[0].id); await api.setAccountClient(sites[1].id, clients[1].id);

  table('connection').update(c.id, { secret_set_at: null });
  const off = await api.sync(c.id);
  assert.deepEqual([off.ok, off.message], [false, 'Falta conectar la cuenta de Google.']);
  assert.equal(kpi.rows().length, kpisBefore);
  table('connection').update(c.id, { secret_set_at: 't' });

  const first = await api.sync(c.id);
  assert.deepEqual([first.ok, first.message, first.written, first.skipped], [true, '2 sitios · 26 meses guardados', 26, 0]);
  assert.deepEqual([first.connection.last_sync_ok, first.connection.last_sync_message], [true, first.message]);
  for (const cl of clients) {
    const rows = seo(cl.id);
    assert.equal(rows.length, 13, '12 meses + el mes en curso');
    assert.equal(new Set(rows.map(k => k.period)).size, 13);
    for (const k of rows) {
      assert.ok(/^\d{4}-\d{2}-01$/.test(k.period) && k.source === 'search_console' && k.synced_at && k.currency, k.period);
      assert.ok(Number.isInteger(k.clicks) && k.clicks >= 0 && k.clicks <= k.impressions, 'clics ≤ impresiones');
      assert.deepEqual([k.spend_cents, k.leads, k.conversions, k.revenue_cents], [null, null, null, null], 'solo clics e impresiones');
    }
  }
  // un mes marcado 'manual' y otro sin `source` (como las filas de siempre): los dos cuentan como cargados a mano
  const rows = seo(clients[0].id).sort((a, b) => a.period.localeCompare(b.period));
  kpi.update(rows[0].id, { clicks: 7, impressions: 70, source: 'manual', synced_at: null });
  const legacy = { ...rows[1] }; delete legacy.source; kpi.remove(rows[1].id); kpi.insert({ ...legacy, clicks: 9, impressions: 90 });
  const second = await api.sync(c.id);
  assert.deepEqual([second.ok, second.message, second.written, second.skipped], [true, '2 sitios · 24 meses guardados · 2 meses cargados a mano no se tocaron', 24, 2]);
  const kept = seo(clients[0].id).sort((a, b) => a.period.localeCompare(b.period));
  assert.deepEqual([kept[0].clicks, kept[0].impressions, kept[0].source], [7, 70, 'manual']);
  assert.deepEqual([kept[1].clicks, kept[1].impressions, kept[1].source], [9, 90, undefined]);
  assert.equal(kept.length, 13, 'no duplica meses');
  assert.deepEqual(seo(clients[1].id).map(k => [k.period, k.clicks, k.impressions]).sort(), M.DEMO_GOOGLE.sites.slice(1, 2).flatMap(site => seo(clients[1].id).map(k => [k.period, ...Object.values(M.demoTotals(site, k.period))])).sort(), 'los números salen del sitio y del mes');

  // dos sitios del mismo cliente se suman en la misma fila
  await api.setAccountClient(sites[2].id, clients[1].id);
  const third = await api.sync(c.id);
  assert.deepEqual([third.message, third.written, third.skipped], ['3 sitios · 24 meses guardados · 2 meses cargados a mano no se tocaron', 24, 2]);
  const k = seo(clients[1].id)[0], sum = [sites[1], sites[2]].map(a => M.demoTotals(a.external_id, k.period));
  assert.deepEqual([k.clicks, k.impressions], [sum[0].clicks + sum[1].clicks, sum[0].impressions + sum[1].impressions]);

  for (const cl of clients) for (const row of seo(cl.id)) kpi.remove(row.id);
  await api.removeConnection(c.id);
});
