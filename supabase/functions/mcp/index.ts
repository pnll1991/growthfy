// Edge Function mcp: servidor MCP de Growthfy (Streamable HTTP sin estado).
// La lógica del protocolo vive en handler.js (módulo puro, probado con Node). Aquí solo hay I/O de Deno.
// La credencial es el token propio de Growthfy (gf_pat_… / gf_ses_…), NO un JWT de Supabase:
//   supabase functions deploy mcp --no-verify-jwt        (o config.toml: [functions.mcp] verify_jwt = false)
// A la base se llega con la clave anónima (apikey + Authorization); el token de la persona viaja como argumento `p_token`.
// Funciona en /functions/v1/mcp y en /mcp. Tokens aceptados: gf_pat_ / gf_ses_ (no hay OAuth).
// Herramientas externas («<conexión>__<herramienta>», las de las conexiones que la agencia habilitó para el asistente): solo para eso se usa
// la clave de servicio (assistant_external_begin / _end, que validan el token de la persona y auditan) y CONNECTIONS_SECRET_KEY (la misma de
// la función `connections`, para descifrar el token de la conexión). Sin esos dos secretos el servidor ofrece solo las herramientas propias.
// @ts-ignore: módulo JS sin tipos
import { callExternal, handleMcp } from './handler.js';
// @ts-ignore: módulo JS sin tipos
import { createMcpClient } from './mcp-client.js';
// @ts-ignore: módulo JS sin tipos
import { decrypt } from './crypto.js';

declare const Deno: {
    env: { get(name: string): string | undefined };
    serve(handler: (req: Request) => Response | Promise<Response>): unknown;
    resolveDns(host: string, type: 'A' | 'AAAA'): Promise<string[]>;
};

const RPC_TIMEOUT_MS = 10_000;
const PATH_OK = /^\/(functions\/v1\/)?mcp\/?$/;

const SUPABASE_URL = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '');
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const CONNECTIONS_KEY = Deno.env.get('CONNECTIONS_SECRET_KEY') ?? '';

async function rpc(name: string, args: Record<string, unknown> = {}, key: string = ANON_KEY): Promise<unknown> {
    if (!SUPABASE_URL || !key) throw new Error('servidor sin configurar (SUPABASE_URL / SUPABASE_ANON_KEY)');
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`PostgREST ${res.status} en ${name}`); // nunca se incluye el cuerpo (podría eco del token)
    return await res.json();
}

// Herramientas de las conexiones de la agencia: solo si el servidor tiene con qué pedir y descifrar el token de la conexión.
const remote = createMcpClient({ fetch, resolveDns: (host: string, type: 'A' | 'AAAA') => Deno.resolveDns(host, type) });
const external = SERVICE_KEY && CONNECTIONS_KEY
    ? (token: string, name: string, args: Record<string, unknown>) => callExternal({
        svc: (fn: string, a: Record<string, unknown>) => rpc(fn, a, SERVICE_KEY),
        decrypt: (box: string) => decrypt(box, CONNECTIONS_KEY),
        call: (url: string, tk: string, tool: string, a: Record<string, unknown>) => remote.call(url, tk, tool, a),
    }, token, name, args)
    : null;

const log = (event: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

Deno.serve(async (req: Request) => {
    const { pathname } = new URL(req.url);
    if (!PATH_OK.test(pathname)) return new Response('No encontrado', { status: 404 });
    const body = req.method === 'POST' ? await req.text() : '';
    const out = await handleMcp(
        { method: req.method, headers: req.headers, body, path: pathname },
        { rpc, now: () => Date.now(), log, external },
    );
    return new Response(out.status === 204 || out.status === 202 ? null : out.body, { status: out.status, headers: out.headers });
});
