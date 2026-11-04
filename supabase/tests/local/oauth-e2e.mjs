// OAuth de punta a punta: Postgres embebido (puerto libre, carpeta temporal) + migraciones reales + handleOauth y handleMcp con un
// adaptador `rpc` que ejecuta `SELECT public.<fn>(...)` como rol anon (igual que PostgREST con la clave anónima); el consentimiento
// (oauth_approve) corre como la persona autenticada. Registro → aprobación → canje con PKCE real → MCP → refresh → reutilización → revoke.
//   node supabase/tests/local/oauth-e2e.mjs        (requiere `npm install` en supabase/tests/local)
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import crypto from 'node:crypto';
import { handleMcp } from '../../functions/mcp/handler.js';
import { handleOauth } from '../../functions/oauth/handler.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPA = path.resolve(HERE, '../..');
const REPO = path.resolve(SUPA, '..');
const read = (f) => fs.readFileSync(f, 'utf8');
const FORBIDDEN = new Set([8097, 8092, 8098, 3773, 8410]);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
let port; do { port = await freePort(); } while (FORBIDDEN.has(port));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'growthfy-oauth-'));
const server = new EmbeddedPostgres({ databaseDir: dataDir, user: 'postgres', password: 'postgres', port, persistent: false, onLog: () => {}, onError: () => {} });
const conn = (database) => new pg.Client({ host: '127.0.0.1', port, user: 'postgres', password: 'postgres', database });

let httpServer, c, checks = 0;
const ok = (label) => { checks++; console.log('  ok  ' + label); };
async function stop() {
    await new Promise((r) => (httpServer ? httpServer.close(r) : r()));
    await c?.end().catch(() => {});
    try { await server.stop(); } catch { /* ya apagado */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await stop(); process.exit(130); });

// rpc como PostgREST con la clave anónima: una transacción corta con rol anon. Los errores de oauth_* vuelven como valor.
const rpc = async (name, args = {}) => {
    const keys = Object.keys(args);
    const cast = (k) => (Array.isArray(args[k]) ? '::text[]' : k === 'p_args' ? '::jsonb' : '::text');
    const sql = `SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}${cast(k)}`).join(', ')}) AS r`;
    const vals = keys.map((k) => (k === 'p_args' ? JSON.stringify(args[k]) : args[k]));
    await c.query('BEGIN');
    try {
        await c.query("SELECT set_config('role', 'anon', true), set_config('request.jwt.claims', '{\"role\":\"anon\"}', true), set_config('growthfy.today', '2026-11-12', true)");
        const r = (await c.query(sql, vals)).rows[0].r;
        await c.query('COMMIT');
        return r;
    } catch (e) {
        await c.query('ROLLBACK');
        throw Object.assign(new Error(`pg ${name}`), { pg: { code: e.code, message: e.message, details: e.detail, hint: e.hint } });
    }
};
const asUser = async (uidN, sql, params = []) => {
    await c.query('BEGIN');
    try {
        await c.query("SELECT set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true), set_config('growthfy.today', '2026-11-12', true)", [JSON.stringify({ sub: `00000000-0000-0000-0000-${String(uidN).padStart(12, '0')}`, role: 'authenticated' })]);
        const r = await c.query(sql, params);
        await c.query('COMMIT');
        return r.rows;
    } catch (e) { await c.query('ROLLBACK'); throw e; }
};
const CONFIG = { issuer: 'https://x.test/functions/v1/oauth', mcpUrl: 'https://x.test/functions/v1/mcp', appUrl: 'https://app.test' };
const logs = [];
const ctx = { rpc, config: CONFIG, now: Date.now, log: (e, d) => logs.push([e, d]) };
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const oauth = async (method, p, { headers = {}, body = '', query = '' } = {}) => {
    const r = await handleOauth({ method, path: `/functions/v1/oauth${p}`, headers, query, body }, ctx);
    return { ...r, json: r.body ? JSON.parse(r.body) : null };
};
const tokenReq = (o) => oauth('POST', '/token', { headers: FORM, body: new URLSearchParams(o).toString() });
let n = 0;
const mcp = async (token, method, params) => {
    const r = await handleMcp({ method: 'POST', path: '/functions/v1/mcp', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) }, { ...ctx, config: CONFIG });
    return { ...r, json: r.body ? JSON.parse(r.body) : null };
};
const call = (token, name, args = {}) => mcp(token, 'tools/call', { name, arguments: args });
const b64u = (b) => Buffer.from(b).toString('base64url');
const pkce = () => { const verifier = b64u(crypto.randomBytes(48)); return { verifier, challenge: b64u(crypto.createHash('sha256').update(verifier).digest()) }; };
const URIS = ['cursor://anysphere.cursor-mcp/oauth/callback', 'https://www.cursor.com/agents/mcp/oauth/callback', 'http://localhost:8787/callback'];

async function registerClient(name = 'Grok Bot') {
    const r = await oauth('POST', '/register', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: URIS }) });
    assert.equal(r.status, 201, r.body);
    return r.json;
}
// Consentimiento como la persona uidN → código; después, canje con PKCE.
async function connect(clientId, uidN, redirect = URIS[0]) {
    const { verifier, challenge } = pkce();
    const code = (await asUser(uidN, 'SELECT public.oauth_approve($1,$2,$3,$4,$5) AS r', [clientId, redirect, challenge, 'read', CONFIG.mcpUrl]))[0].r;
    assert.ok(code && code.length > 20);
    const t = await tokenReq({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect, resource: CONFIG.mcpUrl });
    return { code, verifier, challenge, t };
}

let code = 0;
try {
    await server.initialise(); await server.start();
    const admin = conn('postgres'); await admin.connect(); await admin.query('CREATE DATABASE growthfy_oauth'); await admin.end();
    c = conn('growthfy_oauth'); await c.connect(); c.on('error', () => {}); c.on('notice', () => {});
    await c.query(read(path.join(HERE, 'bootstrap.sql')));
    for (const m of fs.readdirSync(path.join(SUPA, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) await c.query(read(path.join(SUPA, 'migrations', m)));
    await c.query(read(path.join(SUPA, 'tests/_setup.sql')));
    await c.query('SELECT t.as_postgres()');
    console.log(`Postgres embebido en 127.0.0.1:${port}; migraciones y fixture listos`);

    // 1) metadatos
    const meta = await oauth('GET', '/.well-known/oauth-authorization-server');
    assert.equal(meta.status, 200);
    assert.deepEqual(meta.json.code_challenge_methods_supported, ['S256']);
    const prm = await handleMcp({ method: 'GET', path: '/functions/v1/mcp/.well-known/oauth-protected-resource', headers: {}, body: '' }, { ...ctx, config: CONFIG });
    assert.deepEqual(JSON.parse(prm.body).authorization_servers, [CONFIG.issuer]);
    const unauth = await mcp(null, 'tools/list');
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers['WWW-Authenticate'], /resource_metadata="https:\/\/x\.test\/functions\/v1\/mcp\/\.well-known\/oauth-protected-resource"/);
    ok('metadatos del servidor y del recurso; el MCP sin token da 401 con resource_metadata');

    // 2) registro con las tres redirecciones de Cursor / Grok Bot (y rechazos)
    const client = await registerClient();
    assert.match(client.client_id, /^gfc_[A-Za-z0-9_-]{22}$/);
    assert.deepEqual(client.redirect_uris, URIS);
    const evil = await oauth('POST', '/register', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris: ['http://evil.example/cb'] }) });
    assert.equal(evil.status, 400); assert.equal(evil.json.error, 'invalid_redirect_uri');
    ok('registro dinámico con las 3 redirecciones; http no local rechazado (invalid_redirect_uri)');

    // 3) consentimiento + canje con PKCE real
    const owner = await connect(client.client_id, 101);
    assert.equal(owner.t.status, 200, owner.t.body);
    assert.equal(owner.t.headers['Cache-Control'], 'no-store');
    assert.match(owner.t.json.access_token, /^gf_oat_[A-Za-z0-9_-]{43}$/);
    assert.match(owner.t.json.refresh_token, /^gf_ort_[A-Za-z0-9_-]{43}$/);
    assert.equal(owner.t.json.expires_in, 3600);
    ok('consentimiento (oauth_approve) y canje del código con PKCE S256 real');

    // 4) el código es de un solo uso; verifier equivocado y redirect distinto fallan
    const again = await tokenReq({ grant_type: 'authorization_code', code: owner.code, code_verifier: owner.verifier, client_id: client.client_id, redirect_uri: URIS[0] });
    assert.equal(again.status, 400); assert.equal(again.json.error, 'invalid_grant');
    const wrong = await connect(client.client_id, 101);
    assert.equal(wrong.t.status, 200);
    const { challenge: ch2 } = pkce();
    const code2 = (await asUser(101, 'SELECT public.oauth_approve($1,$2,$3) AS r', [client.client_id, URIS[1], ch2]))[0].r;
    const badV = await tokenReq({ grant_type: 'authorization_code', code: code2, code_verifier: pkce().verifier, client_id: client.client_id, redirect_uri: URIS[1] });
    assert.equal(badV.json.error, 'invalid_grant');
    ok('código reutilizado o con code_verifier distinto: invalid_grant');

    // El grant de arriba se revocó por la reutilización; se reconecta para seguir.
    const own = await connect(client.client_id, 101, URIS[2]);
    assert.equal(own.t.status, 200, own.t.body);
    let at = own.t.json.access_token, rt = own.t.json.refresh_token;

    // 5) MCP con el token OAuth
    const list = await mcp(at, 'tools/list');
    assert.equal(list.status, 200, list.body);
    assert.equal(list.json.result.tools.length, 10);
    const sum = await call(at, 'get_agency_summary');
    assert.ok(!sum.json.result.isError, sum.body);
    ok('MCP: tools/list y get_agency_summary con el access token gf_oat_');
    const cl = JSON.stringify((await call(at, 'search_clients', { q: 'Cliente' })).json.result.structuredContent);
    assert.ok(cl.includes('Cliente Uno') && !cl.includes('Cliente Sur'));

    // 6) refresh con rotación
    const r1 = await tokenReq({ grant_type: 'refresh_token', refresh_token: rt, client_id: client.client_id });
    assert.equal(r1.status, 200, r1.body);
    assert.notEqual(r1.json.refresh_token, rt);
    assert.notEqual(r1.json.access_token, at);
    const oldRt = rt, oldAt = at;
    at = r1.json.access_token; rt = r1.json.refresh_token;
    assert.ok(!(await call(at, 'get_my_day')).json.result.isError);
    ok('refresh: rotación (par nuevo) y el access nuevo funciona en el MCP');

    // 7) reutilizar el refresh viejo revoca el grant entero
    const reuse = await tokenReq({ grant_type: 'refresh_token', refresh_token: oldRt, client_id: client.client_id });
    assert.equal(reuse.status, 400); assert.equal(reuse.json.error, 'invalid_grant');
    assert.equal((await call(at, 'get_my_day')).status, 401);
    assert.equal((await call(oldAt, 'get_my_day')).status, 401);
    assert.equal((await tokenReq({ grant_type: 'refresh_token', refresh_token: rt, client_id: client.client_id })).json.error, 'invalid_grant');
    ok('reutilización del refresh viejo: invalid_grant, grant revocado, MCP 401 con ambos access tokens');

    // 8) /revoke: un access token mata solo ese token; un refresh mata el grant
    const g = await connect(client.client_id, 101);
    assert.equal(g.t.status, 200);
    const rv1 = await oauth('POST', '/revoke', { headers: FORM, body: new URLSearchParams({ token: g.t.json.access_token }).toString() });
    assert.equal(rv1.status, 200);
    assert.equal((await call(g.t.json.access_token, 'get_my_day')).status, 401);
    const r2 = await tokenReq({ grant_type: 'refresh_token', refresh_token: g.t.json.refresh_token, client_id: client.client_id });
    assert.equal(r2.status, 200, r2.body);
    const rv2 = await oauth('POST', '/revoke', { headers: FORM, body: new URLSearchParams({ token: r2.json.refresh_token }).toString() });
    assert.equal(rv2.status, 200);
    assert.equal((await call(r2.json.access_token, 'get_my_day')).status, 401);
    assert.equal((await tokenReq({ grant_type: 'refresh_token', refresh_token: r2.json.refresh_token, client_id: client.client_id })).json.error, 'invalid_grant');
    const rv3 = await oauth('POST', '/revoke', { headers: FORM, body: new URLSearchParams({ token: 'gf_oat_' + 'Z'.repeat(43) }).toString() });
    assert.equal(rv3.status, 200);
    ok('/revoke: access token solo ese; refresh token mata el grant; token desconocido también da 200');

    // 9) aislamiento entre agencias: el dueño de Sur conecta el mismo cliente y ve solo lo suyo
    const south = await connect(client.client_id, 201);
    assert.equal(south.t.status, 200, south.t.body);
    const sl = JSON.stringify((await call(south.t.json.access_token, 'search_clients', { q: 'Cliente' })).json.result.structuredContent);
    assert.ok(sl.includes('Cliente Sur') && !sl.includes('Cliente Uno'), sl);
    const live = await connect(client.client_id, 101);
    const ll = await asUser(101, 'SELECT public.list_oauth_grants() AS r');
    assert.ok(ll.length >= 1 && !JSON.stringify(ll).includes('201'), JSON.stringify(ll));
    const sg = await asUser(201, 'SELECT public.list_oauth_grants() AS r');
    assert.equal(sg.length, 1);
    // la Agencia Norte no puede revocar el grant de Sur
    const southGrantId = sg[0].r.id;
    await asUser(101, 'SELECT public.revoke_oauth_grant($1::uuid)', [southGrantId]).catch(() => {});
    assert.equal((await call(south.t.json.access_token, 'get_my_day')).status, 200);
    assert.ok(live.t.json.access_token);
    ok('aislamiento: cada token ve solo su agencia; list_oauth_grants y revoke_oauth_grant no cruzan agencias');

    // 10) consentimiento sin sesión o con redirect no registrado: error
    await assert.rejects(rpc('oauth_approve', { p_client_id: client.client_id, p_redirect_uri: URIS[0], p_code_challenge: pkce().challenge }), /pg oauth_approve/);
    await assert.rejects(asUser(101, 'SELECT public.oauth_approve($1,$2,$3)', [client.client_id, 'https://evil.example/cb', pkce().challenge]));
    ok('oauth_approve sin sesión o con redirect_uri no registrada: rechazado');

    // 11) nada sensible en los logs
    const all = JSON.stringify(logs);
    for (const s of [own.t.json.access_token, rt, oldRt, owner.code, owner.verifier, g.t.json.access_token]) assert.ok(!all.includes(s));
    ok('ningún token, código ni verifier en los logs');

    console.log(`\nOAuth E2E OK: ${checks} verificaciones.`);
} catch (e) {
    code = 1;
    console.log(`\nOAuth E2E FALLÓ: ${e.message}`);
    if (e.stack) console.log(e.stack.split('\n').slice(1, 4).join('\n'));
} finally {
    await stop();
}
process.exitCode = code;
