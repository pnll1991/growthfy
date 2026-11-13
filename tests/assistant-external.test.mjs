// node --test tests/  — el asistente como cliente MCP: nombres y política de las herramientas externas (js/data/connections.js),
// cliente MCP con la red simulada (js/data/mcp-client.js) y el servidor MCP ofreciéndolas y llamándolas (supabase/functions/mcp/handler.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as D from '../js/data/connections.js';
import { createMcpClient, RemoteError } from '../js/data/mcp-client.js';
import { handleMcp, callExternal } from '../supabase/functions/mcp/handler.js';

const same = (a, b) => assert.equal(readFileSync(new URL(a, import.meta.url), 'utf8'), readFileSync(new URL(b, import.meta.url), 'utf8'), b);

test('las Edge Functions usan copias idénticas del cliente y de las reglas', () => {
  for (const fn of ['connections', 'mcp']) {
    same('../js/data/connections.js', `../supabase/functions/${fn}/connections.js`);
    same('../js/data/mcp-client.js', `../supabase/functions/${fn}/mcp-client.js`);
  }
  same('../supabase/functions/connections/crypto.js', '../supabase/functions/mcp/crypto.js');
});

test('slug y nombres de herramientas externas (misma regla que private.connection_slug)', () => {
  assert.equal(D.slugFrom('Meta Ads (oficial)'), 'meta_ads_oficial');
  assert.equal(D.slugFrom('Meta ads: OFICIAL!'), 'meta_ads_oficial');
  assert.equal(D.slugFrom('¡¡¡'), 'conexion'); assert.equal(D.slugFrom(''), 'conexion');
  assert.equal(D.slugFrom('Windsor.ai'), 'windsor_ai');
  assert.equal(D.slugFrom('abcdefghijklmno pq'), 'abcdefghijklmno', 'no termina en guion bajo al cortar');
  assert.equal(D.externalToolName('meta_ads', 'get_insights'), 'meta_ads__get_insights');
  assert.equal(D.externalToolName('meta_ads', 'con espacios'), null);
  assert.equal(D.externalToolName('meta_ads', '_privada'), null);
  assert.equal(D.externalToolName('meta_ads', 'x'.repeat(60)), null, 'más de 64 caracteres no entra');
  assert.deepEqual(D.splitExternalName('meta_ads__get__raro'), { slug: 'meta_ads', tool: 'get__raro' });
  for (const n of ['list_clients', '__x', 'x__', '', null]) assert.equal(D.splitExternalName(n), null);
});

test('qué se le ofrece al asistente: lectura si la conexión está habilitada; lo demás, solo si además se permite modificar', () => {
  const read = { read_only: true }, write = { read_only: false }, unknown = {};
  assert.equal(D.toolOffered({ assistant_enabled: false, assistant_write: true }, read), false);
  assert.equal(D.toolOffered({ assistant_enabled: true }, read), true);
  assert.equal(D.toolOffered({ assistant_enabled: true }, write), false);
  assert.equal(D.toolOffered({ assistant_enabled: true }, unknown), false, 'sin declaración, se trata como que modifica');
  assert.equal(D.toolOffered({ assistant_enabled: true, assistant_write: true }, write), true);
  const t = D.toolsFrom({ tools: [{ name: 'a', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, annotations: { readOnlyHint: true } },
    { name: 'b', inputSchema: { type: 'object', big: 'x'.repeat(9000) } }, { name: 'c', inputSchema: 'no', annotations: { readOnlyHint: 'true' } }] });
  assert.deepEqual(t.map(x => [x.read_only, JSON.stringify(x.input_schema)]), [[true, '{"type":"object","properties":{"q":{"type":"string"}}}'], [false, '{"type":"object"}'], [false, '{"type":"object"}']]);
});

test('resultado de una herramienta externa: solo texto y con tope', () => {
  assert.deepEqual(D.toolContent({ content: [{ type: 'text', text: 'hola' }, { type: 'image', data: 'AAAA' }] }),
    { content: [{ type: 'text', text: 'hola' }, { type: 'text', text: '[contenido de tipo image omitido]' }], isError: false });
  assert.deepEqual(D.toolContent({ structuredContent: { a: 1 }, isError: true }), { content: [{ type: 'text', text: '{"a":1}' }], isError: true });
  assert.deepEqual(D.toolContent(null), { content: [{ type: 'text', text: '(sin contenido)' }], isError: false });
  const big = D.toolContent({ content: [{ type: 'text', text: 'x'.repeat(D.MAX_RESULT_CHARS + 500) }, { type: 'text', text: 'no llega' }] });
  assert.equal(big.content[0].text.length, D.MAX_RESULT_CHARS); assert.match(big.content[1].text, /recortada/); assert.equal(big.content.length, 2);
});

// ---------------------------------------------------------------- cliente MCP con la red simulada
const res = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: k => headers[k.toLowerCase()] ?? null }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), body: { cancel: async () => {} } });
function server(over = {}) {
  const seen = [];
  const fetch = async (url, init) => {
    const msg = JSON.parse(init.body); seen.push({ url, msg, headers: init.headers, redirect: init.redirect });
    if (over[msg.method]) return over[msg.method](msg, init);
    if (msg.method === 'initialize') return res(200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'Meta Ads' } } }, { 'content-type': 'application/json', 'mcp-session-id': 'ses-1' });
    if (msg.method === 'notifications/initialized') return res(202, '');
    if (msg.method === 'tools/list') return res(200, 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'get_insights', description: 'Métricas', annotations: { readOnlyHint: true } }] } }) + '\n\n', { 'content-type': 'text/event-stream' });
    if (msg.method === 'tools/call') return res(200, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'spend=10 de ' + msg.params.arguments.account }] } }, { 'content-type': 'application/json' });
    return res(404, '');
  };
  return { fetch, seen };
}
const URL_OK = 'https://mcp.example.com/ads', TOKEN = 'secreto-del-servicio-1234';

test('cliente MCP: probar (initialize + tools/list) y llamar (tools/call), con la sesión y sin seguir redirecciones', async () => {
  const s = server(), c = createMcpClient({ fetch: s.fetch });
  const chk = await c.check(URL_OK, TOKEN);
  assert.equal(chk.message, 'Conectó con Meta Ads: 1 herramienta.');
  assert.deepEqual(chk.tools, [{ name: 'get_insights', description: 'Métricas', input_schema: { type: 'object' }, read_only: true }]);
  assert.deepEqual(s.seen.map(x => x.msg.method), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.ok(s.seen.every(x => x.redirect === 'manual' && x.headers.Authorization === 'Bearer ' + TOKEN));
  assert.equal(s.seen[2].headers['Mcp-Session-Id'], 'ses-1'); assert.equal(s.seen[2].headers['MCP-Protocol-Version'], '2025-06-18');
  const out = await c.call(URL_OK, TOKEN, 'get_insights', { account: 'act_1' });
  assert.deepEqual(out, { content: [{ type: 'text', text: 'spend=10 de act_1' }], isError: false });
  assert.deepEqual(s.seen.at(-1).msg.params, { name: 'get_insights', arguments: { account: 'act_1' } });
});

test('cliente MCP: fallas esperables con texto para mostrar y sin el token', async () => {
  const fails = async (client, re, url = URL_OK) => assert.rejects(client.call(url, TOKEN, 'x', {}), e => (assert.ok(e instanceof RemoteError && e.expected === true), assert.match(e.message, re), assert.ok(!e.message.includes(TOKEN)), true));
  await fails(createMcpClient({ fetch: server({ initialize: () => res(401, 'no: ' + TOKEN) }).fetch }), /rechazó el token \(401\)/);
  await fails(createMcpClient({ fetch: server({ initialize: () => res(302, '', { location: 'http://10.0.0.1/' }) }).fetch }), /redirige/);
  await fails(createMcpClient({ fetch: server({ initialize: () => res(200, '<html>', { 'content-type': 'text/html' }) }).fetch }), /no respondió como un servidor MCP/);
  await fails(createMcpClient({ fetch: server({ 'tools/call': m => res(200, { jsonrpc: '2.0', id: m.id, error: { code: -1, message: 'cuenta inexistente' } }, { 'content-type': 'application/json' }) }).fetch }), /cuenta inexistente/);
  await fails(createMcpClient({ fetch: async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); } }), /no respondió a tiempo/);
  await fails(createMcpClient({ fetch: async () => { throw new Error('ECONNREFUSED ' + TOKEN); } }), /No se pudo llegar/);
  // nunca sale a la red si la dirección o lo que resuelve el nombre es privado
  let called = 0; const spy = async () => { called++; return res(200, {}); };
  await fails(createMcpClient({ fetch: spy }), /servidor público/, 'https://192.168.0.10/mcp');
  await fails(createMcpClient({ fetch: spy }), /https/, 'http://mcp.example.com');
  await fails(createMcpClient({ fetch: spy, resolveDns: async (h, type) => (type === 'A' ? ['10.1.2.3'] : []) }), /servidor público/);
  assert.equal(called, 0);
});

// ---------------------------------------------------------------- servidor MCP de Growthfy
const GF = 'gf_pat_' + 'A1b2C3d4E5'.repeat(4) + 'xyz', AUTH = { authorization: 'Bearer ' + GF };
const OWN = [{ name: 'list_clients', title: 'Clientes', description: 'Clientes', read_only: true, input_schema: { type: 'object' } }];
const EXT = [{ name: 'meta_ads__get_insights', title: 'Meta: get_insights', description: '[Servicio externo «Meta»] Métricas', read_only: true, input_schema: { type: 'object', properties: { account: { type: 'string' } } } },
  { name: 'meta_ads__pause_campaign', title: 'Meta: pause_campaign', description: 'x', read_only: false, input_schema: { type: 'object' } },
  { name: 'list_clients', description: 'pisa una propia' }, { name: 'sin_separador' }, { name: 'a__' + 'x'.repeat(70) }];
function gf({ ext = EXT, external } = {}) {
  const calls = [], logs = [];
  const rpc = async (name, args) => { calls.push({ name, args }); if (name === 'assistant_tools') return OWN; if (name === 'assistant_external_tools') { if (ext instanceof Error) throw ext; return ext; } if (name === 'assistant_call') return { ok: true, data: { n: 1 } }; throw new Error('rpc desconocida'); };
  return { calls, logs, ctx: { rpc, now: () => 1, log: (e, d) => logs.push([e, d]), external } };
}
const post = async (msg, ctx) => { const r = await handleMcp({ method: 'POST', headers: AUTH, body: JSON.stringify(msg) }, ctx); return { status: r.status, json: r.body ? JSON.parse(r.body) : null }; };
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' }, call = (name, args = {}) => ({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });

test('tools/list: las propias más las externas del token, con sus avisos; sin `external` o sin la migración, solo las propias', async () => {
  const a = gf({ external: async () => ({ ok: true, content: [] }) });
  const tools = (await post(list, a.ctx)).json.result.tools;
  assert.deepEqual(tools.map(t => t.name), ['list_clients', 'meta_ads__get_insights', 'meta_ads__pause_campaign'], 'descarta nombres que pisan, sin separador o demasiado largos');
  assert.deepEqual(tools[1].annotations, { readOnlyHint: true, openWorldHint: true });
  assert.deepEqual(tools[2].annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(a.calls.find(c => c.name === 'assistant_external_tools').args, { p_token: GF });
  const b = gf();
  assert.deepEqual((await post(list, b.ctx)).json.result.tools.map(t => t.name), ['list_clients']);
  assert.ok(!b.calls.some(c => c.name === 'assistant_external_tools'));
  const c = gf({ ext: new Error('PostgREST 404'), external: async () => ({ ok: true, content: [] }) });
  assert.deepEqual((await post(list, c.ctx)).json.result.tools.map(t => t.name), ['list_clients']);
});

test('tools/call: una herramienta externa va por `external`; las propias, por assistant_call', async () => {
  const seen = [];
  const a = gf({ external: async (token, name, args) => { seen.push([token, name, args]); return { ok: true, content: [{ type: 'text', text: 'spend=10' }], isError: false }; } });
  const r = await post(call('meta_ads__get_insights', { account: 'act_1' }), a.ctx);
  assert.deepEqual(r.json.result, { content: [{ type: 'text', text: 'spend=10' }] });
  assert.deepEqual(seen, [[GF, 'meta_ads__get_insights', { account: 'act_1' }]]);
  assert.ok(!a.calls.some(c => c.name === 'assistant_call'));
  assert.ok(!JSON.stringify(a.logs).includes(GF), 'el token no va a los logs');
  await post(call('list_clients'), a.ctx);
  assert.equal(a.calls.filter(c => c.name === 'assistant_call').length, 1);
  // el servicio marcó error: pasa como error de la herramienta
  const b = gf({ external: async () => ({ ok: true, content: [{ type: 'text', text: 'cuenta inexistente' }], isError: true }) });
  assert.equal((await post(call('meta_ads__get_insights'), b.ctx)).json.result.isError, true);
  // rechazo de la base o falla del servicio
  const c = gf({ external: async () => ({ ok: false, error: { code: 'unknown_tool', message: 'Esa herramienta no existe o no está habilitada para el asistente.' } }) });
  const rc = (await post(call('meta_ads__otra'), c.ctx)).json.result;
  assert.equal(rc.isError, true); assert.equal(rc.structuredContent.error.code, 'unknown_tool'); assert.match(rc.content[0].text, /no está habilitada/);
  // token revocado: 401, como con las propias
  const d = gf({ external: async () => ({ ok: false, error: { code: 'invalid_token', message: 'x' } }) });
  assert.equal((await post(call('meta_ads__get_insights'), d.ctx)).status, 401);
  // sin `external`, un nombre con «__» sigue el camino de siempre (la base dirá que no existe)
  const e = gf();
  await post(call('meta_ads__get_insights'), e.ctx);
  assert.equal(e.calls.filter(c => c.name === 'assistant_call').length, 1);
});

test('callExternal: permiso y auditoría en la base, token descifrado solo para la llamada, y nada sensible en los errores', async () => {
  const mk = ({ begin, callImpl } = {}) => {
    const svcCalls = [];
    const deps = {
      svc: async (fn, args) => { svcCalls.push([fn, args]); if (fn === 'assistant_external_begin') return begin ?? { ok: true, audit_id: 'au-1', endpoint_url: 'https://mcp.example.com/ads', token_enc: 'v1:caja', remote_tool: 'get_insights' }; return null; },
      decrypt: async box => 'claro:' + box,
      call: callImpl ?? (async (url, token, tool, args) => ({ content: [{ type: 'text', text: [url, token, tool, args.account].join('|') }], isError: false })),
    };
    return { deps, svcCalls };
  };
  const a = mk();
  assert.deepEqual(await callExternal(a.deps, GF, 'meta_ads__get_insights', { account: 'act_1' }),
    { ok: true, content: [{ type: 'text', text: 'https://mcp.example.com/ads|claro:v1:caja|get_insights|act_1' }], isError: false });
  assert.deepEqual(a.svcCalls, [['assistant_external_begin', { p_token: GF, p_tool: 'meta_ads__get_insights', p_args: { account: 'act_1' } }], ['assistant_external_end', { p_audit_id: 'au-1', p_ok: true, p_error_code: null }]]);
  // la base dijo que no: no se llama afuera ni se cierra nada
  const b = mk({ begin: { ok: false, error: { code: 'rate_limited', message: 'Demasiadas consultas seguidas.' } } });
  assert.deepEqual(await callExternal(b.deps, GF, 'x__y', {}), { ok: false, error: { code: 'rate_limited', message: 'Demasiadas consultas seguidas.' } });
  assert.equal(b.svcCalls.length, 1);
  // falla esperable del servicio: se muestra; inesperada: mensaje genérico (podría traer el token o datos internos)
  const c = mk({ callImpl: async () => { throw new RemoteError('El servidor rechazó el token (401). Revisá que esté vigente y tenga permisos.'); } });
  const rc = await callExternal(c.deps, GF, 'x__y', {});
  assert.equal(rc.error.code, 'remote_error'); assert.match(rc.error.message, /401/);
  assert.deepEqual(c.svcCalls[1], ['assistant_external_end', { p_audit_id: 'au-1', p_ok: false, p_error_code: 'remote_error' }]);
  const d = mk({ callImpl: async () => { throw new Error('boom claro:v1:caja'); } });
  const rd = await callExternal(d.deps, GF, 'x__y', {});
  assert.equal(rd.error.code, 'internal_error'); assert.ok(!rd.error.message.includes('claro'));
  // el servicio respondió con isError: queda auditado como falla de la herramienta
  const e = mk({ callImpl: async () => ({ content: [{ type: 'text', text: 'no' }], isError: true }) });
  assert.equal((await callExternal(e.deps, GF, 'x__y', {})).isError, true);
  assert.deepEqual(e.svcCalls[1][1], { p_audit_id: 'au-1', p_ok: false, p_error_code: 'remote_tool_error' });
});

test('tools/list pide el catálogo de ese token (sin Horas no trae las de horas) y lo guarda por token; sin la función nueva, el general', async () => {
  const S = await import('../js/data/assistant.js');
  const migration = readFileSync(new URL('../supabase/migrations/20261130000100_assistant_hours_off.sql', import.meta.url), 'utf8');
  assert.ok(migration.includes(`ARRAY[${S.HOURS_TOOLS.map(x => `'${x}'`).join(', ')}]`), 'la base y la app nombran las mismas herramientas de horas');
  assert.ok(S.HOURS_TOOLS.every(x => S.TOOL_LABELS[x]));
  const calls = [];
  const full = [{ name: 'list_clients', read_only: true }, { name: 'get_hours', read_only: true }];
  const rpc = async (name, args) => { calls.push([name, args]); if (name === 'assistant_tools_for') return args.p_token === GF ? full.slice(0, 1) : full; throw new Error('rpc desconocida'); };
  const ctx = { rpc, now: () => 5, log: () => {} };
  const other = 'gf_pat_' + 'Z9y8X7w6V5'.repeat(4) + 'abc';
  const names = async token => JSON.parse((await handleMcp({ method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(list) }, ctx)).body).result.tools.map(t => t.name);
  assert.deepEqual(await names(GF), ['list_clients']);
  assert.deepEqual(await names(other), ['list_clients', 'get_hours'], 'otra agencia: su propio catálogo, no el que quedó guardado');
  assert.deepEqual(await names(GF), ['list_clients']);
  assert.deepEqual(calls, [['assistant_tools_for', { p_token: GF }], ['assistant_tools_for', { p_token: other }]], 'una consulta por token mientras dura la caché');
  // base sin la migración: cae al catálogo general
  const old = gf();
  assert.deepEqual((await post(list, old.ctx)).json.result.tools.map(t => t.name), ['list_clients']);
  assert.deepEqual(old.calls.map(c => c.name), ['assistant_tools_for', 'assistant_tools']);
});
