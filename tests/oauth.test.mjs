// Servidor de autorización OAuth (supabase/functions/oauth/handler.js): conformidad con una base simulada.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleOauth, MAX_BODY_BYTES } from '../supabase/functions/oauth/handler.js';

const CONFIG = { issuer: 'https://x.test/functions/v1/oauth', mcpUrl: 'https://x.test/functions/v1/mcp', appUrl: 'https://app.test' };
const CODE = 'SECRETCODE_' + 'c'.repeat(30);
const VERIFIER = 'SECRETVERIFIER_' + 'v'.repeat(30);
const RT = 'gf_ort_' + 'r'.repeat(43);
const AT = 'gf_oat_' + 'a'.repeat(43);
const NEW_RT = 'gf_ort_' + 'n'.repeat(43);
const CURSOR_URIS = ['cursor://anysphere.cursor-mcp/oauth/callback', 'https://www.cursor.com/agents/mcp/oauth/callback', 'http://localhost:8787/callback'];

const pgErr = (message, code = 'P0001') => Object.assign(new Error('PostgREST 400'), { pg: { code, message } });

function fake(over = {}) {
    const calls = [], logs = [];
    const rpc = async (name, args) => {
        calls.push({ name, args });
        if (over[name]) return over[name](args);
        if (name === 'oauth_register_client') return { client_id: 'gfc_' + 'k'.repeat(22), client_name: args.p_name, redirect_uris: args.p_redirect_uris };
        if (name === 'oauth_exchange_code') return { access_token: AT, refresh_token: RT, expires_in: 3600 };
        if (name === 'oauth_refresh') return { access_token: AT, refresh_token: NEW_RT, expires_in: 3600 };
        if (name === 'oauth_revoke') return null;
        throw new Error('rpc desconocida');
    };
    return { calls, logs, ctx: { rpc, config: CONFIG, now: () => 1_700_000_000_000, log: (e, d) => logs.push([e, d]) } };
}
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const JSONH = { 'content-type': 'application/json' };
const form = (o) => new URLSearchParams(o).toString();
const call = (f, req) => handleOauth({ headers: {}, query: '', body: '', ...req }, f.ctx);
const j = (r) => JSON.parse(r.body);
const codeBody = (o = {}) => ({ grant_type: 'authorization_code', code: CODE, code_verifier: VERIFIER, client_id: 'gfc_x', redirect_uri: CURSOR_URIS[0], ...o });

test('metadatos RFC 8414 en /.well-known/oauth-authorization-server y openid-configuration, con o sin prefijo', async () => {
    const f = fake();
    for (const path of ['/.well-known/oauth-authorization-server', '/functions/v1/oauth/.well-known/oauth-authorization-server', '/oauth/.well-known/openid-configuration', '/functions/v1/oauth/.well-known/openid-configuration/']) {
        const r = await call(f, { method: 'GET', path });
        assert.equal(r.status, 200);
        assert.equal(r.headers['Access-Control-Allow-Origin'], '*');
        assert.deepEqual(j(r), {
            issuer: CONFIG.issuer,
            authorization_endpoint: 'https://app.test/oauth-consent.html',
            token_endpoint: `${CONFIG.issuer}/token`,
            registration_endpoint: `${CONFIG.issuer}/register`,
            revocation_endpoint: `${CONFIG.issuer}/revoke`,
            jwks_uri: `${CONFIG.issuer}/jwks`,
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
            revocation_endpoint_auth_methods_supported: ['none'],
            scopes_supported: ['read'],
        });
    }
    assert.equal(f.calls.length, 0);
});

test('register: válido con las tres URIs de Grok Bot/Cursor responde 201 RFC 7591', async () => {
    const f = fake();
    const r = await call(f, { method: 'POST', path: '/register', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ client_name: 'Grok Bot', redirect_uris: CURSOR_URIS, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
    assert.equal(r.status, 201);
    const b = j(r);
    assert.match(b.client_id, /^gfc_/);
    assert.equal(b.client_id_issued_at, 1_700_000_000);
    assert.deepEqual(b.redirect_uris, CURSOR_URIS);
    assert.equal(b.token_endpoint_auth_method, 'none');
    assert.deepEqual(b.grant_types, ['authorization_code', 'refresh_token']);
    assert.deepEqual(f.calls[0], { name: 'oauth_register_client', args: { p_name: 'Grok Bot', p_redirect_uris: CURSOR_URIS } });
});

test('register: URIs inválidas, demasiadas, metadatos inválidos; no llega a la base', async () => {
    const f = fake();
    const reg = (o, headers = JSONH) => call(f, { method: 'POST', path: '/register', headers, body: typeof o === 'string' ? o : JSON.stringify(o) });
    for (const u of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'https://a.test/cb#frag', 'https://*.a.test/cb', '/relativa', 'https://a.test/ x', 42, '']) {
        const r = await reg({ client_name: 'x', redirect_uris: [u] });
        assert.equal(r.status, 400, String(u));
        assert.equal(j(r).error, 'invalid_redirect_uri');
    }
    assert.equal(j(await reg({ client_name: 'x', redirect_uris: [] })).error, 'invalid_redirect_uri');
    assert.equal(j(await reg({ client_name: 'x' })).error, 'invalid_redirect_uri');
    assert.equal(j(await reg({ client_name: 'x', redirect_uris: Array(6).fill('https://a.test/cb') })).error, 'invalid_redirect_uri');
    assert.equal(j(await reg({ client_name: 'x'.repeat(81), redirect_uris: ['https://a.test/cb'] })).error, 'invalid_client_metadata');
    assert.equal(j(await reg({ client_name: 5, redirect_uris: ['https://a.test/cb'] })).error, 'invalid_client_metadata');
    assert.equal(j(await reg({ client_name: 'x', redirect_uris: ['https://a.test/cb'], grant_types: ['implicit'] })).error, 'invalid_client_metadata');
    assert.equal(j(await reg('{no json')).error, 'invalid_client_metadata');
    assert.equal(j(await reg('[]')).error, 'invalid_client_metadata');
    assert.equal((await reg('x', FORM)).status, 415);
    assert.equal(f.calls.length, 0);
});

test('register: errores de la base se mapean a RFC 7591 sin filtrar su texto; límite → 429', async () => {
    const mk = (e) => fake({ oauth_register_client: () => { throw e; } });
    const body = JSON.stringify({ client_name: 'x', redirect_uris: ['https://a.test/cb'] });
    const run = (f) => call(f, { method: 'POST', path: '/register', headers: JSONH, body });
    let r = await run(mk(pgErr('invalid_request: redirect_uri no permitida http://evil')));
    assert.equal(j(r).error, 'invalid_redirect_uri');
    assert.ok(!r.body.includes('evil'));
    r = await run(mk(pgErr('invalid_request: client_name necesita entre 1 y 80 caracteres')));
    assert.equal(j(r).error, 'invalid_client_metadata');
    r = await run(mk(pgErr('rate_limit exceeded')));
    assert.equal(r.status, 429);
    r = await run(mk(new Error('conexión caída con secreto-db')));
    assert.equal(r.status, 500);
    assert.ok(!r.body.includes('secreto-db'));
    assert.equal(j(r).error, 'server_error');
});

test('register: la base devuelve rate_limited como valor → 429; invalid_redirect_uri como valor → 400', async () => {
    const body = JSON.stringify({ client_name: 'x', redirect_uris: ['https://a.test/cb'] });
    let r = await call(fake({ oauth_register_client: () => ({ error: 'rate_limited', error_description: 'x' }) }), { method: 'POST', path: '/register', headers: JSONH, body });
    assert.equal(r.status, 429);
    r = await call(fake({ oauth_register_client: () => ({ error: 'invalid_request', error_description: 'redirect_uri no permitida' }) }), { method: 'POST', path: '/register', headers: JSONH, body });
    assert.equal(r.status, 400);
    assert.equal(j(r).error, 'invalid_redirect_uri');
});

test('token authorization_code: éxito con form y con JSON, cabeceras no-store', async () => {
    for (const [headers, body] of [[FORM, form(codeBody())], [{ 'content-type': 'application/json; charset=UTF-8' }, JSON.stringify(codeBody())]]) {
        const f = fake();
        const r = await call(f, { method: 'POST', path: '/functions/v1/oauth/token', headers, body });
        assert.equal(r.status, 200);
        assert.equal(r.headers['Cache-Control'], 'no-store');
        assert.equal(r.headers.Pragma, 'no-cache');
        assert.deepEqual(j(r), { access_token: AT, token_type: 'Bearer', expires_in: 3600, refresh_token: RT, scope: 'read' });
        assert.deepEqual(f.calls[0], { name: 'oauth_exchange_code', args: { p_client_id: 'gfc_x', p_code: CODE, p_code_verifier: VERIFIER, p_redirect_uri: CURSOR_URIS[0] } });
    }
});

test('token refresh_token: éxito, client_secret se ignora, resource igual al MCP se acepta', async () => {
    const f = fake();
    const r = await call(f, { method: 'POST', path: '/token', headers: FORM, body: form({ grant_type: 'refresh_token', refresh_token: RT, client_id: 'gfc_x', client_secret: 'lo-que-sea', resource: CONFIG.mcpUrl + '/' }) });
    assert.equal(r.status, 200);
    assert.equal(j(r).refresh_token, NEW_RT);
    assert.deepEqual(f.calls[0], { name: 'oauth_refresh', args: { p_client_id: 'gfc_x', p_refresh_token: RT } });
    assert.ok(!r.body.includes('lo-que-sea'));
});

test('token: client_id puede venir en Authorization Basic', async () => {
    const f = fake();
    const b = codeBody(); delete b.client_id;
    const r = await call(f, { method: 'POST', path: '/token', headers: { ...FORM, authorization: 'Basic ' + btoa('gfc_basic:secreto') }, body: form(b) });
    assert.equal(r.status, 200);
    assert.equal(f.calls[0].args.p_client_id, 'gfc_basic');
});

test('token: errores de petición (invalid_request, unsupported_grant_type, resource, scope, repetidos) sin tocar la base', async () => {
    const f = fake();
    const tok = (o, headers = FORM) => call(f, { method: 'POST', path: '/token', headers, body: typeof o === 'string' ? o : form(o) });
    const cases = [
        [{}, 'invalid_request'],
        [{ grant_type: 'password', client_id: 'c' }, 'unsupported_grant_type'],
        [{ grant_type: 'client_credentials', client_id: 'c' }, 'unsupported_grant_type'],
        [codeBody({ client_id: '' }), 'invalid_request'],
        [codeBody({ code: '' }), 'invalid_request'],
        [codeBody({ code_verifier: '' }), 'invalid_request'],
        [codeBody({ redirect_uri: '' }), 'invalid_request'],
        [{ grant_type: 'refresh_token', client_id: 'c' }, 'invalid_request'],
        [codeBody({ resource: 'https://otro.test/mcp' }), 'invalid_target'],
        [codeBody({ scope: 'read write' }), 'invalid_scope'],
        [codeBody({ code: 'x'.repeat(3000) }), 'invalid_request'],
        ['grant_type=refresh_token&grant_type=refresh_token&client_id=c&refresh_token=x', 'invalid_request'],
    ];
    for (const [o, err] of cases) {
        const r = await tok(o);
        assert.equal(r.status, 400, JSON.stringify(o).slice(0, 80));
        assert.equal(j(r).error, err);
        assert.equal(r.headers['Cache-Control'], 'no-store');
        assert.equal(typeof j(r).error_description, 'string');
    }
    assert.equal(j(await tok('{no', JSONH)).error, 'invalid_request');
    assert.equal(j(await tok('[1]', JSONH)).error, 'invalid_request');
    assert.equal((await tok('x', { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await tok('x', {})).status, 415);
    assert.equal(f.calls.length, 0);
});

test('token: errores de la base invalid_grant / invalid_client / invalid_request → 400 RFC 6749 sin texto de la base', async () => {
    for (const code of ['invalid_grant', 'invalid_client', 'invalid_request']) {
        for (const style of ['throw', 'return']) {
            const f = fake({
                oauth_exchange_code: () => { if (style === 'throw') throw pgErr(`${code}: detalle interno ${CODE}`); return { error: code }; },
            });
            const r = await call(f, { method: 'POST', path: '/token', headers: FORM, body: form(codeBody()) });
            assert.equal(r.status, 400);
            assert.equal(j(r).error, code);
            assert.equal(r.headers['Cache-Control'], 'no-store');
            assert.ok(!r.body.includes('interno'));
            assert.ok(!r.body.includes(CODE));
        }
    }
    const f = fake({ oauth_refresh: () => { throw pgErr('invalid_grant', '22023'); } });
    const r = await call(f, { method: 'POST', path: '/token', headers: FORM, body: form({ grant_type: 'refresh_token', client_id: 'c', refresh_token: RT }) });
    assert.equal(j(r).error, 'invalid_grant');
    const g = fake({ oauth_refresh: () => { throw new Error('boom'); } });
    const r2 = await call(g, { method: 'POST', path: '/token', headers: FORM, body: form({ grant_type: 'refresh_token', client_id: 'c', refresh_token: RT }) });
    assert.equal(r2.status, 500);
    assert.equal(j(r2).error, 'server_error');
    assert.equal(r2.headers['Cache-Control'], 'no-store');
});

test('jamás se registran códigos, verifiers ni tokens', async () => {
    const f = fake();
    await call(f, { method: 'POST', path: '/token', headers: FORM, body: form(codeBody()) });
    await call(f, { method: 'POST', path: '/token', headers: FORM, body: form({ grant_type: 'refresh_token', client_id: 'gfc_x', refresh_token: RT }) });
    await call(f, { method: 'POST', path: '/revoke', headers: FORM, body: form({ token: RT }) });
    const bad = fake({ oauth_exchange_code: () => { throw pgErr(`invalid_grant ${CODE} ${VERIFIER}`); }, oauth_revoke: () => { throw new Error(`boom ${RT}`); } });
    await call(bad, { method: 'POST', path: '/token', headers: FORM, body: form(codeBody()) });
    await call(bad, { method: 'POST', path: '/revoke', headers: FORM, body: form({ token: RT }) });
    const all = JSON.stringify([...f.logs, ...bad.logs]);
    assert.ok(all.length > 10);
    for (const s of [CODE, VERIFIER, RT, AT, NEW_RT, 'SECRET']) assert.ok(!all.includes(s), s);
    assert.ok(all.includes('gfc_x'));
});

test('revoke: 200 siempre (token válido, desconocido, vacío, error de la base)', async () => {
    const f = fake();
    for (const body of [form({ token: RT }), form({ token: 'desconocido' }), form({}), form({ token: 'x'.repeat(500) })]) {
        const r = await call(f, { method: 'POST', path: '/revoke', headers: FORM, body });
        assert.equal(r.status, 200);
        assert.equal(r.headers['Cache-Control'], 'no-store');
    }
    assert.deepEqual(f.calls.map((c) => c.args.p_token), [RT, 'desconocido']);
    const r = await call(f, { method: 'POST', path: '/revoke', headers: JSONH, body: JSON.stringify({ token: AT }) });
    assert.equal(r.status, 200);
    const g = fake({ oauth_revoke: () => { throw new Error('caída'); } });
    assert.equal((await call(g, { method: 'POST', path: '/revoke', headers: FORM, body: form({ token: RT }) })).status, 200);
});

test('authorize (respaldo): 302 a la pantalla de consentimiento con la consulta intacta', async () => {
    const f = fake();
    const q = 'response_type=code&client_id=gfc_x&redirect_uri=cursor%3A%2F%2Fanysphere.cursor-mcp%2Foauth%2Fcallback&code_challenge=abc-_&code_challenge_method=S256&state=a%20b%2Bc&scope=read&resource=https%3A%2F%2Fx.test%2Ffunctions%2Fv1%2Fmcp';
    const r = await call(f, { method: 'GET', path: '/functions/v1/oauth/authorize', query: q });
    assert.equal(r.status, 302);
    assert.equal(r.headers.Location, `https://app.test/oauth-consent.html?${q}`);
    const r2 = await call(f, { method: 'GET', path: '/authorize', query: '' });
    assert.equal(r2.headers.Location, 'https://app.test/oauth-consent.html');
    const r3 = await call(f, { method: 'GET', path: '/authorize', query: 'a=' + 'x'.repeat(5000) });
    assert.equal(r3.status, 400);
    assert.equal(f.calls.length, 0);
});

test('CORS: preflight 204 en las rutas; respuestas con Allow-Origin *', async () => {
    const f = fake();
    for (const path of ['/token', '/register', '/revoke', '/.well-known/oauth-authorization-server']) {
        const r = await call(f, { method: 'OPTIONS', path });
        assert.equal(r.status, 204);
        assert.equal(r.headers['Access-Control-Allow-Origin'], '*');
        assert.match(r.headers['Access-Control-Allow-Headers'], /authorization/);
        assert.match(r.headers['Access-Control-Allow-Headers'], /content-type/);
        assert.match(r.headers['Access-Control-Allow-Headers'], /mcp-protocol-version/);
        assert.match(r.headers['Access-Control-Allow-Methods'], /GET, POST, OPTIONS/);
    }
    const t = await call(f, { method: 'POST', path: '/token', headers: FORM, body: form({}) });
    assert.equal(t.headers['Access-Control-Allow-Origin'], '*');
});

test('límites de tamaño: cuerpo > 16 KB → 413; campos largos rechazados', async () => {
    const f = fake();
    const big = 'a'.repeat(MAX_BODY_BYTES + 1);
    assert.equal((await call(f, { method: 'POST', path: '/token', headers: FORM, body: 'code=' + big })).status, 413);
    assert.equal((await call(f, { method: 'POST', path: '/register', headers: JSONH, body: JSON.stringify({ client_name: big, redirect_uris: ['https://a.test/cb'] }) })).status, 413);
    assert.equal((await call(f, { method: 'POST', path: '/revoke', headers: FORM, body: 'token=' + big })).status, 413);
    const r = await call(f, { method: 'POST', path: '/register', headers: JSONH, body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://a.test/' + 'p'.repeat(2100)] }) });
    assert.equal(j(r).error, 'invalid_redirect_uri');
    assert.equal(f.calls.length, 0);
});

test('404 para rutas desconocidas y 405 con Allow para métodos equivocados', async () => {
    const f = fake();
    for (const path of ['/', '/nada', '/token/extra', '/functions/v1/oauth/admin']) assert.equal((await call(f, { method: 'GET', path })).status, 404, path);
    let r = await call(f, { method: 'GET', path: '/token' });
    assert.equal(r.status, 405);
    assert.match(r.headers.Allow, /POST/);
    assert.equal((await call(f, { method: 'GET', path: '/register' })).status, 405);
    assert.equal((await call(f, { method: 'DELETE', path: '/revoke' })).status, 405);
    r = await call(f, { method: 'POST', path: '/authorize' });
    assert.equal(r.status, 405);
    assert.match(r.headers.Allow, /GET/);
    assert.equal((await call(f, { method: 'POST', path: '/.well-known/oauth-authorization-server' })).status, 405);
    assert.equal(f.calls.length, 0);
});

test('limitador por IP: 429 al pasar el tope en una ventana, se libera después', async () => {
    const f = fake();
    let t = 5_000_000_000_000;
    const ctx = { ...f.ctx, now: () => t };
    const reg = () => handleOauth({ method: 'POST', path: '/register', headers: JSONH, body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://a.test/cb'] }), ip: '203.0.113.9' }, ctx);
    let last;
    for (let i = 0; i < 21; i++) last = await reg();
    assert.equal(last.status, 429);
    assert.equal(last.headers['Retry-After'], '60');
    t += 61_000;
    assert.equal((await reg()).status, 201);
});

test('/jwks devuelve un conjunto de claves vacío', async () => {
    const r = await call(fake(), { method: 'GET', path: '/functions/v1/oauth/jwks' });
    assert.equal(r.status, 200);
    assert.deepEqual(j(r), { keys: [] });
});
