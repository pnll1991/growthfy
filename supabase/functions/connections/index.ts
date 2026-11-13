// Edge Function connections: guarda cifrado el token de una conexión y la prueba. Ver docs/CONNECTORS.md y supabase/functions/README.md.
//
// POST { action, ... } con el JWT de la persona (verify_jwt = true). Quién llama, su agencia y sus permisos salen de current_context con SU
// sesión (como arca); después todo pasa por public.connection_service con la clave de servicio, que vuelve a validar la agencia.
//   set_secret { connection_id, token }   → { connection }               cifra el token (AES-GCM, CONNECTIONS_SECRET_KEY) y lo guarda
//   test       { connection_id }          → { ok, message, connection }  llama al servidor MCP (initialize + tools/list) y anota el resultado
// Solo quien tiene agencia:manage. El token nunca vuelve al navegador ni se escribe en los logs.
// Errores: 400/401/403/404/409/500 { error } (textos en español para mostrar tal cual). Una prueba que falla no es un error HTTP: vuelve ok: false.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import * as C from './connections.js';
import { createMcpClient, RemoteError } from './mcp-client.js';
import { decrypt, encrypt } from './crypto.js';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Json = Record<string, any>;
const remote = createMcpClient({ fetch, resolveDns: (host: string, type: 'A' | 'AAAA') => Deno.resolveDns(host, type) });

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);
  const url = Deno.env.get('SUPABASE_URL'), anon = Deno.env.get('SUPABASE_ANON_KEY'), service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const secret = Deno.env.get('CONNECTIONS_SECRET_KEY');
  if (!url || !anon || !service) return json({ error: 'El servidor no está configurado.' }, 500);
  if (!secret) return json({ error: 'Falta configurar CONNECTIONS_SECRET_KEY en la función connections (ver supabase/functions/README.md).' }, 500);

  const authH = req.headers.get('Authorization');
  if (!authH) return json({ error: 'No autorizado.' }, 401);
  const caller = createClient(url, anon, { global: { headers: { Authorization: authH } }, auth: { persistSession: false } });
  const { data: ctx, error: ctxError } = await caller.rpc('current_context');
  if (ctxError) return json({ error: ctxError.message }, 403);
  const tenant: string | undefined = ctx?.member?.tenant_id;
  const perms: string[] = ctx?.permissions ?? [];
  if (!tenant) return json({ error: 'No autorizado.' }, 401);
  if (!perms.includes('agencia:manage')) return json({ error: 'No tenés permiso para administrar las conexiones.' }, 403);

  let body: Json;
  try { body = await req.json(); } catch { return json({ error: 'El cuerpo no es un JSON válido.' }, 400); }
  const action = String(body.action || ''), id = String(body.connection_id || '');
  if (!['set_secret', 'test'].includes(action)) return json({ error: 'Acción desconocida.' }, 400);
  if (!UUID.test(id)) return json({ error: 'Falta la conexión.' }, 400);

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const svc = async (a: string, args: Json) => {
    const { data, error } = await admin.rpc('connection_service', { p_action: a, p_tenant: tenant, p_args: { connection_id: id, ...args } });
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
    return data as Json;
  };

  try {
    if (action === 'set_secret') {
      const bad = C.tokenError(body.token); if (bad) return json({ error: bad }, 400);
      const token = String(body.token).trim();
      const out = await svc('set_secret', { token_enc: await encrypt(token, secret), hint: C.tokenHint(token) });
      return json({ connection: out.connection });
    }
    const got = await svc('get', {});
    const conn = got.connection as Json;
    if (conn.provider !== 'mcp') return json({ error: 'Este tipo de conexión todavía no se puede probar.' }, 409);
    if (!got.token_enc) return json({ error: 'Falta cargar el token de esta conexión.' }, 409);
    let ok = false, message = '', tools: Json[] | null = null;
    try { const r = await remote.check(String(conn.endpoint_url), await decrypt(got.token_enc, secret)); ok = true; message = r.message; tools = r.tools; }
    catch (e) {
      if (!(e instanceof RemoteError)) console.error('connections test:', (e as Error).name);   // sin el mensaje: podría traer datos del servidor remoto
      message = e instanceof RemoteError ? e.message : 'No se pudo probar la conexión. Probá de nuevo en unos minutos.';
    }
    const saved = await svc('set_check', { ok, message, ...(tools ? { tools } : {}) });
    return json({ ok, message, connection: saved.connection });
  } catch (e) {
    const code = (e as Json).code;
    return json({ error: (e as Error).message }, code === '42501' ? 403 : code === 'P0002' ? 404 : code ? 409 : 500);
  }
});
