// Servidor de autorización OAuth 2.1 de Growthfy (shim): lógica pura de los endpoints.
// Módulo ES PURO: sin imports de Deno ni npm, para probarlo con Node. Todo I/O entra inyectado:
//   handleOauth({ method, path, headers, query, body, ip }, { rpc, config, now, log })
//   rpc(name, args) -> Promise<json>   llama a la función de la base; si la base rechaza, debe LANZAR un Error
//                                      con `.pg = { code, message, details, hint }` (así lo hace index.ts)
//   config = { issuer, mcpUrl, appUrl }
//   query: cadena cruda sin «?» (se reenvía tal cual en /authorize)
//   log(evento, datos)  jamás recibe tokens, códigos ni verifiers (a lo sumo client_id)
// Contrato: docs/DATA-MODEL.md, sección «OAuth para clientes MCP interactivos».

export const MAX_BODY_BYTES = 16 * 1024;
export const MAX_FIELD_LENGTH = 2048;
export const MAX_QUERY_LENGTH = 4096;
export const MAX_REDIRECT_URIS = 5;
export const MAX_CLIENT_NAME = 80;
export const ACCESS_TOKEN_TTL_S = 3600;
const RATE = { register: { max: 20, windowMs: 60_000 }, token: { max: 120, windowMs: 60_000 }, revoke: { max: 120, windowMs: 60_000 } };

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
};
const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
const JSON_CT = { 'Content-Type': 'application/json' };

const out = (status, body, headers = {}) => ({
    status,
    headers: { ...CORS, ...JSON_CT, ...headers },
    body: body === undefined ? '' : JSON.stringify(body),
});
const oerr = (status, error, description, headers = {}) => out(status, { error, error_description: description }, { ...NO_STORE, ...headers });

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byteLength = (s) => new TextEncoder().encode(s).length;
const getHeader = (headers, name) => {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
    const k = Object.keys(headers).find((h) => h.toLowerCase() === name);
    return k ? headers[k] : undefined;
};
const strip = (u) => String(u ?? '').replace(/\/+$/, '');
const safeId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : undefined);

// ---- Rutas -----------------------------------------------------------------------------------------------------------
export function normalizePath(path) {
    let p = String(path ?? '/').split('?')[0];
    p = p.replace(/^\/(functions\/v1\/)?oauth(?=\/|$)/, '');
    p = p.replace(/\/+$/, '');
    return p === '' ? '/' : p;
}
const ROUTES = {
    '/.well-known/oauth-authorization-server': ['GET', 'HEAD'],
    '/.well-known/openid-configuration': ['GET', 'HEAD'],
    '/jwks': ['GET', 'HEAD'],
    '/register': ['POST'],
    '/token': ['POST'],
    '/revoke': ['POST'],
    '/authorize': ['GET'],
};

// ---- Limitador en memoria (por instancia; ayuda, no sustituye al límite global de la base) ---------------------------
const buckets = new Map();
function limited(kind, ip, t) {
    if (!ip) return false;
    const { max, windowMs } = RATE[kind];
    const key = `${kind}|${ip}`;
    const b = buckets.get(key);
    if (!b || t - b.start >= windowMs) {
        if (buckets.size > 5000) for (const [k, v] of buckets) if (t - v.start >= 60_000) buckets.delete(k);
        buckets.set(key, { start: t, n: 1 });
        return false;
    }
    b.n++;
    return b.n > max;
}

// ---- Cuerpos ---------------------------------------------------------------------------------------------------------
// Devuelve { params } o { fail: respuesta }. Solo form-urlencoded o JSON exactos (con charset opcional).
function parseBody(headers, body, { allowJson = true } = {}) {
    const ct = String(getHeader(headers, 'content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (typeof body !== 'string') body = '';
    if (byteLength(body) > MAX_BODY_BYTES) return { fail: oerr(413, 'invalid_request', 'El cuerpo supera los 16 KB.') };
    if (ct === 'application/x-www-form-urlencoded') {
        const params = {};
        for (const [k, v] of new URLSearchParams(body)) {
            if (Object.prototype.hasOwnProperty.call(params, k)) return { fail: oerr(400, 'invalid_request', `Parámetro repetido: ${k.slice(0, 40)}.`) };
            params[k] = v;
        }
        return { params, ct };
    }
    if (ct === 'application/json' && allowJson) {
        let j;
        try { j = JSON.parse(body); } catch { return { fail: oerr(400, 'invalid_request', 'JSON inválido.') }; }
        if (!isObj(j)) return { fail: oerr(400, 'invalid_request', 'Se esperaba un objeto JSON.') };
        return { params: j, ct };
    }
    return { fail: oerr(415, 'invalid_request', 'Content-Type debe ser application/x-www-form-urlencoded o application/json.') };
}

// ---- Errores de la base ----------------------------------------------------------------------------------------------
// Devuelve 'invalid_request' | 'invalid_client' | 'invalid_grant' | 'rate_limited' | null. Nunca se reenvía el texto de la base.
export function dbErrorCode(e) {
    if (isObj(e) && typeof e.error === 'string') return dbErrorCode({ pg: { message: e.error } });
    const pg = e?.pg ?? e;
    const hay = [pg?.code, pg?.message, pg?.details, pg?.hint].filter((x) => typeof x === 'string').join(' ');
    const m = /invalid_(request|client|grant)\b/.exec(hay);
    if (m) return m[0];
    if (/rate_limit|too_many|limit_exceeded/i.test(hay)) return 'rate_limited';
    return null;
}
const dbMentionsRedirect = (e) => !/client_name/i.test([e?.pg?.message, e?.pg?.details, e?.pg?.hint, isObj(e) ? e.error_description : ''].filter((x) => typeof x === 'string').join(' '));

// ---- Metadatos -------------------------------------------------------------------------------------------------------
export function authorizationServerMetadata(config) {
    const issuer = strip(config.issuer);
    return {
        issuer,
        authorization_endpoint: `${strip(config.appUrl)}/oauth-consent.html`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        revocation_endpoint: `${issuer}/revoke`,
        // Los tokens son opacos (gf_o*), no hay id_token; pero algunos clientes validan el documento como OpenID Provider
        // y exigen estos tres campos. jwks_uri apunta a un conjunto de claves vacío.
        jwks_uri: `${issuer}/jwks`,
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['read'],
    };
}

// ---- Registro dinámico (RFC 7591) ------------------------------------------------------------------------------------
const BAD_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:']);
function redirectProblem(u) {
    if (typeof u !== 'string' || !u || u.length > MAX_FIELD_LENGTH) return 'cada redirect_uri debe ser una cadena de hasta 2048 caracteres';
    if (/[\s\u0000-\u001f]/.test(u)) return 'redirect_uri con espacios o caracteres de control';
    if (u.includes('#')) return 'redirect_uri no puede llevar fragmento';
    if (u.includes('*')) return 'redirect_uri no admite comodines';
    const m = /^([a-z][a-z0-9+.-]*:)/i.exec(u);
    if (!m) return 'redirect_uri debe ser absoluta';
    if (BAD_SCHEMES.has(m[1].toLowerCase())) return 'esquema no permitido';
    return null;
}

async function register(req, ctx) {
    const { rpc, now, log } = ctx;
    if (limited('register', req.ip, now())) return oerr(429, 'temporarily_unavailable', 'Demasiados registros; probá en un minuto.', { 'Retry-After': '60' });
    const ct = String(getHeader(req.headers, 'content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') return oerr(415, 'invalid_client_metadata', 'Content-Type debe ser application/json.');
    const p = parseBody(req.headers, req.body);
    if (p.fail) return p.fail.status === 400 ? oerr(400, 'invalid_client_metadata', 'JSON inválido.') : p.fail;
    const b = p.params;
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1) return oerr(400, 'invalid_redirect_uri', 'redirect_uris debe ser una lista con al menos una URI.');
    if (uris.length > MAX_REDIRECT_URIS) return oerr(400, 'invalid_redirect_uri', `Máximo ${MAX_REDIRECT_URIS} redirect_uris.`);
    for (const u of uris) {
        const why = redirectProblem(u);
        if (why) return oerr(400, 'invalid_redirect_uri', `redirect_uri rechazada: ${why}.`);
    }
    let name = b.client_name === undefined ? 'Cliente MCP' : b.client_name;
    if (typeof name !== 'string' || !name.trim() || name.length > MAX_CLIENT_NAME) return oerr(400, 'invalid_client_metadata', `client_name debe tener entre 1 y ${MAX_CLIENT_NAME} caracteres.`);
    name = name.trim();
    if (b.grant_types !== undefined && (!Array.isArray(b.grant_types) || !b.grant_types.includes('authorization_code') || b.grant_types.some((g) => !['authorization_code', 'refresh_token'].includes(g)))) {
        return oerr(400, 'invalid_client_metadata', 'grant_types soportados: authorization_code, refresh_token.');
    }
    if (b.response_types !== undefined && (!Array.isArray(b.response_types) || b.response_types.some((r) => r !== 'code'))) {
        return oerr(400, 'invalid_client_metadata', 'response_types soportado: code.');
    }
    let res;
    try {
        res = await rpc('oauth_register_client', { p_name: name, p_redirect_uris: uris });
    } catch (e) {
        const code = dbErrorCode(e);
        log('register_rejected', { reason: code ?? 'rpc_failure' });
        if (code === 'rate_limited') return oerr(429, 'temporarily_unavailable', 'Demasiados registros; probá más tarde.', { 'Retry-After': '3600' });
        if (code) return oerr(400, dbMentionsRedirect(e) ? 'invalid_redirect_uri' : 'invalid_client_metadata', 'El registro fue rechazado: revisá el nombre y las redirect_uris.');
        return oerr(500, 'server_error', 'Error interno. Probá de nuevo en un momento.');
    }
    if (!isObj(res) || typeof res.client_id !== 'string') {
        const code = dbErrorCode(res);
        if (code === 'rate_limited') return oerr(429, 'temporarily_unavailable', 'Demasiados registros; probá más tarde.', { 'Retry-After': '3600' });
        if (code) return oerr(400, dbMentionsRedirect(res) ? 'invalid_redirect_uri' : 'invalid_client_metadata', 'El registro fue rechazado: revisá el nombre y las redirect_uris.');
        return oerr(500, 'server_error', 'Error interno. Probá de nuevo en un momento.');
    }
    log('client_registered', { client_id: safeId(res.client_id) });
    return out(201, {
        client_id: res.client_id,
        client_id_issued_at: Math.floor(now() / 1000),
        client_name: typeof res.client_name === 'string' ? res.client_name : name,
        redirect_uris: Array.isArray(res.redirect_uris) ? res.redirect_uris : uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
    }, NO_STORE);
}

// ---- Token (RFC 6749 + 8707) -----------------------------------------------------------------------------------------
const basicClientId = (headers) => {
    const raw = getHeader(headers, 'authorization');
    const m = typeof raw === 'string' && /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(raw.trim());
    if (!m) return undefined;
    try { return atob(m[1]).split(':')[0] || undefined; } catch { return undefined; }
};
const GRANT_DESC = {
    invalid_request: 'Solicitud inválida.',
    invalid_client: 'Cliente desconocido.',
    invalid_grant: 'El código o el refresh token es inválido, venció o ya se usó.',
};

async function token(req, ctx, config) {
    const { rpc, now, log } = ctx;
    if (limited('token', req.ip, now())) return oerr(429, 'temporarily_unavailable', 'Demasiadas solicitudes; probá en un minuto.', { 'Retry-After': '60' });
    const p = parseBody(req.headers, req.body);
    if (p.fail) return p.fail;
    const b = p.params; // client_secret, si viene, se ignora: son clientes públicos
    const str = (k) => (typeof b[k] === 'string' ? b[k] : undefined);
    for (const k of ['grant_type', 'code', 'code_verifier', 'client_id', 'redirect_uri', 'refresh_token', 'resource', 'scope']) {
        if (b[k] !== undefined && (typeof b[k] !== 'string' || b[k].length > MAX_FIELD_LENGTH)) return oerr(400, 'invalid_request', `Parámetro inválido: ${k}.`);
    }
    const grant = str('grant_type');
    if (!grant) return oerr(400, 'invalid_request', 'Falta grant_type.');
    if (grant !== 'authorization_code' && grant !== 'refresh_token') return oerr(400, 'unsupported_grant_type', 'Solo authorization_code y refresh_token.');
    const clientId = str('client_id') || basicClientId(req.headers);
    if (!clientId) return oerr(400, 'invalid_request', 'Falta client_id.');
    const res = str('resource');
    if (res !== undefined && res !== '' && strip(res) !== strip(config.mcpUrl)) return oerr(400, 'invalid_target', 'resource no coincide con el servidor MCP de Growthfy.');
    const sc = str('scope');
    if (sc !== undefined && sc.split(/\s+/).filter(Boolean).some((s) => s !== 'read')) return oerr(400, 'invalid_scope', 'Solo se admite el scope read.');

    let call;
    if (grant === 'authorization_code') {
        const code = str('code'), verifier = str('code_verifier'), redirect = str('redirect_uri');
        if (!code || !verifier || !redirect) return oerr(400, 'invalid_request', 'Faltan code, code_verifier o redirect_uri.');
        call = ['oauth_exchange_code', { p_client_id: clientId, p_code: code, p_code_verifier: verifier, p_redirect_uri: redirect }];
    } else {
        const rt = str('refresh_token');
        if (!rt) return oerr(400, 'invalid_request', 'Falta refresh_token.');
        call = ['oauth_refresh', { p_client_id: clientId, p_refresh_token: rt }];
    }
    const event = grant === 'authorization_code' ? 'code_exchange' : 'refresh';
    let r;
    try {
        r = await rpc(call[0], call[1]);
    } catch (e) {
        const code = dbErrorCode(e);
        log(`${event}_rejected`, { client_id: safeId(clientId), reason: code ?? 'rpc_failure' });
        if (code === 'invalid_request' || code === 'invalid_client' || code === 'invalid_grant') return oerr(400, code, GRANT_DESC[code]);
        if (code === 'rate_limited') return oerr(429, 'temporarily_unavailable', 'Demasiadas solicitudes.', { 'Retry-After': '60' });
        return oerr(500, 'server_error', 'Error interno. Probá de nuevo en un momento.');
    }
    const code = isObj(r) && typeof r.access_token !== 'string' ? dbErrorCode(r) : null;
    if (code === 'invalid_request' || code === 'invalid_client' || code === 'invalid_grant') {
        log(`${event}_rejected`, { client_id: safeId(clientId), reason: code });
        return oerr(400, code, GRANT_DESC[code]);
    }
    if (!isObj(r) || typeof r.access_token !== 'string' || typeof r.refresh_token !== 'string') return oerr(500, 'server_error', 'Error interno. Probá de nuevo en un momento.');
    log(`${event}_ok`, { client_id: safeId(clientId) });
    return out(200, {
        access_token: r.access_token,
        token_type: 'Bearer',
        expires_in: Number.isFinite(r.expires_in) ? r.expires_in : ACCESS_TOKEN_TTL_S,
        refresh_token: r.refresh_token,
        scope: 'read',
    }, NO_STORE);
}

// ---- Revocación (RFC 7009): responde 200 siempre ---------------------------------------------------------------------
async function revoke(req, ctx) {
    const { rpc, now, log } = ctx;
    if (limited('revoke', req.ip, now())) return oerr(429, 'temporarily_unavailable', 'Demasiadas solicitudes.', { 'Retry-After': '60' });
    const p = parseBody(req.headers, req.body);
    if (p.fail) return p.fail;
    const t = p.params.token;
    if (typeof t === 'string' && t.length > 0 && t.length <= 200) {
        try { await rpc('oauth_revoke', { p_token: t }); log('revoke', {}); } catch { log('revoke_failure', {}); }
    }
    return { status: 200, headers: { ...CORS, ...NO_STORE, 'Content-Length': '0' }, body: '' };
}

// ---- Autorización (respaldo): redirige a la pantalla de consentimiento con la consulta intacta -----------------------
function authorize(req, config) {
    let q = req.query;
    if (q && typeof q !== 'string') q = typeof q.toString === 'function' && !isObj(q) ? q.toString() : new URLSearchParams(q).toString();
    q = String(q ?? '').replace(/^\?/, '');
    if (q.length > MAX_QUERY_LENGTH || /[\r\n]/.test(q)) return oerr(400, 'invalid_request', 'Consulta demasiado larga o inválida.');
    const base = `${strip(config.appUrl)}/oauth-consent.html`;
    return { status: 302, headers: { ...CORS, ...NO_STORE, Location: q ? `${base}?${q}` : base }, body: '' };
}

// ---- Entrada ---------------------------------------------------------------------------------------------------------
export async function handleOauth(req, { rpc, config, now = Date.now, log = () => {} } = {}) {
    const method = String(req.method ?? '').toUpperCase();
    const path = normalizePath(req.path);
    const allowed = ROUTES[path];
    if (!allowed) return out(404, { error: 'not_found' }, NO_STORE);
    if (method === 'OPTIONS') return { status: 204, headers: { ...CORS }, body: '' };
    if (!allowed.includes(method)) return out(405, { error: 'method_not_allowed' }, { Allow: [...allowed, 'OPTIONS'].join(', '), ...NO_STORE });
    const ctx = { rpc, now, log };
    try {
        switch (path) {
            case '/.well-known/oauth-authorization-server':
            case '/.well-known/openid-configuration':
                return { status: 200, headers: { ...CORS, ...JSON_CT, 'Cache-Control': 'public, max-age=300' }, body: method === 'HEAD' ? '' : JSON.stringify(authorizationServerMetadata(config)) };
            case '/jwks':
                return { status: 200, headers: { ...CORS, ...JSON_CT, 'Cache-Control': 'public, max-age=300' }, body: method === 'HEAD' ? '' : JSON.stringify({ keys: [] }) };
            case '/register': return await register(req, ctx);
            case '/token': return await token(req, ctx, config);
            case '/revoke': return await revoke(req, ctx);
            case '/authorize': return authorize(req, config);
        }
    } catch (e) {
        log('unhandled', { error: String(e?.message ?? e).replace(/gf_o?[a-z]{2}_\S+/g, '[token]').slice(0, 120) });
        return oerr(500, 'server_error', 'Error interno. Probá de nuevo en un momento.');
    }
    return out(404, { error: 'not_found' }, NO_STORE);
}
