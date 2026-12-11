// Conector de Meta Ads (docs/DATA-MODEL.md → «Meta Ads»): reglas puras y cliente de la Graph API / Marketing API de Meta con la red inyectada.
// Usa las orquestaciones de search-console.js (refreshSites / syncConnection) con su propio «driver».
// Copias idénticas en las Edge Functions `connections` y `connections-hook`. Tests: tests/meta-ads.test.mjs.
//
// Flujo: la agencia inicia sesión en Facebook (lectura de anuncios y, si se habilita, publicación orgánica) → Growthfy cambia el código por un acceso de larga duración
// (unos 60 días; Meta no entrega refresh token) y lo guarda CIFRADO → lista las cuentas publicitarias → la agencia asigna cada una a un cliente →
// se guardan por mes inversión, impresiones, clics en el enlace, leads, compras y su valor en kpi_snapshot (canal `meta`, source `meta_ads`).
// Nunca pisa un mes cargado a mano. Cuando el acceso está por vencer, la sincronización diaria intenta renovarlo; si no puede, hay que volver a conectar.
import { GoogleError } from './search-console.js';

export const META_SCOPES = ['ads_read'];
/** La publicación orgánica y la creación de campañas se habilitan por separado. */
export const META_PUBLISH_SCOPES = [...META_SCOPES, 'pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'instagram_basic', 'instagram_content_publish'];
/** Versión de la Graph API. Meta retira cada versión a los dos años aprox.: se cambia con META_API_VERSION. */
export const META_API_VERSION = 'v27.0';
const versionOf = v => (/^v\d{1,3}\.\d$/.test(String(v ?? '')) ? v : META_API_VERSION);
export const metaApi = version => 'https://graph.facebook.com/' + versionOf(version);
/** Días antes del vencimiento desde los que se intenta renovar el acceso. */
export const RENEW_DAYS = 30;
export const META_REAUTH_TEXT = 'Meta ya no reconoce el acceso de esta conexión (vence cada 60 días aprox.). Volvé a conectar la cuenta.';

// ---------------------------------------------------------------- inicio de sesión
/** Dirección de Facebook donde la persona autoriza. Sin PKCE (el flujo manual de Facebook no lo tiene): protegen el `state` de un solo uso y el secreto de la app. */
export function metaAuthUrl({ appId, redirectUri, state, version, write = false, campaigns = false }) {
  const scopes = write ? [...META_PUBLISH_SCOPES] : [...META_SCOPES];
  if (write && campaigns) scopes.push('ads_management');
  return `https://www.facebook.com/${versionOf(version)}/dialog/oauth?` + new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, state, response_type: 'code', scope: scopes.join(','), ...(write ? { auth_type: 'rerequest' } : {}) });
}
/** `expires_in` (segundos) → fecha ISO de vencimiento; null si Meta no dice cuándo vence. */
export function expiryOf(expiresIn, now = Date.now()) {
  const s = Number(expiresIn);
  return Number.isFinite(s) && s > 0 ? new Date(now + s * 1000).toISOString() : null;
}
/** HMAC-SHA256 del acceso con el secreto de la app, en hexadecimal: Meta lo recomienda para pedidos hechos desde un servidor. */
export async function appSecretProof(token, appSecret) {
  const enc = new TextEncoder(), key = await crypto.subtle.importKey('raw', enc.encode(appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(token)))].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------- cuentas publicitarias
const ACT_RE = /^act_\d{1,20}$/;
export const isAdAccount = id => ACT_RE.test(String(id ?? ''));
/** Páginas de `/me/adaccounts` → cuentas de la conexión [{ external_id: 'act_123', name }]. Las cerradas lo dicen en el nombre (conservan su historial). */
export function adAccountsFrom(pages) {
  const out = new Map();
  for (const p of Array.isArray(pages) ? pages : [pages]) for (const a of Array.isArray(p?.data) ? p.data : []) {
    const id = String(a?.account_id ?? '').trim(), ext = 'act_' + id;
    if (!isAdAccount(ext) || out.has(ext)) continue;
    const label = String(a.name || '').trim(), closed = Number(a.account_status) === 101;
    out.set(ext, { external_id: ext, name: ((label ? label + ' · ' : 'Cuenta ') + id + (closed ? ' (cerrada)' : '')).slice(0, 80) });
  }
  return [...out.values()].sort((x, y) => x.name.localeCompare(y.name) || x.external_id.localeCompare(y.external_id)).slice(0, 200);
}

// ---------------------------------------------------------------- métricas
export const INSIGHT_FIELDS = ['spend', 'impressions', 'inline_link_clicks', 'actions', 'action_values', 'account_currency'];
// Meta informa la misma compra o el mismo lead bajo varios tipos de acción (el total y sus partes). Se toma UNO solo, el primero que venga de
// cada lista (del más abarcador al más específico), para no contar dos veces.
export const PURCHASE_TYPES = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'];
export const LEAD_TYPES = ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead'];
const num = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const pick = (list, types) => {
  const rows = Array.isArray(list) ? list : [];
  for (const t of types) { const hit = rows.find(r => r?.action_type === t); if (hit) return num(hit.value); }
  return 0;
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Parámetros de `/act_<id>/insights` para los totales de la cuenta en un rango (una fila). */
export function insightsParams(since, until) {
  if (!DATE_RE.test(since) || !DATE_RE.test(until)) throw new GoogleError('El rango de fechas no es válido.');
  return { level: 'account', fields: INSIGHT_FIELDS.join(','), time_range: JSON.stringify({ since, until }) };
}
/**
 * Respuesta de insights → { spend_cents, impressions, clicks, leads, conversions, revenue_cents, currency }.
 * `clicks` son los clics en el enlace (no «todos los clics», que suman reacciones y demás); `conversions` son las compras y `revenue_cents` su valor.
 * Sin filas (la cuenta no tuvo actividad) → ceros y `currency: null`.
 */
export function totalsFromInsights(json) {
  const r = Array.isArray(json?.data) && json.data[0] ? json.data[0] : null;
  if (!r) return { spend_cents: 0, impressions: 0, clicks: 0, leads: 0, conversions: 0, revenue_cents: 0, currency: null };
  const impressions = Math.round(num(r.impressions));
  return { spend_cents: Math.round(num(r.spend) * 100), impressions, clicks: Math.min(impressions, Math.round(num(r.inline_link_clicks))), leads: Math.round(pick(r.actions, LEAD_TYPES)),
    conversions: Math.round(pick(r.actions, PURCHASE_TYPES)), revenue_cents: Math.round(pick(r.action_values, PURCHASE_TYPES) * 100), currency: /^[A-Z]{3}$/.test(r.account_currency || '') ? r.account_currency : null };
}
/**
 * Suma por cliente y mes (un cliente puede tener varias cuentas). Cuentas en monedas distintas: la inversión y el valor quedan en null
 * (nunca se mezclan monedas). Una cuenta sin actividad en el mes no trae moneda y no cuenta para esa regla.
 */
export function mergeMeta(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = r.client_id + '|' + r.period;
    const x = m.get(k) || { client_id: r.client_id, period: r.period, spend_cents: 0, impressions: 0, clicks: 0, leads: 0, conversions: 0, revenue_cents: 0, currencies: new Set() };
    x.impressions += r.impressions; x.clicks += r.clicks; x.leads += r.leads; x.conversions += r.conversions; x.spend_cents += r.spend_cents || 0; x.revenue_cents += r.revenue_cents || 0;
    if (r.currency) x.currencies.add(r.currency);
    m.set(k, x);
  }
  return [...m.values()].map(({ currencies, ...x }) => (currencies.size > 1 ? { ...x, spend_cents: null, revenue_cents: null, currency: null } : { ...x, currency: [...currencies][0] ?? null }))
    .sort((a, b) => a.client_id.localeCompare(b.client_id) || a.period.localeCompare(b.period));
}

// ---------------------------------------------------------------- cliente de Meta (red inyectada)
/** Error para mostrar a partir del código de Meta (nunca su texto: puede traer datos de la cuenta y cambia sin aviso). */
export function metaFailure(status, error) {
  const code = Number(error?.code);
  if (code === 190 || code === 102 || status === 401) return new GoogleError(META_REAUTH_TEXT, { reauth: true });
  if (code === 10 || code === 200 || (code >= 200 && code <= 299) || status === 403) return new GoogleError('Meta no dio permiso para leer esos datos. Revisá que la persona que conectó siga teniendo acceso a la cuenta publicitaria.');
  if ([4, 17, 32, 613, 80000, 80004].includes(code) || status === 429) return new GoogleError('Meta pidió esperar: se hicieron demasiadas consultas. Probá de nuevo en un rato.');
  if (code === 100) return new GoogleError('Meta no encontró esa cuenta publicitaria o no aceptó la consulta.');
  if (status >= 500 || code === 1 || code === 2) return new GoogleError('Meta no respondió bien. Probá de nuevo más tarde.');
  return new GoogleError('Meta respondió con un error' + (Number.isFinite(code) ? ' (' + code + ')' : '') + '.');
}
export function createMetaClient({ fetch, appId, appSecret, version, timeoutMs = 15000, maxPages = 10 } = {}) {
  const api = metaApi(version);
  async function send(path, params, token) {
    const q = new URLSearchParams(params);
    if (token) q.set('appsecret_proof', await appSecretProof(token, appSecret));
    let res;
    try { res = await fetch(api + path + '?' + q, { headers: token ? { Authorization: 'Bearer ' + token } : {}, signal: AbortSignal.timeout(timeoutMs) }); }
    catch (e) { throw new GoogleError(e?.name === 'TimeoutError' ? 'Meta no respondió a tiempo.' : 'No se pudo llegar a Meta. Probá de nuevo en unos minutos.'); }
    let body = null; try { body = await res.json(); } catch { /* sin cuerpo JSON */ }
    if (!res.ok || body?.error) throw metaFailure(res.status, body?.error);
    return body || {};
  }
  /** Acceso corto o largo → acceso de larga duración { token, expiresAt }. */
  async function extend(token) {
    const t = await send('/oauth/access_token', { grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: token });
    if (!t.access_token) throw new GoogleError('Meta no entregó el acceso. Probá conectar de nuevo.');
    return { token: t.access_token, expiresAt: expiryOf(t.expires_in) };
  }
  return {
    extend,
    /** Código de autorización → { token, expiresAt, label } (label: el nombre de la persona; Meta no da el email sin pedir otro permiso). */
    async exchange(code, redirectUri) {
      const short = await send('/oauth/access_token', { client_id: appId, redirect_uri: redirectUri, client_secret: appSecret, code });
      if (!short.access_token) throw new GoogleError('Meta no entregó el acceso. Probá conectar de nuevo.');
      const long = await extend(short.access_token);
      let label = ''; try { label = String((await send('/me', { fields: 'id,name' }, long.token)).name || '').slice(0, 120); } catch { /* sin nombre: la conexión queda sin etiqueta */ }
      return { ...long, label };
    },
    /** El acceso guardado ya es el que se usa (Meta no tiene refresh token). */
    async accessToken(stored) { return stored; },
    async metaAccounts(token) {
      const pages = []; let after = '';
      for (let i = 0; i < maxPages; i++) {
        const page = await send('/me/adaccounts', { fields: 'account_id,name,currency,account_status', limit: '200', ...(after ? { after } : {}) }, token);
        pages.push(page);
        after = page?.paging?.next && typeof page.paging?.cursors?.after === 'string' ? page.paging.cursors.after : '';
        if (!after) break;
      }
      return adAccountsFrom(pages);
    },
    async metaTotals(token, externalId, since, until) {
      if (!isAdAccount(externalId)) throw new GoogleError('La cuenta publicitaria no es válida.');
      return totalsFromInsights(await send('/' + externalId + '/insights', insightsParams(since, until), token));
    },
  };
}

export const META_DRIVER = {
  brand: 'Meta', noun: ['cuenta publicitaria', 'cuentas publicitarias'],
  list: (meta, access) => meta.metaAccounts(access),
  read: (meta, access, account, range) => meta.metaTotals(access, account.external_id, range.startDate, range.endDate),
  merge: rows => mergeMeta(rows),
};
/**
 * Si el acceso vence dentro de RENEW_DAYS, intenta cambiarlo por uno nuevo y lo guarda cifrado. Devuelve true si lo renovó.
 * Nunca falla: si Meta no lo renueva, la conexión sigue con el acceso que tiene hasta que venza.
 */
export async function renewAccess({ svc, decrypt, encrypt, meta }, now = Date.now()) {
  try {
    const got = await svc('get', {}), exp = Date.parse(got?.connection?.secret_expires_at || '');
    if (!got?.token_enc || !Number.isFinite(exp) || exp <= now || exp - now > RENEW_DAYS * 86400000) return false;
    const next = await meta.extend(await decrypt(got.token_enc)), nextExp = Date.parse(next.expiresAt || '');
    if (!Number.isFinite(nextExp) || nextExp <= exp) return false;
    await svc('renew_secret', { token_enc: await encrypt(next.token), expires_at: next.expiresAt });
    return true;
  } catch { return false; }
}
