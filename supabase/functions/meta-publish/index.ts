// Edge Function meta-publish: publicación directa en Instagram / Facebook y creación de campañas en Meta Ads (Fase 4).
//
// POST { action, ... } con el JWT de la persona (verify_jwt = true).
// Requiere permiso `contenidos:manage`, una conexión `meta_ads` activa con scopes de escritura (META_ENABLE_PUBLISH=true tras App Review)
// y registra cada ejecución en public.publish_job.
//
// Acciones:
//   reconcile       { client_id, job_id, confirmed: true, outcome: 'verified' | 'absent', external_id? }
//   list_targets     { client_id, connection_id }
//   publish_social   { client_id, content_item_id?, connection_id, target, caption, media_url?, page_id?, ig_user_id? }
//   Las campañas requieren además META_ENABLE_CAMPAIGNS=true.
//   create_campaign  { client_id, content_item_id?, connection_id, ad_account_id, campaign_name, objective, daily_budget_cents, currency, destination_url, cta, initial_status? }
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { dispatchPublish, reconcilePublish } from './dispatch.js';
import { decrypt } from '../connections/crypto.js';
import { endpointError } from '../connections/connections.js';
import { appSecretProof, metaApi, metaFailure } from '../connections/meta-ads.js';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const META_ENTITY_ID = /^\d{1,30}$/;
const ALLOWED_OBJECTIVES = new Set([
  'OUTCOME_LEADS', 'OUTCOME_SALES', 'OUTCOME_TRAFFIC',
  'OUTCOME_ENGAGEMENT', 'OUTCOME_AWARENESS', 'OUTCOME_APP_PROMOTION',
]);
const HIGH_DENOM_CURRENCIES = new Set(['ARS', 'CLP', 'COP', 'PYG', 'UYU', 'MXN']);
type Json = Record<string, any>;

function maxDailyBudgetFor(currency: string): number {
  const custom = Number(Deno.env.get('META_MAX_DAILY_BUDGET_CENTS'));
  if (Number.isFinite(custom) && custom >= 100) return Math.floor(custom);
  return HIGH_DENOM_CURRENCIES.has(currency) ? 500_000_00 : 5_000_00;
}

async function graphPost(baseUrl: string, path: string, params: Record<string, string>, token: string, appSecret: string) {
  const form = new URLSearchParams(params);
  form.set('appsecret_proof', await appSecretProof(token, appSecret));
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(20000),
  }).catch(() => { throw new Error('No se pudo confirmar la comunicación con Meta.'); });
  let body: Json = {};
  try { body = await res.json(); } catch { /* noop */ }
  if (!res.ok || body?.error) {
    // Solo una negativa explícita y no transitoria permite habilitar un nuevo intento.
    const rejected = Boolean(body?.error && !body.error.is_transient && [400, 401, 403, 404, 422].includes(res.status));
    throw Object.assign(metaFailure(res.status, body?.error), { rejected });
  }
  return body;
}

async function graphGet(baseUrl: string, path: string, params: Record<string, string>, token: string, appSecret: string) {
  const qs = new URLSearchParams(params);
  qs.set('appsecret_proof', await appSecretProof(token, appSecret));
  const res = await fetch(`${baseUrl}${path}?${qs.toString()}`, {
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  }).catch(() => { throw new Error('No se pudo consultar a Meta. Probá de nuevo.'); });
  let body: Json = {};
  try { body = await res.json(); } catch { /* noop */ }
  if (!res.ok || body?.error) throw metaFailure(res.status, body?.error);
  return body;
}

// No seguir paging.next. La URL de Meta puede contener credenciales. Solo
// reutilizamos el cursor sobre la misma ruta y reconstruimos la prueba.
async function graphList(base: string, path: string, fields: string, token: string, secret: string) {
  const rows: Json[] = [], cursors = new Set<string>();
  let after = '';
  for (let page = 0; page < 10; page++) {
    const result = await graphGet(base, path, { fields, limit: '100', ...(after ? { after } : {}) }, token, secret);
    if (!Array.isArray(result?.data)) throw new Error('Meta devolvió una lista inválida. Volvé a consultar la conexión.');
    rows.push(...result.data);
    if (!result.paging?.next) return rows;
    after = result.paging.cursors?.after;
    if (typeof after !== 'string' || !after || cursors.has(after)) break;
    cursors.add(after);
  }
  throw new Error('No se pudo completar la lista de Meta. Revisá las páginas autorizadas y volvé a intentar.');
}

type PageTarget = { id: string; name: string; accessToken: string };
type InstagramTarget = { id: string; name: string; username: string; page_id: string; accessToken: string };
const CREATE_TASKS = new Set(['CREATE_CONTENT', 'PROFILE_PLUS_CREATE_CONTENT', 'PROFILE_PLUS_FULL_CONTROL']);

// Facebook Login entrega un acceso de usuario. Pedimos a Meta las páginas que
// ese usuario puede administrar y el acceso de cada página. La vista y el
// envío usan la misma verificación, sin confiar en una elección anterior.
async function socialTargets(base: string, token: string, secret: string, mapped: Map<string, string | null>, clientId: string) {
  const permissions = await graphList(base, '/me/permissions', 'permission,status', token, secret);
  const granted = new Set(permissions.filter(p => p.status === 'granted').map(p => p.permission));
  const facebook = granted.has('pages_manage_posts');
  const instagram = granted.has('instagram_basic') && granted.has('instagram_content_publish');
  if (!granted.has('pages_show_list') || !granted.has('pages_read_engagement') || (!facebook && !instagram)) {
    throw new Error('Faltan permisos de publicación. Volvé a conectar Meta y autorizá las páginas que vas a usar.');
  }
  const fields = 'id,name,tasks,access_token' + (instagram ? ',instagram_business_account{id,username,name}' : '');
  const rows = await graphList(base, '/me/accounts', fields, token, secret);
  const pages = new Map<string, PageTarget>(), igAccounts = new Map<string, InstagramTarget>();
  const available = (kind: 'page' | 'ig', id: string) => [id, `${kind}_${id}`, `${kind}:${id}`]
    .every(key => !mapped.has(key) || mapped.get(key) === clientId);
  for (const row of rows) {
    const id = String(row?.id || '');
    if (!META_ENTITY_ID.test(id) || !available('page', id)) continue;
    if (!Array.isArray(row.tasks) || !row.tasks.some((task: string) => CREATE_TASKS.has(task))) continue;
    if (typeof row.access_token !== 'string' || !row.access_token.trim()) continue;
    const accessToken = row.access_token, name = String(row.name || id);
    if (facebook) pages.set(id, { id, name, accessToken });
    const ig = row.instagram_business_account, igId = String(ig?.id || '');
    if (instagram && META_ENTITY_ID.test(igId) && available('ig', igId)) {
      igAccounts.set(igId, { id: igId, name: String(ig.name || name), username: String(ig.username || ''), page_id: id, accessToken });
    }
  }
  return { pages, igAccounts };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  const url = Deno.env.get('SUPABASE_URL');
  const anon = Deno.env.get('SUPABASE_ANON_KEY');
  const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const secret = Deno.env.get('CONNECTIONS_SECRET_KEY');
  const metaSecret = Deno.env.get('META_APP_SECRET');
  const metaVersion = Deno.env.get('META_API_VERSION');
  if (!url || !anon || !service) return json({ error: 'El servidor no está configurado.' }, 500);

  const authH = req.headers.get('Authorization');
  if (!authH) return json({ error: 'No autorizado.' }, 401);
  const caller = createClient(url, anon, { global: { headers: { Authorization: authH } }, auth: { persistSession: false } });
  const { data: ctx, error: ctxError } = await caller.rpc('current_context');
  if (ctxError) return json({ error: ctxError.message }, 403);
  const tenant: string | undefined = ctx?.member?.tenant_id;
  const memberId: string | undefined = ctx?.member?.id;
  const perms: string[] = ctx?.permissions ?? [];
  if (!tenant || !memberId) return json({ error: 'No autorizado.' }, 401);
  if (!perms.includes('contenidos:manage')) return json({ error: 'No tenés permiso para publicar contenidos ni crear campañas.' }, 403);

  let body: Json;
  try { body = await req.json(); } catch { return json({ error: 'El cuerpo no es un JSON válido.' }, 400); }
  const action = String(body.action || '');
  const clientId = String(body.client_id || '');
  const connectionId = String(body.connection_id || '');
  if (!['list_targets', 'publish_social', 'create_campaign', 'reconcile'].includes(action)) return json({ error: 'Acción desconocida.' }, 400);
  if (!UUID.test(clientId)) return json({ error: 'Falta elegir el cliente.' }, 400);
  if (action !== 'reconcile' && !UUID.test(connectionId)) return json({ error: 'Elegí una conexión de Meta activa.' }, 400);

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const scope = { p_tenant: tenant, p_member: memberId, p_client: clientId };
  // La conciliación es local. Debe seguir disponible aunque se haya desconectado Meta.
  if (action === 'reconcile') {
    if (!UUID.test(body.job_id)) return json({ error: 'Elegí un envío del historial.' }, 400);
    try { return json(await reconcilePublish(admin, scope, body)); }
    catch (e) { return json({ error: (e as Error).message }, 409); }
  }
  if (!secret) return json({ error: 'El servidor no está configurado.' }, 500);
  const { data: got, error: connErr } = await admin.rpc('connection_service', {
    p_action: 'get',
    p_tenant: tenant,
    p_args: { connection_id: connectionId },
  });
  if (connErr || !got?.token_enc || got?.connection?.provider !== 'meta_ads') {
    return json({ error: 'La conexión de Meta no existe o necesita volver a iniciar sesión.' }, 409);
  }

  // Verificar que el cliente pertenezca al tenant y no sea el cliente interno (usando userClient)
  const { data: clientRow, error: clErr } = await caller
    .from('client')
    .select('id, is_internal')
    .eq('tenant_id', tenant)
    .eq('id', clientId)
    .maybeSingle();
  if (clErr || !clientRow || clientRow.is_internal) {
    return json({ error: 'El cliente no existe o no tenés acceso.' }, 404);
  }

  // Cuentas asignadas en public.connection_account para verificar pertenencia a (tenant_id, client_id)
  const { data: connAccounts, error: accErr } = await admin
    .from('connection_account')
    .select('external_id, client_id')
    .eq('tenant_id', tenant)
    .eq('connection_id', connectionId);
  if (accErr) return json({ error: 'No se pudieron verificar las cuentas asignadas a la conexión.' }, 500);
  const accountByExtId = new Map<string, string | null>(
    (connAccounts || []).map((a: Json) => [String(a.external_id), a.client_id ? String(a.client_id) : null]),
  );

  const rawContentItemId = body.content_item_id == null ? '' : String(body.content_item_id).trim();
  if (rawContentItemId && !UUID.test(rawContentItemId)) {
    return json({ error: 'El identificador de la pieza de contenido no es válido.' }, 400);
  }
  const contentItemId = rawContentItemId || null;

  // Si se vincula una pieza del calendario, validar con userClient que pertenezca a (tenant_id, client_id)
  if (contentItemId) {
    const { data: itemData, error: itemErr } = await caller
      .from('content_item')
      .select('id, tenant_id, client_id, status')
      .eq('tenant_id', tenant)
      .eq('client_id', clientId)
      .eq('id', contentItemId)
      .maybeSingle();
    if (itemErr || !itemData) {
      return json({ error: 'La pieza de contenido no existe o no pertenece a este cliente.' }, 404);
    }
    // La reserva SQL comprueba el estado bajo bloqueo y admite leer un envío ya confirmado.
  }

  if (Deno.env.get('META_ENABLE_PUBLISH') !== 'true' || !metaSecret) {
    return json({
      error: 'La publicación directa en Meta todavía no está habilitada en este servidor: falta aprobar los permisos de escritura en Meta App Review y activar META_ENABLE_PUBLISH=true.',
    }, 409);
  }

  const campaignsEnabled = Deno.env.get('META_ENABLE_CAMPAIGNS') === 'true';
  if (action === 'create_campaign' && !campaignsEnabled) {
    return json({ error: 'La creación de campañas de Meta Ads está desactivada.' }, 403);
  }
  const apiBase = metaApi(metaVersion);
  let token: string;
  try { token = await decrypt(got.token_enc, secret); }
  catch { return json({ error: 'Volvé a conectar Meta para renovar el acceso.' }, 409); }
  const targets = () => socialTargets(apiBase, token, metaSecret, accountByExtId, clientId);
  try {
    if (action === 'list_targets') {
      const { pages, igAccounts } = await targets();
      // Lista explícita de campos públicos. Nunca enviar credenciales ni el objeto de Graph al cliente.
      return json({
        pages: [...pages.values()].map(({ id, name }) => ({ id, name })),
        ig_accounts: [...igAccounts.values()].map(({ id, name, username, page_id }) => ({ id, name, username, page_id })),
        campaigns_enabled: campaignsEnabled,
      });
    }
    if (action === 'publish_social') {
      const target = String(body.target || 'instagram_post');
      if (!['instagram_post', 'instagram_carousel', 'instagram_story', 'instagram_reel', 'facebook_post'].includes(target)) {
        return json({ error: 'Destino de publicación inválido.' }, 400);
      }
      const caption = String(body.caption || '').trim();
      if (target !== 'instagram_story' && !caption) return json({ error: 'Escribí el texto de la publicación.' }, 400);
      if (caption.length > 2200) return json({ error: 'El texto admite hasta 2200 caracteres.' }, 400);
      const mediaUrl = String(body.media_url || '').trim();
      const rawMediaList: string[] = Array.isArray(body.media_urls)
        ? body.media_urls.map((u: unknown) => String(u || '').trim()).filter(Boolean).slice(0, 10)
        : [];
      if (mediaUrl && endpointError(mediaUrl)) {
        return json({ error: 'El link del archivo multimedia tiene que ser una URL pública https://.' }, 400);
      }
      for (const u of rawMediaList) {
        if (endpointError(u)) return json({ error: 'Todos los archivos multimedia tienen que usar URLs públicas https://.' }, 400);
      }
      const mediaUrls = rawMediaList;

      const request = { p_item: contentItemId, p_connection: connectionId, p_target: target };
      if (target === 'facebook_post') {
        const pageId = String(body.page_id || '').trim();
        if (!META_ENTITY_ID.test(pageId)) return json({ error: 'Elegí un ID de página de Facebook válido.' }, 400);
        const page = (await targets()).pages.get(pageId);
        if (!page) return json({ error: 'Esta conexión no permite publicar en esa página para este cliente. Revisá los permisos de Meta.' }, 403);
        const params: Record<string, string> = { message: caption };
        if (mediaUrl) params.link = mediaUrl;
        return json(await dispatchPublish(admin, scope, {
          ...request, p_payload: { page_id: pageId, caption, media_url: mediaUrl || null },
        }, {
          send: () => graphPost(apiBase, `/${pageId}/feed`, params, page.accessToken, metaSecret),
          link: (id: string) => `https://www.facebook.com/${id}`,
        }));
      }

      const igUserId = String(body.ig_user_id || '').trim();
      if (!META_ENTITY_ID.test(igUserId)) return json({ error: 'Elegí un ID de cuenta de Instagram Business válido.' }, 400);
      const optPageId = String(body.page_id || '').trim();
      const singleMedia = mediaUrls[0] || mediaUrl;
      if (!singleMedia) return json({ error: 'Instagram requiere una URL https:// de imagen o video para publicar.' }, 400);
      const ig = (await targets()).igAccounts.get(igUserId);
      if (!ig || (optPageId && ig.page_id !== optPageId)) {
        return json({ error: 'Revisá la cuenta de Instagram y su página vinculada. Este destino no está autorizado para el cliente.' }, 403);
      }
      const post = (path: string, params: Record<string, string>) => graphPost(apiBase, path, params, ig.accessToken, metaSecret);
      const carousel = target === 'instagram_carousel' && mediaUrls.length >= 2;
      const container = async (params: Record<string, string>) => {
        const created = await post(`/${igUserId}/media`, params);
        if (!META_ENTITY_ID.test(String(created?.id || ''))) throw new Error('Meta no pudo preparar el archivo.');
        return String(created.id);
      };
      return json(await dispatchPublish(admin, scope, {
        ...request, p_payload: { ig_user_id: igUserId, caption: target === 'instagram_story' ? '' : caption,
          media_url: singleMedia, ...(carousel ? { media_urls: mediaUrls } : {}) },
      }, {
        prepare: async () => {
          if (carousel) {
            const children = await Promise.all(mediaUrls.map(u => container({ image_url: u, is_carousel_item: 'true' })));
            return container({ media_type: 'CAROUSEL', children: children.join(','), caption });
          }
          if (target === 'instagram_reel') return container({ media_type: 'REELS', video_url: singleMedia, caption });
          if (target === 'instagram_story') return container({ media_type: 'STORIES', image_url: singleMedia });
          return container({ image_url: singleMedia, caption });
        },
        send: (creation_id: string) => post(`/${igUserId}/media_publish`, { creation_id }),
        link: async (id: string) => {
          const info = await graphGet(apiBase, `/${id}`, { fields: 'permalink' }, ig.accessToken, metaSecret);
          const link = new URL(info.permalink);
          return link.protocol === 'https:' && /(^|\.)instagram\.com$/.test(link.hostname) ? link.origin + link.pathname : null;
        },
      }));
    }

    // create_campaign
    const adAccountId = String(body.ad_account_id || '').trim();
    if (!/^act_\d{1,20}$/.test(adAccountId)) return json({ error: 'Elegí una cuenta publicitaria de Meta válida (act_…).' }, 400);
    if (!accountByExtId.has(adAccountId) || accountByExtId.get(adAccountId) !== clientId) {
      return json({ error: 'La cuenta publicitaria seleccionada no está asignada a este cliente en Conexiones.' }, 403);
    }

    const name = String(body.campaign_name || '').trim();
    if (!name || name.length > 160) return json({ error: 'Escribí el nombre de la campaña (hasta 160 caracteres).' }, 400);
    const objective = String(body.objective || 'OUTCOME_LEADS');
    if (!ALLOWED_OBJECTIVES.has(objective)) return json({ error: 'Objetivo de campaña inválido.' }, 400);

    const currency = /^[A-Z]{3}$/.test(String(body.currency || 'USD').toUpperCase())
      ? String(body.currency || 'USD').toUpperCase()
      : 'USD';
    const rawBudget = Number(body.daily_budget_cents);
    if (!Number.isFinite(rawBudget)) return json({ error: 'El presupuesto diario no es válido.' }, 400);
    const dailyBudgetCents = Math.round(rawBudget);
    const maxBudgetCents = maxDailyBudgetFor(currency);
    if (dailyBudgetCents < 100) return json({ error: 'El presupuesto diario tiene que ser mayor a 1.' }, 400);
    if (dailyBudgetCents > maxBudgetCents) {
      return json({ error: `El presupuesto diario supera el tope de seguridad permitido (${(maxBudgetCents / 100).toLocaleString('es-AR')} ${currency}).` }, 400);
    }

    const destUrl = body.destination_url ? String(body.destination_url).trim() : '';
    if (destUrl && endpointError(destUrl)) {
      return json({ error: 'La URL de destino tiene que ser pública y empezar con https://.' }, 400);
    }

    const initialStatus = body.initial_status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED';
    const canActivateSpend = perms.includes('agencia:manage') || perms.includes('gastos:manage') || perms.includes('proyectos:manage');
    if (initialStatus === 'ACTIVE' && !canActivateSpend) {
      return json({ error: 'No tenés permiso para activar campañas con gasto inmediato. Creala en pausa para revisión.' }, 403);
    }

    return json(await dispatchPublish(admin, scope, {
      p_connection: connectionId, p_item: contentItemId, p_target: 'meta_ad_campaign',
      p_payload: {
        ad_account_id: adAccountId, campaign_name: name, objective, daily_budget_cents: dailyBudgetCents,
        currency, destination_url: destUrl || null,
        cta: String(body.cta || 'LEARN_MORE').slice(0, 40), initial_status: initialStatus,
      },
    }, {
      send: () => graphPost(apiBase, `/${adAccountId}/campaigns`, {
        name, objective, status: initialStatus, special_ad_categories: '[]', daily_budget: String(dailyBudgetCents),
      }, token, metaSecret),
      link: (id: string) => `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${adAccountId.slice(4)}&selected_campaign_ids=${id}`,
    }));
  } catch (e) {
    return json({ error: (e as Error).message || 'No se pudo verificar el envío a Meta.' }, 409);
  }
});
