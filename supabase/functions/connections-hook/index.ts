// Edge Function connections-hook: lo que las conexiones necesitan recibir sin la sesión de una persona. Ver supabase/functions/README.md.
// Se despliega con --no-verify-jwt; cada entrada se valida sola.
//   GET  ?code=…&state=…   La vuelta de Google después de autorizar Search Console, Google Analytics 4 o Google Ads. El `state` (un solo uso, 10 minutos) dice de qué agencia
//                          y persona era el pedido. Cambia el código por un refresh token, lo guarda CIFRADO, lee los sitios y devuelve a la
//                          persona a la app (Conexiones) con el resultado. Nunca pone datos sensibles en la dirección.
//   POST (Authorization: Bearer CONNECTIONS_SYNC_SECRET)   La sincronización diaria (pg_cron): recorre las conexiones de Search Console, GA4 y Google Ads con
//                          cuentas asignadas y guarda sus datos del mes. Responde { connections, ok, failed }.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { decrypt, encrypt } from './crypto.js';
import * as G from './search-console.js';
import { createGa4Client, GOOGLE_PROVIDERS } from './ga4.js';
import { createAdsClient } from './google-ads.js';

type Json = Record<string, any>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const page = (text: string, status = 400) => new Response(
  `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Growthfy</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.25rem">No se pudo conectar</h1><p>${text}</p></body></html>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
const back = (returnTo: string, result: Record<string, string>) => new Response(null, { status: 302, headers: { Location: G.returnUrl(returnTo, result), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });

Deno.serve(async (req: Request) => {
  const url = Deno.env.get('SUPABASE_URL'), service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), secret = Deno.env.get('CONNECTIONS_SECRET_KEY');
  const googleId = Deno.env.get('GOOGLE_OAUTH_CLIENT_ID'), googleSecret = Deno.env.get('GOOGLE_OAUTH_CLIENT_SECRET');
  if (!url || !service || !secret || !googleId || !googleSecret) return req.method === 'GET' ? page('El servidor no está configurado para conectar con Google.', 500) : json({ error: 'El servidor no está configurado.' }, 500);
  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const google = { ...G.createGoogleClient({ fetch, clientId: googleId, clientSecret: googleSecret }), ...createGa4Client({ fetch }), ...createAdsClient({ fetch, version: Deno.env.get('GOOGLE_ADS_API_VERSION') }) };
  const driverOf = (provider: string) => (GOOGLE_PROVIDERS as Json)[provider]?.driver;
  const svcFor = (tenant: string, connectionId?: string) => async (action: string, args: Json) => {
    const { data, error } = await admin.rpc('connection_service', { p_action: action, p_tenant: tenant, p_args: { ...(connectionId ? { connection_id: connectionId } : {}), ...args } });
    if (error) throw new Error(error.message);
    return data as Json;
  };
  const unbox = (box: string) => decrypt(box, secret);

  // ------------------------------------------------------------ la vuelta de Google
  if (req.method === 'GET') {
    const q = new URL(req.url).searchParams, state = q.get('state') || '', code = q.get('code') || '';
    if (state.length < 32 || state.length > 200) return page('Este enlace no es válido. Volvé a Growthfy y probá conectar de nuevo.');
    const { data: st, error } = await admin.rpc('connection_oauth_take', { p_state: state });
    if (error || !st) return page('Este enlace venció o ya se usó. Volvé a Growthfy y probá conectar de nuevo.');
    const returnTo = String(st.return_to);
    if (!G.returnAllowed(returnTo, Deno.env.get('APP_URLS'))) return page('La dirección de la app no está autorizada.');
    if (!driverOf(String(st.provider))) return back(returnTo, { google: 'error' });
    if (!code) return back(returnTo, { google: q.get('error') === 'access_denied' ? 'cancelada' : 'error' });
    try {
      const got = await google.exchange(code, String(st.verifier), `${url}/functions/v1/connections-hook`);
      const done = await svcFor(st.tenant_id)('oauth_finish', { provider: st.provider, member_id: st.member_id, account_label: got.email,
        token_enc: await encrypt(got.refreshToken, secret), hint: '' });
      const id = String(done.connection.id);
      await G.refreshSites({ svc: svcFor(st.tenant_id, id), decrypt: unbox, google }, driverOf(String(st.provider))).catch(() => {});   // si falla, la persona los actualiza desde la app
      return back(returnTo, { google: 'ok', id });
    } catch (e) {
      console.error('connections-hook callback:', (e as Error).name);   // sin el mensaje: podría traer datos de la cuenta
      return back(returnTo, { google: 'error' });
    }
  }

  // ------------------------------------------------------------ sincronización diaria
  if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);
  const cron = Deno.env.get('CONNECTIONS_SYNC_SECRET');
  if (!cron || req.headers.get('Authorization') !== `Bearer ${cron}`) return json({ error: 'No autorizado.' }, 401);
  const { data: list, error } = await admin.rpc('connection_sync_list');
  if (error) return json({ error: 'No se pudo leer la lista de conexiones.' }, 500);
  const today = new Date().toISOString().slice(0, 10); let ok = 0, failed = 0;
  for (const c of (list as Json[]) || []) {
    try { (await G.syncConnection({ svc: svcFor(c.tenant_id, c.connection_id), decrypt: unbox, google }, { today, months: G.SYNC_MONTHS_DAILY }, driverOf(String(c.provider)))).ok ? ok++ : failed++; }
    catch { failed++; }   // una conexión que falla no corta a las demás
  }
  return json({ connections: ((list as Json[]) || []).length, ok, failed });
});
