// Edge Function meta-publish: publicación directa en Instagram / Facebook y creación de campañas en Meta Ads (Fase 4).
//
// POST { action, ... } con el JWT de la persona (verify_jwt = true).
// Requiere permiso `contenidos:manage`, una conexión `meta_ads` activa con scopes de escritura (META_ENABLE_PUBLISH=true tras App Review)
// y registra cada ejecución en public.publish_job.
//
// Acciones:
//   publish_social   { client_id, content_item_id?, connection_id, target, caption, media_url?, page_id?, ig_user_id? }
//   create_campaign  { client_id, content_item_id?, connection_id, ad_account_id, campaign_name, objective, daily_budget_cents, currency, destination_url, cta, initial_status? }
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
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
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    signal: AbortSignal.timeout(20000),
  });
  let body: Json = {};
  try { body = await res.json(); } catch { /* noop */ }
  if (!res.ok || body?.error) throw metaFailure(res.status, body?.error);
  return body;
}

async function graphGet(baseUrl: string, path: string, params: Record<string, string>, token: string, appSecret?: string | null) {
  const qs = new URLSearchParams(params);
  if (appSecret) qs.set('appsecret_proof', await appSecretProof(token, appSecret));
  const res = await fetch(`${baseUrl}${path}?${qs.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  let body: Json = {};
  try { body = await res.json(); } catch { /* noop */ }
  if (!res.ok || body?.error) throw metaFailure(res.status, body?.error);
  return body;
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
  if (!url || !anon || !service || !secret) return json({ error: 'El servidor no está configurado.' }, 500);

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
  if (!['list_targets', 'publish_social', 'create_campaign'].includes(action)) return json({ error: 'Acción desconocida.' }, 400);
  if (action !== 'list_targets' && !UUID.test(clientId)) return json({ error: 'Falta elegir el cliente.' }, 400);
  if (!UUID.test(connectionId)) return json({ error: 'Elegí una conexión de Meta activa.' }, 400);

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: got, error: connErr } = await admin.rpc('connection_service', {
    p_action: 'get',
    p_tenant: tenant,
    p_args: { connection_id: connectionId },
  });
  if (connErr || !got?.token_enc || got?.connection?.provider !== 'meta_ads') {
    return json({ error: 'La conexión de Meta no existe o necesita volver a iniciar sesión.' }, 409);
  }

  const token = await decrypt(got.token_enc, secret);
  const apiBase = metaApi(metaVersion);

  if (action === 'list_targets') {
    try {
      const out = await graphGet(
        apiBase,
        '/me/accounts',
        { fields: 'id,name,instagram_business_account{id,username,name}', limit: '50' },
        token,
        metaSecret,
      );
      const rawPages: Json[] = Array.isArray(out?.data) ? out.data : [];
      const pages = rawPages
        .filter(p => p?.id)
        .map(p => ({ id: String(p.id), name: String(p.name || p.id) }));
      const ig_accounts = rawPages
        .filter(p => p?.instagram_business_account?.id)
        .map(p => ({
          id: String(p.instagram_business_account.id),
          username: String(p.instagram_business_account.username || ''),
          name: String(p.instagram_business_account.name || p.name || ''),
          page_id: String(p.id),
        }));
      return json({ pages, ig_accounts });
    } catch {
      // Si el token solo tiene permisos de Ads y no de Pages/IG, devolvemos listas vacías para permitir carga manual
      return json({ pages: [], ig_accounts: [] });
    }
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
  let contentItemRow: Json | null = null;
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
    contentItemRow = itemData;
    if (action === 'publish_social' && !['approved', 'scheduled'].includes(String(itemData.status))) {
      return json({ error: 'Solo se pueden publicar piezas aprobadas o programadas.' }, 409);
    }
  }

  if (Deno.env.get('META_ENABLE_PUBLISH') !== 'true' || !metaSecret) {
    return json({
      error: 'La publicación directa en Meta todavía no está habilitada en este servidor: falta aprobar los permisos de escritura en Meta App Review y activar META_ENABLE_PUBLISH=true.',
    }, 409);
  }

  try {
    if (action === 'publish_social') {
      const target = String(body.target || 'instagram_post');
      if (!['instagram_post', 'instagram_carousel', 'instagram_story', 'instagram_reel', 'facebook_post'].includes(target)) {
        return json({ error: 'Destino de publicación inválido.' }, 400);
      }
      const caption = String(body.caption || '').trim();
      if (target !== 'instagram_story' && !caption) return json({ error: 'Escribí el texto de la publicación.' }, 400);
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

      const checkMappedTarget = (candidates: string[], label: string) => {
        for (const ext of candidates) {
          if (!ext) continue;
          if (accountByExtId.has(ext) && accountByExtId.get(ext) !== clientId) {
            return `Esa ${label} está asignada a otro cliente en Conexiones.`;
          }
        }
        return '';
      };

      let externalId = '';
      let externalUrl = '';
      if (target === 'facebook_post') {
        const pageId = String(body.page_id || '').trim();
        if (!META_ENTITY_ID.test(pageId)) return json({ error: 'Elegí un ID de página de Facebook válido.' }, 400);
        const mapErr = checkMappedTarget([pageId, `page_${pageId}`, `page:${pageId}`], 'página de Facebook');
        if (mapErr) return json({ error: mapErr }, 403);
        const params: Record<string, string> = { message: caption };
        if (mediaUrl) params.link = mediaUrl;
        const out = await graphPost(apiBase, `/${encodeURIComponent(pageId)}/feed`, params, token, metaSecret);
        externalId = String(out.id || '');
        externalUrl = externalId ? `https://www.facebook.com/${externalId}` : '';
      } else {
        const igUserId = String(body.ig_user_id || '').trim();
        if (!META_ENTITY_ID.test(igUserId)) return json({ error: 'Elegí un ID de cuenta de Instagram Business válido.' }, 400);
        const optPageId = String(body.page_id || '').trim();
        const mapErr = checkMappedTarget(
          [igUserId, `ig_${igUserId}`, `ig:${igUserId}`, ...(optPageId ? [optPageId, `page_${optPageId}`, `page:${optPageId}`] : [])],
          'cuenta de Instagram',
        );
        if (mapErr) return json({ error: mapErr }, 403);

        if (target === 'instagram_carousel' && mediaUrls.length >= 2) {
          const childContainers = await Promise.all(mediaUrls.map(u =>
            graphPost(apiBase, `/${encodeURIComponent(igUserId)}/media`, { image_url: u, is_carousel_item: 'true' }, token, metaSecret),
          ));
          const childIds = childContainers.map(c => String(c.id || '')).filter(Boolean);
          if (childIds.length < 2) throw new Error('Meta no pudo crear las láminas del carrusel.');
          const parentContainer = await graphPost(
            apiBase,
            `/${encodeURIComponent(igUserId)}/media`,
            { media_type: 'CAROUSEL', children: childIds.join(','), caption },
            token,
            metaSecret,
          );
          const published = await graphPost(apiBase, `/${encodeURIComponent(igUserId)}/media_publish`, { creation_id: String(parentContainer.id) }, token, metaSecret);
          externalId = String(published.id || '');
        } else {
          const singleMedia = mediaUrls[0] || mediaUrl;
          if (!singleMedia) return json({ error: 'Instagram requiere una URL https:// de imagen o video para publicar.' }, 400);
          const createParams: Record<string, string> = target === 'instagram_reel'
            ? { media_type: 'REELS', video_url: singleMedia, caption }
            : target === 'instagram_story'
              ? { media_type: 'STORIES', image_url: singleMedia }
              : { image_url: singleMedia, caption };
          const container = await graphPost(apiBase, `/${encodeURIComponent(igUserId)}/media`, createParams, token, metaSecret);
          const published = await graphPost(apiBase, `/${encodeURIComponent(igUserId)}/media_publish`, { creation_id: String(container.id) }, token, metaSecret);
          externalId = String(published.id || '');
        }
        if (externalId) {
          try {
            const info = await graphGet(apiBase, `/${encodeURIComponent(externalId)}`, { fields: 'permalink' }, token, metaSecret);
            externalUrl = typeof info?.permalink === 'string' && info.permalink.startsWith('https://') ? info.permalink : 'https://www.instagram.com/';
          } catch {
            externalUrl = 'https://www.instagram.com/';
          }
        }
      }

      const { data: job, error: jobErr } = await admin.from('publish_job').insert({
        tenant_id: tenant, client_id: clientId, content_item_id: contentItemId, connection_id: connectionId,
        target, status: 'published', external_id: externalId || null, external_url: externalUrl || null,
        payload: { caption: caption.slice(0, 500), media_url: mediaUrl || mediaUrls[0] || null, ...(mediaUrls.length ? { media_urls: mediaUrls } : {}) },
        created_by: memberId, published_at: new Date().toISOString(),
      }).select('*').single();
      if (jobErr) throw new Error(jobErr.message);

      if (contentItemId && contentItemRow) {
        const { error: statusErr } = await caller.rpc('set_content_status', {
          p_item_id: contentItemId,
          p_status: 'published',
        });
        if (statusErr) throw new Error(statusErr.message);
        if (externalUrl) {
          const { error: urlErr } = await caller
            .from('content_item')
            .update({ published_url: externalUrl })
            .eq('tenant_id', tenant)
            .eq('client_id', clientId)
            .eq('id', contentItemId);
          if (urlErr) throw new Error(urlErr.message);
        }
      }
      return json({ job });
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

    const out = await graphPost(apiBase, `/${adAccountId}/campaigns`, {
      name,
      objective,
      status: initialStatus,
      special_ad_categories: '[]',
      daily_budget: String(dailyBudgetCents),
    }, token, metaSecret);

    const externalId = String(out.id || '');
    const actNum = adAccountId.replace(/^act_/, '');
    const externalUrl = externalId ? `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${actNum}&selected_campaign_ids=${externalId}` : '';

    const { data: job, error: jobErr } = await admin.from('publish_job').insert({
      tenant_id: tenant, client_id: clientId, content_item_id: contentItemId, connection_id: connectionId,
      target: 'meta_ad_campaign', status: initialStatus === 'ACTIVE' ? 'published' : 'paused',
      external_id: externalId || null, external_url: externalUrl || null,
      payload: {
        ad_account_id: adAccountId, campaign_name: name, objective, daily_budget_cents: dailyBudgetCents,
        currency, destination_url: destUrl || null,
        cta: String(body.cta || 'LEARN_MORE').slice(0, 40), initial_status: initialStatus,
      },
      created_by: memberId, published_at: initialStatus === 'ACTIVE' ? new Date().toISOString() : null,
    }).select('*').single();
    if (jobErr) throw new Error(jobErr.message);

    return json({ job });
  } catch (e) {
    const msg = (e as Error).message || 'No se pudo completar la publicación en Meta.';
    try {
      await admin.from('publish_job').insert({
        tenant_id: tenant, client_id: clientId, content_item_id: contentItemId, connection_id: connectionId,
        target: action === 'create_campaign' ? 'meta_ad_campaign' : String(body.target || 'instagram_post'),
        status: 'error', error: msg.slice(0, 1000), created_by: memberId,
      });
    } catch { /* noop */ }
    return json({ error: msg }, 400);
  }
});
