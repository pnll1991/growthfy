#!/usr/bin/env node
// Prueba de humo OAuth contra CUALQUIER servidor MCP + servidor de autorización (no solo el de Growthfy).
//   node scripts/oauth-smoke.mjs <oauth-url> <mcp-url> [code] [redirect_uri]
// Sin `code`: descubrimiento (RFC 9728 + RFC 8414) → registro dinámico (RFC 7591) → imprime la URL de autorización (PKCE S256)
//   para abrirla en el navegador. Guarda client_id/verifier en un archivo temporal para el segundo paso.
// Con `code`: canjea el código en el token endpoint y llama a tools/list del MCP con el access token.
// Sin dependencias (Node 18+). No imprime tokens completos.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const [oauthUrlArg, mcpUrlArg, codeArg, redirectArg] = process.argv.slice(2);
if (!oauthUrlArg || !mcpUrlArg) {
    console.error('Uso: node scripts/oauth-smoke.mjs <oauth-url> <mcp-url> [code] [redirect_uri]');
    process.exit(2);
}
const strip = (u) => u.replace(/\/+$/, '');
const OAUTH = strip(oauthUrlArg), MCP = strip(mcpUrlArg);
const REDIRECT = redirectArg || 'http://localhost:8787/callback';
const STATE_FILE = path.join(os.tmpdir(), `oauth-smoke-${crypto.createHash('sha256').update(OAUTH + '|' + MCP).digest('hex').slice(0, 12)}.json`);
const mask = (t) => (typeof t === 'string' ? `${t.slice(0, 10)}…(${t.length} car.)` : String(t));
const b64u = (buf) => Buffer.from(buf).toString('base64url');
let failures = 0;
const ok = (m) => console.log('  ok  ' + m);
const bad = (m) => { failures++; console.log('  FALLA  ' + m); };
const check = (cond, m) => (cond ? ok(m) : bad(m));
const T = (ms = 15000) => AbortSignal.timeout(ms);

async function getJson(url, init = {}) {
    const res = await fetch(url, { ...init, signal: T() });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* no es JSON */ }
    return { res, json, text };
}

async function discover() {
    console.log('1. Descubrimiento');
    // Recurso protegido: un POST sin token debe dar 401 con WWW-Authenticate; los metadatos suelen estar en resource_metadata.
    let prmUrl = `${MCP}/.well-known/oauth-protected-resource`;
    const probe = await fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), signal: T() });
    const www = probe.headers.get('www-authenticate') ?? '';
    check(probe.status === 401, `MCP sin token responde 401 (fue ${probe.status})`);
    const m = /resource_metadata="([^"]+)"/.exec(www);
    check(!!m, 'WWW-Authenticate trae resource_metadata');
    if (m) prmUrl = m[1];
    const prm = await getJson(prmUrl);
    check(prm.res.status === 200 && prm.json?.resource, `metadatos del recurso (${prmUrl})`);
    const issuer = prm.json?.authorization_servers?.[0] ?? OAUTH;
    check(prm.json?.authorization_servers?.length > 0, `authorization_servers: ${issuer}`);
    let meta = await getJson(`${strip(issuer)}/.well-known/oauth-authorization-server`);
    if (meta.res.status !== 200) meta = await getJson(`${strip(issuer)}/.well-known/openid-configuration`);
    check(meta.res.status === 200 && meta.json?.token_endpoint, 'metadatos del servidor de autorización');
    if (!meta.json) throw new Error('sin metadatos del servidor de autorización');
    const md = meta.json;
    check(md.code_challenge_methods_supported?.includes('S256'), 'soporta PKCE S256');
    check(!!md.registration_endpoint, 'tiene registration_endpoint');
    check(!!md.authorization_endpoint && !!md.token_endpoint, 'tiene authorization_endpoint y token_endpoint');
    return md;
}

async function register(md) {
    console.log('2. Registro dinámico');
    const r = await getJson(md.registration_endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'oauth-smoke', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
    });
    check(r.res.status === 201 || r.res.status === 200, `registro (${r.res.status})`);
    if (!r.json?.client_id) throw new Error(`registro sin client_id: ${r.text.slice(0, 200)}`);
    ok(`client_id ${r.json.client_id}`);
    return r.json;
}

async function step1() {
    const md = await discover();
    const client = await register(md);
    const verifier = b64u(crypto.randomBytes(48));
    const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
    const state = b64u(crypto.randomBytes(12));
    const u = new URL(md.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'read', resource: MCP })) u.searchParams.set(k, v);
    fs.writeFileSync(STATE_FILE, JSON.stringify({ client_id: client.client_id, verifier, token_endpoint: md.token_endpoint, redirect: REDIRECT }), { mode: 0o600 });
    console.log('\n3. Abrí esta URL en el navegador, iniciá sesión y autorizá:\n\n' + u.toString() + '\n');
    console.log(`Después copiá el parámetro «code» de la URL a la que te redirige (${REDIRECT}?code=…) y corré:`);
    console.log(`  node scripts/oauth-smoke.mjs ${OAUTH} ${MCP} <code> ${REDIRECT}`);
}

async function step2(code) {
    if (!fs.existsSync(STATE_FILE)) throw new Error('No hay estado del primer paso: corré el script sin «code» primero.');
    const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    console.log('4. Canje del código');
    const t = await getJson(st.token_endpoint, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: st.verifier, client_id: st.client_id, redirect_uri: st.redirect, resource: MCP }).toString(),
    });
    check(t.res.status === 200 && t.json?.access_token, `token (${t.res.status}${t.json?.error ? ' ' + t.json.error : ''})`);
    check(/no-store/.test(t.res.headers.get('cache-control') ?? ''), 'Cache-Control: no-store');
    if (!t.json?.access_token) throw new Error('no se obtuvo access_token');
    ok(`access_token ${mask(t.json.access_token)} · expires_in ${t.json.expires_in} · refresh ${mask(t.json.refresh_token)}`);
    console.log('5. MCP con el access token');
    const call = async (id, method, params) => {
        const res = await fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${t.json.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: T() });
        const text = await res.text();
        const data = (text.match(/^data: (.*)$/m)?.[1]) ?? text; // JSON directo o SSE
        return { status: res.status, json: JSON.parse(data) };
    };
    const init = await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'oauth-smoke', version: '0' } });
    check(init.status === 200 && init.json.result, 'initialize');
    const list = await call(2, 'tools/list', {});
    check(list.status === 200 && Array.isArray(list.json.result?.tools), `tools/list (${list.json.result?.tools?.length ?? 0} herramientas)`);
    if (t.json.refresh_token) {
        console.log('6. Refresh');
        const r = await getJson(st.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.json.refresh_token, client_id: st.client_id }).toString() });
        check(r.res.status === 200 && r.json?.access_token, `refresh (${r.res.status})`);
    }
    fs.rmSync(STATE_FILE, { force: true });
}

try {
    if (codeArg) await step2(codeArg); else await step1();
} catch (e) {
    bad(String(e?.message ?? e));
}
console.log(failures ? `\n${failures} falla(s)` : '\nTodo en orden.');
process.exit(failures ? 1 : 0);
