// Edge Function connections: guarda cifrado el token de una conexión y la prueba. Ver docs/CONNECTORS.md y supabase/functions/README.md.
//
// POST { action, ... } con el JWT de la persona (verify_jwt = true). Quién llama, su agencia y sus permisos salen de current_context con SU
// sesión (como arca); después todo pasa por public.connection_service con la clave de servicio, que vuelve a validar la agencia.
//   set_secret { connection_id, token }   → { connection }               cifra el token (AES-GCM, CONNECTIONS_SECRET_KEY) y lo guarda
//   test       { connection_id }          → { ok, message, connection }  servidor MCP: initialize + tools/list. Search Console: vuelve a leer los sitios
//   oauth_start { provider, return_to }   → { url }                      Search Console, GA4 y Google Ads: dirección de Google donde la persona autoriza (PKCE). Meta Ads: la de Facebook.
//                                                                        La vuelta la atiende la función `connections-hook`.
//   sync       { connection_id }          → { ok, message, written, skipped, connection }   trae los datos de las cuentas asignadas (Search Console, GA4, Google Ads, Meta Ads)
//   agent_endpoint { agent_id, url, auth } → { endpoint }                 la rutina (webhook) del Grok Bot de un agente de IA: cifra la key y la guarda
//   agent_endpoint { agent_id, clear: true } → { endpoint: null }         (20261214000100_ai_agents). Puede quien administra el equipo o el dueño del agente.
// El resto, solo quien tiene conexiones:manage o agencia:manage. El token nunca vuelve al navegador ni se escribe en los logs.
// Errores: 400/401/403/404/409/500 { error } (textos en español para mostrar tal cual). Una prueba que falla no es un error HTTP: vuelve ok: false.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import * as C from './connections.js';
import { createMcpClient, RemoteError } from './mcp-client.js';
import { decrypt, encrypt } from './crypto.js';
import * as G from './search-console.js';
import { createGa4Client, GOOGLE_PROVIDERS } from './ga4.js';
import { createAdsClient } from './google-ads.js';
import * as M from './meta-ads.js';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Json = Record<string, any>;
const remote = createMcpClient({ fetch, resolveDns: (host: string, type: 'A' | 'AAAA') => Deno.resolveDns(host, type) });

function isPrivateIp(ip: string): boolean {
  const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!s) return true;
  if (s.includes(':')) {
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fc') || s.startsWith('fd') || /^fe[89ab][0-9a-f]?:/i.test(s) || s.startsWith('ff')) return true;
    if (s.startsWith('100:') || s.startsWith('2001:db8:')) return true;
    if (s.startsWith('::ffff:') || /^(?:0{1,4}:){5}ffff:/i.test(s)) return true;
    return false;
  }
  return C.isPrivateHost(s);
}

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

  let body: Json;
  try { body = await req.json(); } catch { return json({ error: 'El cuerpo no es un JSON válido.' }, 400); }
  const action = String(body.action || ''), id = String(body.connection_id || '');

  // La rutina de un agente de IA: la base valida que quien llama administre el equipo o sea el dueño del agente.
  if (action === 'agent_endpoint') {
    const agentId = String(body.agent_id || '');
    if (!UUID.test(agentId)) return json({ error: 'Falta el agente.' }, 400);
    const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
    const base = { agent_id: agentId, caller_id: ctx.member.id, can_manage: perms.includes('equipo:manage') };
    const call = async (a: string, args: Json) => {
      const { data, error } = await admin.rpc('ai_agent_service', { p_action: a, p_tenant: tenant, p_args: { ...base, ...args } });
      if (error) throw Object.assign(new Error(error.message), { code: error.code });
      return data as Json;
    };
    try {
      if (body.clear === true) return json(await call('clear_endpoint', {}));
      // el valor del header aunque se pegue la línea entera («Authorization: Bearer …» → «Bearer …»), como authValue de js/data/agents.js
      const hook = String(body.url || '').trim(), key = String(body.auth || '').trim().replace(/^["']|["']$/g, '').replace(/^authorization\s*:\s*/i, '').trim();
      if (!/^https:\/\/\S+$/.test(hook) || hook.length > 500) return json({ error: 'La dirección del webhook tiene que empezar con https://.' }, 400);
      const endpointErr = C.endpointError(hook);
      if (endpointErr) return json({ error: endpointErr }, 400);
      const hookHost = new URL(hook).hostname;
      for (const type of ['A', 'AAAA'] as const) {
        let ips: string[] = [];
        try { ips = await Deno.resolveDns(hookHost, type); } catch { /* sin registros de ese tipo */ }
        if (ips.some(isPrivateIp)) return json({ error: 'La dirección tiene que ser un servidor público de internet.' }, 400);
      }
      if (key.length < 8 || key.length > 2000 || /\s/.test(key.replace(/^Bearer /, ''))) return json({ error: 'Pegá la key del webhook completa, tal cual la da el panel de la rutina.' }, 400);
      await call('check', {});
      return json(await call('set_endpoint', { url: hook, auth_enc: await encrypt(key, secret), hint: '…' + key.slice(-4) }));
    } catch (e) {
      const code = (e as Json).code;
      return json({ error: (e as Error).message }, code === '42501' ? 403 : code === 'P0002' ? 404 : code ? 409 : 500);
    }
  }

  // conexiones:manage (20261218000100_no_money) o agencia:manage, como las políticas de connection y connection_account
  if (!perms.includes('conexiones:manage') && !perms.includes('agencia:manage')) return json({ error: 'No tenés permiso para administrar las conexiones.' }, 403);
  if (!['set_secret', 'test', 'oauth_start', 'sync'].includes(action)) return json({ error: 'Acción desconocida.' }, 400);
  if (action !== 'oauth_start' && !UUID.test(id)) return json({ error: 'Falta la conexión.' }, 400);
  const googleId = Deno.env.get('GOOGLE_OAUTH_CLIENT_ID'), googleSecret = Deno.env.get('GOOGLE_OAUTH_CLIENT_SECRET');
  const metaId = Deno.env.get('META_APP_ID'), metaSecret = Deno.env.get('META_APP_SECRET'), metaVersion = Deno.env.get('META_API_VERSION');
  const NO_META = 'Meta Ads todavía no está habilitado en este servidor: falta configurar la app de Meta (ver supabase/functions/README.md).';
  const NO_GOOGLE = 'Los servicios de Google todavía no están habilitados en este servidor: falta configurar el acceso a Google (ver supabase/functions/README.md).';

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const svc = async (a: string, args: Json) => {
    const { data, error } = await admin.rpc('connection_service', { p_action: a, p_tenant: tenant, p_args: { ...(UUID.test(id) ? { connection_id: id } : {}), ...args } });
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
    if (action === 'oauth_start') {
      const isMeta = body.provider === 'meta_ads', gp = (GOOGLE_PROVIDERS as Json)[String(body.provider)];
      if (!gp && !isMeta) return json({ error: 'Ese servicio todavía no se puede conectar.' }, 400);
      if (isMeta ? !metaId || !metaSecret : !googleId || !googleSecret) return json({ error: isMeta ? NO_META : NO_GOOGLE }, 409);
      const returnTo = String(body.return_to || '');
      if (!G.returnAllowed(returnTo, Deno.env.get('APP_URLS'))) return json({ error: 'Esta dirección de la app no está autorizada para conectar (APP_URLS).' }, 409);
      const state = G.randomToken(), verifier = G.randomToken();
      await svc('oauth_begin', { provider: String(body.provider), member_id: ctx.member.id, state, verifier, return_to: returnTo });
      if (isMeta) return json({ url: M.metaAuthUrl({
        appId: metaId, redirectUri: `${url}/functions/v1/connections-hook`, state, version: metaVersion,
        write: Deno.env.get('META_ENABLE_PUBLISH') === 'true',
        campaigns: Deno.env.get('META_ENABLE_CAMPAIGNS') === 'true',
      }) });
      return json({ url: G.authUrl({ clientId: googleId, redirectUri: `${url}/functions/v1/connections-hook`, state, challenge: await G.challengeOf(verifier), scopes: gp.scopes }) });
    }
    const got = await svc('get', {});
    const conn = got.connection as Json;
    const today = new Date().toISOString().slice(0, 10);
    if (conn.provider === 'meta_ads') {
      if (!metaId || !metaSecret) return json({ error: NO_META }, 409);
      const deps = { svc, decrypt: (box: string) => decrypt(box, secret), google: M.createMetaClient({ fetch, appId: metaId, appSecret: metaSecret, version: metaVersion }) };
      if (action === 'test') return json(await G.refreshSites(deps, M.META_DRIVER));
      if (action === 'sync') return json(await G.syncConnection(deps, { today, months: G.SYNC_MONTHS_MANUAL }, M.META_DRIVER));
      return json({ error: 'Esta conexión se conecta iniciando sesión en Meta, no con un token.' }, 409);
    }
    const gconn = (GOOGLE_PROVIDERS as Json)[conn.provider];
    if (gconn) {
      if (!googleId || !googleSecret) return json({ error: NO_GOOGLE }, 409);
      const deps = { svc, decrypt: (box: string) => decrypt(box, secret), google: { ...G.createGoogleClient({ fetch, clientId: googleId, clientSecret: googleSecret }), ...createGa4Client({ fetch }), ...createAdsClient({ fetch, version: Deno.env.get('GOOGLE_ADS_API_VERSION') }) } };
      if (action === 'test') return json(await G.refreshSites(deps, gconn.driver));
      if (action === 'sync') return json(await G.syncConnection(deps, { today, months: G.SYNC_MONTHS_MANUAL }, gconn.driver));
      return json({ error: 'Esta conexión se conecta iniciando sesión en Google, no con un token.' }, 409);
    }
    if (action === 'sync') return json({ error: 'Esta conexión no trae datos a Growthfy.' }, 409);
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
