// Edge Function oauth: servidor de autorización OAuth 2.1 de Growthfy (registro dinámico, token, revocación, metadatos).
// La lógica vive en handler.js (módulo puro, probado con Node). Aquí solo hay I/O de Deno.
// Se llama SIN JWT de Supabase (los clientes MCP no lo tienen), por eso:
//   supabase functions deploy oauth --no-verify-jwt        (o config.toml: [functions.oauth] verify_jwt = false)
// Variables de entorno:
//   SUPABASE_URL, SUPABASE_ANON_KEY   las inyecta Supabase
//   APP_URL     (obligatoria) URL pública de la app: la pantalla de consentimiento es ${APP_URL}/oauth-consent.html
//   OAUTH_URL   (opcional) URL pública de esta función; por defecto ${SUPABASE_URL}/functions/v1/oauth
//   MCP_URL     (opcional) URL pública del MCP; por defecto ${SUPABASE_URL}/functions/v1/mcp
// A la base se llega con la clave anónima por PostgREST (/rest/v1/rpc/<fn>); la identidad sale del código/token, nunca de un parámetro.
// Funciona en /functions/v1/oauth/* y en /oauth/*.
// @ts-ignore: módulo JS sin tipos
import { handleOauth } from './handler.js';

declare const Deno: {
    env: { get(name: string): string | undefined };
    serve(handler: (req: Request) => Response | Promise<Response>): unknown;
};

const RPC_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 16 * 1024;
const PATH_OK = /^\/(functions\/v1\/)?oauth(\/.*)?$/;

const strip = (u: string) => u.replace(/\/+$/, '');
const SUPABASE_URL = strip(Deno.env.get('SUPABASE_URL') ?? '');
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const APP_URL = strip(Deno.env.get('APP_URL') ?? '');
const CONFIG = {
    issuer: strip(Deno.env.get('OAUTH_URL') ?? (SUPABASE_URL ? `${SUPABASE_URL}/functions/v1/oauth` : '')),
    mcpUrl: strip(Deno.env.get('MCP_URL') ?? (SUPABASE_URL ? `${SUPABASE_URL}/functions/v1/mcp` : '')),
    appUrl: APP_URL,
};

// Error de la base: lleva el cuerpo de PostgREST en `.pg` para que handler.js lo traduzca; el texto NUNCA se devuelve al cliente.
class PgError extends Error {
    pg: { code?: string; message?: string; details?: string; hint?: string };
    constructor(status: number, name: string, pg: Record<string, unknown>) {
        super(`PostgREST ${status} en ${name}`);
        this.pg = {
            code: typeof pg.code === 'string' ? pg.code : undefined,
            message: typeof pg.message === 'string' ? pg.message : undefined,
            details: typeof pg.details === 'string' ? pg.details : undefined,
            hint: typeof pg.hint === 'string' ? pg.hint : undefined,
        };
    }
}

async function rpc(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!SUPABASE_URL || !ANON_KEY) throw new Error('servidor sin configurar (SUPABASE_URL / SUPABASE_ANON_KEY)');
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!res.ok) {
        let j: Record<string, unknown> = {};
        try { j = await res.json(); } catch { /* sin cuerpo JSON */ }
        throw new PgError(res.status, name, j);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
}

const log = (event: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

Deno.serve(async (req: Request) => {
    const url = new URL(req.url);
    if (!PATH_OK.test(url.pathname)) return new Response('No encontrado', { status: 404 });
    if (!APP_URL || !CONFIG.issuer || !CONFIG.mcpUrl) {
        log('misconfigured', { appUrl: !!APP_URL, issuer: !!CONFIG.issuer, mcpUrl: !!CONFIG.mcpUrl });
        return new Response(JSON.stringify({ error: 'server_error', error_description: 'Servidor sin configurar.' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
    // Tope de tamaño antes de leer el cuerpo (el handler lo vuelve a comprobar).
    const declared = Number(req.headers.get('content-length') ?? '0');
    if (declared > MAX_BODY_BYTES) {
        return new Response(JSON.stringify({ error: 'invalid_request', error_description: 'El cuerpo supera los 16 KB.' }), { status: 413, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    const body = req.method === 'POST' ? await req.text() : '';
    const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || undefined;
    const out = await handleOauth(
        { method: req.method, path: url.pathname, headers: req.headers, query: url.search.replace(/^\?/, ''), body, ip },
        { rpc, config: CONFIG, now: () => Date.now(), log },
    );
    return new Response(out.body === '' ? null : out.body, { status: out.status, headers: out.headers });
});
