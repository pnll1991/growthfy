// node --test tests/connections.test.mjs — Conexiones: reglas y MCP (js/data/connections.js), cifrado del token (supabase/functions/connections/crypto.js)
// y funciones puras y demo del módulo (js/modules/connections.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as D from '../js/data/connections.js';
import * as K from '../supabase/functions/connections/crypto.js';
import * as G from '../js/data/search-console.js';
import * as G4 from '../js/data/ga4.js';
import * as GADS from '../js/data/google-ads.js';
import * as META from '../js/data/meta-ads.js';

// core.js lee window/location al importarse: se simula un navegador mínimo en modo demo.
globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const M = await import('../js/modules/connections.js');
const { table } = await import('../js/demo/db.js');
// Los escenarios de una sola conexión requieren clientes sin otras cuentas del mismo proveedor.
const unassigned = (client, provider) => !table('connection_account').rows().some(a =>
  a.client_id === client && table('connection').get(a.connection_id)?.provider === provider);

// ---------------------------------------------------------------- js/data/connections.js
test('la Edge Function usa una copia idéntica de las reglas', () => {
  assert.equal(readFileSync(new URL('../js/data/connections.js', import.meta.url), 'utf8'), readFileSync(new URL('../supabase/functions/connections/connections.js', import.meta.url), 'utf8'));
});

test('catálogo: se conectan un servidor MCP (token), Search Console y Google Analytics 4 (inicio de sesión); el resto, próximamente', () => {
  assert.deepEqual(D.PROVIDERS.filter(p => p.available).map(p => [p.id, p.auth]), [['mcp', 'token'], ['search_console', 'oauth'], ['ga4', 'oauth'], ['google_ads', 'oauth'], ['meta_ads', 'oauth']]);
  assert.deepEqual(D.PROVIDERS.filter(p => !p.available).map(p => p.id), []);
  assert.deepEqual(D.PROVIDERS.filter(p => p.syncs).map(p => p.id), ['search_console', 'ga4', 'google_ads', 'meta_ads'], 'todos los que se conectan iniciando sesión traen datos');
  assert.deepEqual([D.providerOf('ga4').label, D.providerOf('ga4').accountLabel], ['Google Analytics 4', 'Propiedad']);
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
  assert.match(D.connectionErrors({ provider: 'google_ads', name: 'Ads' }).provider, /Google Ads se conecta iniciando sesión, no con un formulario/);
  assert.match(D.connectionErrors({ provider: 'meta_ads', name: 'Meta' }).provider, /Meta Ads se conecta iniciando sesión, no con un formulario/);
  assert.equal(D.connectionErrors({ provider: 'meta_ads', name: 'Meta' }).endpoint_url, undefined, 'la dirección solo se pide para MCP');
  // Search Console y GA4: no se crean por formulario, pero la que ya existe se puede renombrar (sin dirección)
  assert.deepEqual(D.connectionErrors({ provider: 'ga4', name: 'GA' }), { provider: 'Google Analytics 4 se conecta iniciando sesión, no con un formulario.' });
  assert.deepEqual(D.connectionErrors({ id: 'cn4', provider: 'ga4', name: 'GA', endpoint_url: '' }), {});
  assert.match(D.connectionErrors({ id: 'cn4', provider: 'ga4', name: ' ' }).name, /Ponele un nombre/);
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
  assert.equal(D.statusText({ provider: 'ga4' }), 'Falta conectar la cuenta');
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

// ---------------------------------------------------------------- textos por proveedor (Search Console / Google Analytics 4)
const GA = { id: 'g', provider: 'ga4', name: 'Google Analytics · a@b.com', slug: 'google_analytics', assistant_enabled: false, assistant_write: false, endpoint_url: null,
  account_label: 'a@b.com', secret_set_at: 't', last_check_ok: true, tools: [], last_sync_at: null, last_sync_ok: null, last_sync_message: null };

test('providerText: Search Console habla de sitios (masculino), clics e impresiones y canal SEO', () => {
  const t = M.providerText('search_console');
  assert.deepEqual([t.one, t.many, t.fem, t.a, t.the, t.thePlural, t.each, t.eachOne, t.title, t.none], ['sitio', 'sitios', false, 'un sitio', 'el sitio', 'los sitios', 'cada sitio', 'cada uno', 'Sitios', 'Sin sitios']);
  assert.deepEqual([t.count(1), t.count(3), t.count(0)], ['1 sitio', '3 sitios', '0 sitios']);
  assert.deepEqual([t.service, t.prefix, t.channel, t.connectLabel], ['Search Console', 'Search Console', 'SEO', 'Conectar Google Search Console']);
  assert.deepEqual([t.refresh, t.refreshed, t.refreshFailed, t.removed], ['Actualizar sitios', 'Sitios actualizados', 'No se pudieron leer los sitios', 'Sitio quitado']);
  assert.deepEqual([t.checkMessage(1), t.checkMessage(3)], ['Conectó con Google: 1 sitio.', 'Conectó con Google: 3 sitios.']);
  assert.equal(t.noAssigned, 'Asigná al menos un sitio a un cliente para traer sus datos.');
  assert.deepEqual([t.assignment(1, 3), t.assignment(2, 3), t.assignment(0, 3)], ['1 sitio sin asignar de 3: todavía no trae datos', '2 sitios sin asignar de 3: todavía no trae datos', 'Todos los sitios están asignados a un cliente']);
  assert.equal(t.listHelp, 'Son los sitios de Search Console de esa cuenta: se leen solos. Asigná cada uno a un cliente: solo los sitios asignados traen datos.');
  assert.equal(t.listEmpty, 'Todavía no hay sitios. Tocá «Actualizar sitios» para leerlos de la cuenta de Google.');
  assert.equal(t.listOff, 'Los sitios aparecen acá cuando conectás la cuenta de Google.');
  assert.deepEqual([t.connectFirst, t.connectToRead], ['Conectá la cuenta para leer sus sitios.', 'Conectá la cuenta de Google para traer sus sitios.']);
  assert.equal(t.dataHelp, 'Guarda los clics y las impresiones de cada mes (los últimos 12 y el mes en curso) en los KPIs del cliente, canal SEO: se ven en Reportes → KPIs y en la ficha del cliente. Nunca pisa un mes que alguien cargó a mano, y se actualiza sola todos los días.');
  assert.match(t.reconnectHelp, /solo lectura.*los sitios y sus clientes quedan como están\.$/);
  assert.deepEqual([t.clientOf('a.com'), t.removeLabel('a.com'), t.removeTitle], ['Cliente del sitio a.com', 'Quitar el sitio a.com', 'Quitar el sitio de la lista']);
  assert.equal(t.deleteText(3), 'se borran el acceso a la cuenta de Google y sus sitios (3 sitios, con el cliente que tenían asignado), y se dejan de traer datos. Los que ya se guardaron en los KPIs de los clientes quedan.');
  assert.equal(t.deleteText(0), 'se borran el acceso a la cuenta de Google y sus sitios, y se dejan de traer datos. Los que ya se guardaron en los KPIs de los clientes quedan.');
  assert.deepEqual([t.connected(0, 0), t.connected(3, 2), t.connected(3, 0)], ['Todavía no se leyeron sus sitios: tocá «Actualizar sitios» y después asigná cada uno a un cliente.',
    'Ahora asigná cada sitio a un cliente: solo los sitios asignados traen datos.', 'Todos sus sitios ya están asignados a un cliente.']);
});

test('providerText: Google Analytics 4 habla de propiedades (femenino), sesiones, eventos clave e ingresos y canal Sitio web', () => {
  const t = M.providerText('ga4');
  assert.deepEqual([t.one, t.many, t.fem, t.a, t.the, t.thePlural, t.each, t.eachOne, t.title, t.none], ['propiedad', 'propiedades', true, 'una propiedad', 'la propiedad', 'las propiedades', 'cada propiedad', 'cada una', 'Propiedades', 'Sin propiedades']);
  assert.deepEqual([t.count(1), t.count(2)], ['1 propiedad', '2 propiedades']);
  assert.deepEqual([t.service, t.prefix, t.channel, t.connectLabel], ['Google Analytics 4', 'Google Analytics', 'Sitio web', 'Conectar Google Analytics 4']);
  assert.deepEqual([t.refresh, t.refreshed, t.refreshFailed, t.removed], ['Actualizar propiedades', 'Propiedades actualizadas', 'No se pudieron leer las propiedades', 'Propiedad quitada']);
  assert.deepEqual([t.checkMessage(1), t.checkMessage(2)], ['Conectó con Google: 1 propiedad.', 'Conectó con Google: 2 propiedades.']);
  assert.equal(t.noAssigned, 'Asigná al menos una propiedad a un cliente para traer sus datos.');
  assert.deepEqual([t.assignment(1, 2), t.assignment(2, 2), t.assignment(0, 2)], ['1 propiedad sin asignar de 2: todavía no trae datos', '2 propiedades sin asignar de 2: todavía no trae datos', 'Todas las propiedades están asignadas a un cliente']);
  assert.equal(t.listHelp, 'Son las propiedades de Google Analytics 4 de esa cuenta: se leen solas. Asigná cada una a un cliente: solo las propiedades asignadas traen datos.');
  assert.equal(t.listEmpty, 'Todavía no hay propiedades. Tocá «Actualizar propiedades» para leerlas de la cuenta de Google.');
  assert.equal(t.listOff, 'Las propiedades aparecen acá cuando conectás la cuenta de Google.');
  assert.deepEqual([t.connectFirst, t.connectToRead], ['Conectá la cuenta para leer sus propiedades.', 'Conectá la cuenta de Google para traer sus propiedades.']);
  assert.equal(t.dataHelp, 'Guarda las sesiones, los eventos clave y los ingresos de cada mes (los últimos 12 y el mes en curso) en los KPIs del cliente, canal Sitio web: se ven en Reportes → KPIs y en la ficha del cliente. Nunca pisa un mes que alguien cargó a mano, y se actualiza sola todos los días.');
  assert.match(t.reconnectHelp, /las propiedades y sus clientes quedan como están\.$/);
  assert.deepEqual([t.clientOf('Web'), t.removeLabel('Web'), t.removeTitle], ['Cliente de la propiedad Web', 'Quitar la propiedad Web', 'Quitar la propiedad de la lista']);
  assert.equal(t.deleteText(2), 'se borran el acceso a la cuenta de Google y sus propiedades (2 propiedades, con el cliente que tenían asignado), y se dejan de traer datos. Los que ya se guardaron en los KPIs de los clientes quedan.');
  assert.deepEqual([t.connected(0, 0), t.connected(2, 1), t.connected(2, 0)], ['Todavía no se leyeron sus propiedades: tocá «Actualizar propiedades» y después asigná cada una a un cliente.',
    'Ahora asigná cada propiedad a un cliente: solo las propiedades asignadas traen datos.', 'Todas sus propiedades ya están asignadas a un cliente.']);
});

test('providerText: los sustantivos son los de los drivers del servidor y todo proveedor con inicio de sesión tiene sus textos', () => {
  for (const [id, driver] of [['search_console', G.SC_DRIVER], ['ga4', G4.GA4_DRIVER], ['google_ads', GADS.ADS_DRIVER], ['meta_ads', META.META_DRIVER]]) assert.deepEqual([M.providerText(id).one, M.providerText(id).many], driver.noun, id);
  assert.deepEqual(M.oauthProviders().map(p => p.id), ['search_console', 'ga4', 'google_ads', 'meta_ads']);
  assert.deepEqual([...Object.keys(G4.GOOGLE_PROVIDERS), 'meta_ads'], M.oauthProviders().map(p => p.id), 'los mismos que conecta el servidor');
  assert.deepEqual(M.oauthProviders().map(p => M.brandOf(p.id)), ['Google', 'Google', 'Google', 'Meta']);
  for (const p of M.oauthProviders()) {
    const t = M.providerText(p.id);
    assert.ok((t.one !== 'cuenta' || p.id === 'google_ads') && t.channel && t.prefix && t.service, p.id);
    assert.equal(t.title, p.accountLabel === 'Sitio' ? 'Sitios' : p.accountLabel === 'Propiedad' ? 'Propiedades' : t.title, 'coincide con accountLabel del catálogo');
    assert.ok(p.hint.includes('canal ' + t.channel), 'el catálogo nombra el mismo canal');
  }
  // sin entrada propia (un servidor MCP, uno desconocido): habla de cuentas y nunca falla
  for (const id of ['mcp', 'otro', null, undefined]) {
    const t = M.providerText(id);
    assert.deepEqual([t.a, t.thePlural, t.count(2), t.none], ['una cuenta', 'las cuentas', '2 cuentas', 'Sin cuentas'], String(id));
    assert.ok(t.dataHelp && t.listHelp && t.deleteText(1) && t.connected(1, 1) && t.connectLabel);
  }
  assert.equal(M.providerText('mcp').connectLabel, 'Conectar Servidor MCP');
});

test('connectionSummary, syncState y sitesText de GA4: propiedades en vez de sitios', () => {
  const s = M.connectionSummary(GA, { g: { total: 2, unassigned: 1 } });
  assert.deepEqual({ oauth: s.oauth, status: s.status, statusText: s.statusText, provider: s.provider, account: s.account, host: s.host, tools: s.tools, counts: s.counts, assistant: s.assistant, sync: s.sync, syncAt: s.syncAt },
    { oauth: true, status: 'ok', statusText: 'Conectada', provider: 'Google Analytics 4', account: 'a@b.com', host: '', tools: 0, counts: '2 propiedades · 1 sin asignar', assistant: '', sync: 'Todavía no se sincronizó.', syncAt: null });
  assert.equal(M.connectionSummary(GA, { g: { total: 1, unassigned: 0 } }).counts, '1 propiedad');
  assert.equal(M.connectionSummary(GA).counts, 'Sin propiedades');
  const off = M.connectionSummary({ ...GA, secret_set_at: null });
  assert.deepEqual([off.statusText, off.sync], ['Falta conectar la cuenta', 'Conectá la cuenta de Google para traer sus propiedades.']);
  assert.equal(M.connectionSummary({ ...GA, last_sync_at: 't', last_sync_ok: true, last_sync_message: '2 propiedades · 26 meses guardados' }).sync, '2 propiedades · 26 meses guardados');
  assert.equal(M.isOauth(GA), true);
  const acc = [{ connection_id: 'g', client_id: 'c1' }, { connection_id: 'g', client_id: null }, { connection_id: 's', client_id: 'c2' }];
  assert.deepEqual(M.syncState(GA, acc), { can: true, reason: '', assigned: 1 });
  assert.deepEqual(M.syncState(GA, [acc[1], acc[2]]), { can: false, reason: 'Asigná al menos una propiedad a un cliente para traer sus datos.', assigned: 0 });
  assert.deepEqual(M.syncState({ ...GA, secret_set_at: null }, acc), { can: false, reason: 'Falta conectar la cuenta de Google.', assigned: 1 });
  assert.equal(M.sitesText({ accounts: 2, unassigned: 2 }, 'ga4'), '2 propiedades · 2 sin asignar');
  assert.equal(M.sitesText({}, 'ga4'), 'Sin propiedades');
  assert.equal(M.sitesText({ accounts: 1 }, 'search_console'), '1 sitio');
});

test('demoGa4Totals: deterministas, enteros, eventos clave ≤ sesiones e ingresos en la moneda pedida', () => {
  const a = M.demoGa4Totals('properties/1', '2026-10-01', 'USD');
  assert.deepEqual(a, M.demoGa4Totals('properties/1', '2026-10-01', 'USD'), 'deterministas');
  assert.notDeepEqual(a, M.demoGa4Totals('properties/1', '2026-09-01', 'USD'));
  assert.notDeepEqual(a, M.demoGa4Totals('properties/2', '2026-10-01', 'USD'));
  assert.deepEqual(Object.keys(a), ['sessions', 'conversions', 'revenue_cents', 'currency'], 'la forma de totalsFromReport');
  assert.equal(M.demoGa4Totals('properties/1', '2026-10-01').currency, 'ARS');
  for (const cur of ['ARS', 'USD']) for (const prop of ['properties/1', 'properties/318204771']) for (let m = 1; m <= 12; m++) {
    const t = M.demoGa4Totals(prop, `2026-${String(m).padStart(2, '0')}-01`, cur);
    assert.ok([t.sessions, t.conversions, t.revenue_cents].every(Number.isInteger) && t.sessions > 0 && t.conversions > 0 && t.conversions <= t.sessions && t.revenue_cents > 0 && t.currency === cur, JSON.stringify(t));
    assert.ok(t.conversions / t.sessions < 0.05 && t.revenue_cents % 100 === 0, 'tasas plausibles');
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
  await assert.rejects(api.createConnection({ provider: 'ga4', name: 'GA', endpoint_url: '' }), /Google Analytics 4 se conecta iniciando sesión, no con un formulario/);
  await assert.rejects(api.createConnection({ provider: 'meta_ads', name: 'Meta', endpoint_url: '' }), /Meta Ads se conecta iniciando sesión, no con un formulario/);
  assert.equal((await api.load()).connections.length, seed.length);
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
  for (const p of ['mcp', 'otro']) await assert.rejects(api.oauthStart(p), /todavía no se puede conectar/, p);
  assert.equal((await api.load()).connections.length, before.connections.length, 'un inicio de sesión rechazado no deja nada');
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

  const clients = (await api.load()).clients.filter(x => !x.is_internal && !x.archived_at && !seo(x.id).length && unassigned(x.id, 'search_console')).slice(0, 2);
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

// ---------------------------------------------------------------- demo: Google Analytics 4
test('demo: Google Analytics 4 se conecta iniciando sesión, lee sus propiedades y convive con Search Console en la misma cuenta', async () => {
  const api = M.demoApi, before = await api.load();
  const sc = (await api.oauthStart('search_console')).connection;
  const r = await api.oauthStart('ga4'), c = r.connection;
  assert.equal(r.demo, true);
  assert.notEqual(c.id, sc.id, 'la misma cuenta de Google tiene una conexión por servicio');
  assert.equal(c.account_label, sc.account_label);
  assert.deepEqual([c.provider, c.endpoint_url, c.account_label, c.name, c.last_check_ok, c.last_check_message, c.last_sync_at, c.last_sync_ok, c.tools],
    ['ga4', null, M.DEMO_GOOGLE.account, 'Google Analytics · ' + M.DEMO_GOOGLE.account, true, 'Conectó con Google: 3 propiedades.', null, null, []]);
  assert.ok(c.secret_set_at && c.secret_hint === null && M.hasAssistant(c) && c.assistant_enabled === false);
  assert.match(c.slug, /^[a-z0-9]+(_[a-z0-9]+)*$/); assert.ok(c.slug.length <= D.SLUG_MAX);
  assert.equal([...before.connections, sc].some(x => x.slug === c.slug), false, 'slug único en la agencia');
  assert.equal(D.statusText(c), 'Conectada');
  const props = (await api.load()).accounts.filter(a => a.connection_id === c.id);
  assert.deepEqual(props.map(a => [a.external_id, a.name]), M.DEMO_GA4.properties.map(p => [p.external_id, p.name]));
  assert.ok(props.length === 3 && props.every(a => a.client_id === null && G4.isProperty(a.external_id) && a.name), 'propiedades sin asignar, con el identificador de GA4');
  assert.equal(new Set([...M.DEMO_GA4.properties, M.DEMO_GA4.extra].map(p => p.external_id)).size, 4);
  assert.deepEqual((await api.load()).accounts.filter(a => a.connection_id === sc.id).map(a => a.external_id), M.DEMO_GOOGLE.sites, 'Search Console sigue con sus sitios');

  // volver a conectar reutiliza la conexión de GA4 (no la de Search Console) y no duplica ni desasigna propiedades
  const client = before.clients.find(x => !x.is_internal && !x.archived_at);
  await api.setAccountClient(props[0].id, client.id);
  table('connection').update(c.id, { secret_set_at: null });
  assert.deepEqual(await api.test(c.id), { ok: false, message: 'Falta conectar la cuenta de Google.', sites: 0 });
  const again = await api.oauthStart('ga4');
  assert.equal(again.connection.id, c.id); assert.ok(again.connection.secret_set_at);
  const after = await api.load();
  assert.equal(after.connections.length, before.connections.length + 2);
  assert.equal(after.accounts.filter(a => a.connection_id === c.id).length, 3);
  assert.equal(after.accounts.find(a => a.id === props[0].id).client_id, client.id);

  // «Actualizar propiedades»
  const t = await api.test(c.id);
  assert.deepEqual([t.ok, t.message, t.sites, t.connection.last_check_ok, t.connection.last_check_message, t.connection.tools], [true, 'Conectó con Google: 3 propiedades.', 3, true, 'Conectó con Google: 3 propiedades.', []]);
  for (const a of after.accounts.filter(a => a.connection_id === c.id)) await api.removeAccount(a.id);
  const one = await api.test(c.id);
  assert.deepEqual([one.ok, one.message, one.sites], [true, 'Conectó con Google: 1 propiedad.', 1], 'sin ninguna, suma una propiedad de ejemplo');
  assert.deepEqual((await api.load()).accounts.filter(a => a.connection_id === c.id).map(a => a.external_id), [M.DEMO_GA4.extra.external_id]);

  // solo el nombre; y el nombre de una conexión nueva se numera si está tomado
  const renamed = await api.updateConnection(c.id, { name: ' Analytics de la agencia ', endpoint_url: 'https://no-se-guarda.com/mcp' });
  assert.deepEqual([renamed.name, renamed.endpoint_url, renamed.slug, renamed.account_label], ['Analytics de la agencia', null, c.slug, M.DEMO_GOOGLE.account]);
  table('connection').update(c.id, { account_label: 'otra@cuenta.com', name: 'Google Analytics · ' + M.DEMO_GOOGLE.account });
  const second = (await api.oauthStart('ga4')).connection;
  assert.notEqual(second.id, c.id); assert.equal(second.name, 'Google Analytics · ' + M.DEMO_GOOGLE.account + ' (2)');
  for (const x of [c, second, sc]) await api.removeConnection(x.id);
  assert.equal((await api.load()).connections.length, before.connections.length);
});

test('demo: sincronizar GA4 guarda sesiones, eventos clave e ingresos en el canal Sitio web y no pisa lo cargado a mano', async () => {
  const api = M.demoApi, kpi = table('kpi_snapshot'), of = (id, channel = 'web') => kpi.rows().filter(k => k.channel === channel && k.client_id === id);
  const { demoSettings } = await import('../js/demo/db.js'), currency = demoSettings().currency;
  const c = (await api.oauthStart('ga4')).connection, kpisBefore = kpi.rows().length;

  const none = await api.sync(c.id);
  assert.deepEqual([none.ok, none.message, none.written, none.skipped], [false, 'Asigná al menos una propiedad a un cliente para traer sus datos.', 0, 0]);
  assert.deepEqual([none.connection.last_sync_ok, none.connection.last_sync_message, !!none.connection.last_sync_at], [false, none.message, true]);
  assert.equal(kpi.rows().length, kpisBefore);

  const clients = (await api.load()).clients.filter(x => !x.is_internal && !x.archived_at && !of(x.id).length && unassigned(x.id, 'ga4')).slice(0, 2);
  const props = (await api.load()).accounts.filter(a => a.connection_id === c.id);
  await api.setAccountClient(props[0].id, clients[0].id); await api.setAccountClient(props[1].id, clients[1].id);
  const seoBefore = clients.map(cl => JSON.stringify(of(cl.id, 'seo')));

  table('connection').update(c.id, { secret_set_at: null });
  assert.deepEqual(await api.sync(c.id).then(r => [r.ok, r.message]), [false, 'Falta conectar la cuenta de Google.']);
  assert.equal(kpi.rows().length, kpisBefore);
  table('connection').update(c.id, { secret_set_at: 't' });

  // un cliente archivado no trae datos
  table('client').update(clients[1].id, { archived_at: '2026-01-01T00:00:00Z' });
  const solo = await api.sync(c.id);
  assert.deepEqual([solo.ok, solo.message, solo.written], [true, '1 propiedad · 13 meses guardados', 13]);
  assert.equal(of(clients[1].id).length, 0);
  table('client').update(clients[1].id, { archived_at: null });

  const first = await api.sync(c.id);
  assert.deepEqual([first.ok, first.message, first.written, first.skipped], [true, '2 propiedades · 26 meses guardados', 26, 0]);
  assert.deepEqual([first.connection.last_sync_ok, first.connection.last_sync_message], [true, first.message]);
  for (const [i, cl] of clients.entries()) {
    const rows = of(cl.id);
    assert.equal(rows.length, 13, '12 meses + el mes en curso');
    assert.equal(new Set(rows.map(k => k.period)).size, 13);
    for (const k of rows) {
      assert.ok(/^\d{4}-\d{2}-01$/.test(k.period) && k.source === 'ga4' && k.synced_at, k.period);
      assert.deepEqual({ sessions: k.sessions, conversions: k.conversions, revenue_cents: k.revenue_cents, currency: k.currency }, M.demoGa4Totals(props[i].external_id, k.period, currency), 'los números salen de la propiedad y del mes');
      assert.ok(k.sessions > 0 && k.conversions <= k.sessions && k.revenue_cents > 0);
      assert.deepEqual([k.spend_cents, k.impressions, k.clicks, k.leads], [null, null, null, null], 'solo sesiones, eventos clave e ingresos');
    }
  }
  assert.deepEqual(clients.map(cl => JSON.stringify(of(cl.id, 'seo'))), seoBefore, 'no toca el canal SEO');

  // filas del canal web que no vinieron de GA4 (a mano, sin `source`, o de otro origen): no se tocan
  const rows = of(clients[0].id).sort((a, b) => a.period.localeCompare(b.period));
  kpi.update(rows[0].id, { sessions: 7, conversions: 1, revenue_cents: 100, source: 'manual', synced_at: null });
  const legacy = { ...rows[1] }; delete legacy.source; kpi.remove(rows[1].id); kpi.insert({ ...legacy, sessions: 9 });
  kpi.update(rows[2].id, { sessions: 11, source: 'search_console' });
  const second = await api.sync(c.id);
  assert.deepEqual([second.ok, second.message, second.written, second.skipped], [true, '2 propiedades · 23 meses guardados · 3 meses cargados a mano no se tocaron', 23, 3]);
  const kept = of(clients[0].id).sort((a, b) => a.period.localeCompare(b.period));
  assert.deepEqual(kept.slice(0, 3).map(k => [k.sessions, k.source]), [[7, 'manual'], [9, undefined], [11, 'search_console']]);
  assert.deepEqual([kept[0].conversions, kept[0].revenue_cents], [1, 100]);
  assert.equal(kept.length, 13, 'no duplica meses');
  kpi.update(kept[2].id, { source: 'ga4' });
  const one = await api.sync(c.id);
  assert.equal(one.message, '2 propiedades · 24 meses guardados · 2 meses cargados a mano no se tocaron');

  // dos propiedades del mismo cliente se suman en la misma fila (misma moneda: los ingresos también)
  await api.setAccountClient(props[2].id, clients[1].id);
  const third = await api.sync(c.id);
  assert.deepEqual([third.message, third.written, third.skipped], ['3 propiedades · 24 meses guardados · 2 meses cargados a mano no se tocaron', 24, 2]);
  const k = of(clients[1].id)[0], sum = [props[1], props[2]].map(a => M.demoGa4Totals(a.external_id, k.period, currency));
  assert.deepEqual([k.sessions, k.conversions, k.revenue_cents, k.currency], [sum[0].sessions + sum[1].sessions, sum[0].conversions + sum[1].conversions, sum[0].revenue_cents + sum[1].revenue_cents, currency]);
  assert.equal(of(clients[1].id).length, 13);

  for (const cl of clients) for (const row of of(cl.id)) kpi.remove(row.id);
  await api.removeConnection(c.id);
  assert.equal(kpi.rows().length, kpisBefore);
});

test('demo: los mensajes de sincronizar son los de syncConnection con el driver de cada servicio', async () => {
  const api = M.demoApi, clients = (await api.load()).clients.filter(x => !x.is_internal && !x.archived_at), kpi = table('kpi_snapshot'), start = kpi.rows().length;
  for (const [provider, driver] of [['search_console', G.SC_DRIVER], ['ga4', G4.GA4_DRIVER]]) {
    // el servidor con la red y la base simuladas: `put_kpis` cuenta lo que le llega
    const server = async accounts => G.syncConnection({ decrypt: async x => x, google: { accessToken: async () => 'a', totals: async () => ({ clicks: 1, impressions: 2 }), report: async () => ({ sessions: 1, conversions: 1, revenue_cents: 1, currency: 'USD' }) },
      svc: async (action, args) => (action === 'sync_targets' ? { token_enc: 'x', accounts } : action === 'put_kpis' ? { written: args.rows.length, skipped_manual: 0 } : { connection: {} }) }, { today: '2026-11-12', months: G.SYNC_MONTHS_MANUAL }, driver);
    const c = (await api.oauthStart(provider)).connection, accounts = (await api.load()).accounts.filter(a => a.connection_id === c.id);
    const free = clients.filter(cl => unassigned(cl.id, provider) && !kpi.rows().some(k => k.client_id === cl.id && ['seo', 'web'].includes(k.channel)));
    assert.equal((await api.sync(c.id)).message, (await server([])).message, provider);
    await api.setAccountClient(accounts[0].id, free[0].id);
    assert.equal((await api.sync(c.id)).message, (await server([{ external_id: accounts[0].external_id, client_id: free[0].id }])).message, provider);
    await api.setAccountClient(accounts[1].id, free[1].id);
    assert.equal((await api.sync(c.id)).message, (await server(accounts.slice(0, 2).map((a, i) => ({ external_id: a.external_id, client_id: free[i].id })))).message, provider);
    assert.equal((await api.test(c.id)).message, (await G.refreshSites({ decrypt: async x => x, google: { accessToken: async () => 'a', sites: async () => accounts, properties: async () => accounts },
      svc: async action => (action === 'get' ? { token_enc: 'x' } : {}) }, driver)).message, provider);
    for (const k of kpi.rows().filter(k => k.source === provider && [free[0].id, free[1].id].includes(k.client_id) && k.synced_at)) kpi.remove(k.id);
    await api.removeConnection(c.id);
  }
  assert.equal(kpi.rows().length, start);
});

test('demo: Google Ads se conecta iniciando sesión y guarda inversión, clics y conversiones en el canal Google Ads sin pisar lo cargado a mano', async () => {
  const api = M.demoApi, rows = () => table('kpi_snapshot').rows(), R = await import('../js/modules/reports.js');
  const c = (await api.oauthStart('google_ads')).connection;
  assert.deepEqual([c.provider, c.name, c.last_check_message], ['google_ads', 'Google Ads · ' + M.DEMO_GOOGLE.account, 'Conectó con Google: 3 cuentas.']);
  const accounts = (await api.load()).accounts.filter(a => a.connection_id === c.id);
  assert.deepEqual(accounts.map(a => a.external_id), M.DEMO_ADS.accounts.map(a => a.external_id));
  assert.ok(accounts.every(a => GADS.parseAccount(a.external_id) && a.client_id === null));
  assert.equal((await api.sync(c.id)).message, 'Asigná al menos una cuenta a un cliente para traer sus datos.');
  const client = (await api.load()).clients.find(x => !x.archived_at).id;
  const before = rows().filter(k => k.client_id === client && k.channel === 'google').map(k => ({ ...k }));
  await api.setAccountClient(accounts[0].id, client);
  const r = await api.sync(c.id), after = rows().filter(k => k.client_id === client && k.channel === 'google');
  assert.ok(r.ok && r.written + r.skipped === 13 && r.skipped === before.length, r.message);
  for (const old of before) assert.deepEqual(after.find(k => k.id === old.id), old, 'lo cargado a mano no se toca');
  const synced = after.filter(k => k.source === 'google_ads');
  assert.equal(synced.length, r.written);
  assert.ok(synced.every(k => k.spend_cents > 0 && k.clicks <= k.impressions && k.conversions <= k.clicks && k.revenue_cents >= 0 && k.currency && k.synced_at && k.sessions == null));
  const t = M.demoAdsTotals('4471029385', '2026-10-01', 'USD');
  assert.deepEqual(M.demoAdsTotals('4471029385', '2026-10-01', 'USD'), t, 'determinista');
  assert.equal(R.kpiOrigin({ source: 'google_ads', synced_at: 'x' }).label, 'Google Ads');
});

test('Meta Ads en la pantalla: textos con Meta, vuelta del inicio de sesión y vencimiento del acceso', () => {
  const t = M.providerText('meta_ads');
  assert.deepEqual([t.brand, t.accountTitle, t.connectWith, t.opening, t.title, t.a], ['Meta', 'Cuenta de Meta', 'Conectar con Meta', 'Abriendo Meta…', 'Cuentas publicitarias', 'una cuenta publicitaria']);
  assert.equal(t.checkMessage(2), 'Conectó con Meta: 2 cuentas publicitarias.');
  assert.match(t.reconnectHelp, /vence cada 60 días/);
  assert.match(t.reconnectHelp, /publicar en Facebook e Instagram/);
  assert.doesNotMatch(t.reconnectHelp, /solo lectura/);
  assert.ok(!/Google/.test(JSON.stringify([t.listEmpty, t.listOff, t.connectToRead, t.reconnectHelp, t.deleteText(1), t.dataHelp])), 'nada dice Google');
  assert.deepEqual([M.providerText('ga4').brand, M.providerText('ga4').connectWith, M.providerText('mcp').brand], ['Google', 'Conectar con Google', 'Google']);
  assert.deepEqual(M.googleReturn('#/conexiones?google=ok&id=abc&via=meta'), { result: 'ok', id: 'abc', via: 'meta' });
  assert.deepEqual(M.googleReturn('#/conexiones?google=cancelada&via=meta'), { result: 'cancelada', id: null, via: 'meta' });
  assert.deepEqual(M.googleReturn('#/conexiones?google=ok&id=abc&via=otra'), { result: 'ok', id: 'abc' });
  assert.equal(M.withoutGoogleReturn('#/conexiones?google=ok&id=abc&via=meta'), '#/conexiones');
  assert.deepEqual(M.syncState({ id: 'm', provider: 'meta_ads', secret_set_at: null }, []).reason, 'Falta conectar la cuenta de Meta.');
  const now = Date.parse('2026-11-13T12:00:00Z'), c = days => ({ provider: 'meta_ads', secret_set_at: 'x', secret_expires_at: new Date(now + days * 86400000).toISOString() });
  assert.deepEqual(M.accessExpiry(c(45), now), { expired: false, soon: false, text: 'El acceso de Meta vence en 45 días; Growthfy intenta renovarlo solo.' });
  assert.deepEqual(M.accessExpiry(c(5), now), { expired: false, soon: true, text: 'El acceso de Meta vence en 5 días. Volvé a conectar la cuenta para no dejar de traer datos.' });
  assert.match(M.accessExpiry(c(1), now).text, /vence mañana/);
  assert.deepEqual(M.accessExpiry(c(-2), now), { expired: true, soon: false, text: 'El acceso de Meta venció. Volvé a conectar la cuenta para seguir trayendo datos.' });
  for (const x of [null, {}, { provider: 'ga4', secret_set_at: 'x' }, { provider: 'meta_ads', secret_set_at: 'x', secret_expires_at: null }, { ...c(5), secret_set_at: null }]) assert.equal(M.accessExpiry(x, now), null);
});

test('demo: Meta Ads se conecta, vence a los 60 días y guarda inversión, clics, leads y compras en el canal Meta Ads sin pisar lo cargado a mano', async () => {
  const api = M.demoApi, rows = () => table('kpi_snapshot').rows(), R = await import('../js/modules/reports.js');
  const c = (await api.oauthStart('meta_ads')).connection;
  assert.deepEqual([c.provider, c.name, c.account_label, c.last_check_message], ['meta_ads', 'Meta Ads · ' + M.DEMO_META.account, M.DEMO_META.account, 'Conectó con Meta: 3 cuentas publicitarias.']);
  assert.ok(M.accessExpiry(c) && !M.accessExpiry(c).soon && /vence en (59|60) días/.test(M.accessExpiry(c).text));
  assert.equal((await api.oauthStart('ga4')).connection.secret_expires_at, null, 'las de Google no vencen');
  const accounts = (await api.load()).accounts.filter(a => a.connection_id === c.id);
  assert.ok(accounts.length === 3 && accounts.every(a => META.isAdAccount(a.external_id) && a.client_id === null));
  assert.equal((await api.sync(c.id)).message, 'Asigná al menos una cuenta publicitaria a un cliente para traer sus datos.');
  const client = (await api.load()).clients.find(x => !x.archived_at).id;
  const before = rows().filter(k => k.client_id === client && k.channel === 'meta').map(k => ({ ...k }));
  await api.setAccountClient(accounts[0].id, client);
  const r = await api.sync(c.id), after = rows().filter(k => k.client_id === client && k.channel === 'meta');
  assert.ok(r.ok && r.written + r.skipped === 13 && r.skipped === before.length, r.message);
  assert.match(r.message, /^1 cuenta publicitaria · /);
  for (const old of before) assert.deepEqual(after.find(k => k.id === old.id), old, 'lo cargado a mano no se toca');
  const synced = after.filter(k => k.source === 'meta_ads');
  assert.equal(synced.length, r.written);
  assert.ok(synced.every(k => k.spend_cents > 0 && k.clicks <= k.impressions && k.leads >= 0 && k.conversions >= 0 && k.currency && k.synced_at));
  assert.equal(R.kpiOrigin({ source: 'meta_ads', synced_at: 'x' }).label, 'Meta Ads');
  table('connection').update(c.id, { secret_set_at: null });
  assert.deepEqual(await api.test(c.id), { ok: false, message: 'Falta conectar la cuenta de Meta.', sites: 0 });
});
