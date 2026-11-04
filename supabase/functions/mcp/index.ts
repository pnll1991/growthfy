// Edge Function mcp: servidor MCP de solo lectura de Growthfy (Streamable HTTP sin estado).
// La lógica del protocolo vive en handler.js (módulo puro, probado con Node). Aquí solo hay I/O de Deno.
// La credencial es el token propio de Growthfy (gf_pat_… / gf_ses_…), NO un JWT de Supabase:
//   supabase functions deploy mcp --no-verify-jwt        (o config.toml: [functions.mcp] verify_jwt = false)
// A la base se llega con la clave anónima (apikey + Authorization); el token de la persona viaja como argumento `p_token`.
// Funciona en /functions/v1/mcp y en /mcp. También sirve GET …/mcp/.well-known/oauth-protected-resource (sin token).
// Tokens aceptados: gf_pat_ / gf_ses_ / gf_oat_ (acceso OAuth). Env opcional: MCP_URL, OAUTH_URL.
// @ts-ignore: módulo JS sin tipos
import { handleMcp } from './handler.js';

declare const Deno: {
    env: { get(name: string): string | undefined };
    serve(handler: (req: Request) => Response | Promise<Response>): unknown;
};

const RPC_TIMEOUT_MS = 10_000;
const PATH_OK = /^\/(functions\/v1\/)?mcp(\/\.well-known\/oauth-protected-resource)?\/?$/;

const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '');
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const strip = (u: string) => u.replace(/\/+$/, '');
// URLs públicas (RFC 9728): por defecto se derivan de SUPABASE_URL; se pueden fijar con MCP_URL / OAUTH_URL.
const MCP_URL = strip(Deno.env.get('MCP_URL') ?? (SUPABASE_URL ? `${SUPABASE_URL}/functions/v1/mcp` : ''));
const OAUTH_URL = strip(Deno.env.get('OAUTH_URL') ?? (SUPABASE_URL ? `${SUPABASE_URL}/functions/v1/oauth` : ''));
const CONFIG = { mcpUrl: MCP_URL, issuer: OAUTH_URL };

async function rpc(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!SUPABASE_URL || !ANON_KEY) throw new Error('servidor sin configurar (SUPABASE_URL / SUPABASE_ANON_KEY)');
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`PostgREST ${res.status} en ${name}`); // nunca se incluye el cuerpo (podría eco del token)
    return await res.json();
}

const log = (event: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

Deno.serve(async (req: Request) => {
    const { pathname } = new URL(req.url);
    if (!PATH_OK.test(pathname)) return new Response('No encontrado', { status: 404 });
    const body = req.method === 'POST' ? await req.text() : '';
    const out = await handleMcp(
        { method: req.method, headers: req.headers, body, path: pathname },
        { rpc, now: () => Date.now(), log, config: CONFIG },
    );
    return new Response(out.status === 204 || out.status === 202 ? null : out.body, { status: out.status, headers: out.headers });
});
