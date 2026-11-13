// Conector de Google Ads (docs/DATA-MODEL.md → «Google Ads»): reglas puras y cliente de la API de Google Ads con la red inyectada.
// Se apoya en search-console.js (mismo inicio de sesión con Google y mismas orquestaciones) y suma lo propio de Google Ads.
// Copias idénticas en las Edge Functions `connections` y `connections-hook`. Tests: tests/google-ads.test.mjs.
//
// Qué trae: de cada cuenta publicitaria asignada a un cliente, por mes, inversión, impresiones, clics, conversiones y valor de conversión.
// Se guardan en kpi_snapshot con el canal `google` y `source = 'google_ads'`. Nunca pisa un mes cargado a mano.
//
// La API (REST, sin librería): desde septiembre de 2026 no lleva developer token; el nivel de acceso es del proyecto de Google Cloud.
// El permiso `adwords` es el único que existe (no hay uno de solo lectura): Growthfy solo hace consultas (`googleAds:search`).
import { GoogleError, REAUTH_TEXT, googleSend } from './search-console.js';

export const ADS_SCOPES = ['https://www.googleapis.com/auth/adwords', 'openid', 'email'];
/** Versión de la API. Google retira cada versión al año de publicarla (v26: noviembre de 2027): se cambia con GOOGLE_ADS_API_VERSION. */
export const ADS_API_VERSION = 'v26';
export const adsApi = version => 'https://googleads.googleapis.com/' + (/^v\d{1,3}$/.test(String(version ?? '')) ? version : ADS_API_VERSION);

// ---------------------------------------------------------------- cuentas
// external_id de una cuenta: su id de cliente («1234567890») o, si se llega a ella a través de una cuenta administradora, «1234567890@9998887776»
// (cuenta@administradora): la API pide nombrar a la administradora en cada consulta (login-customer-id).
const ACCOUNT_RE = /^(\d{1,12})(?:@(\d{1,12}))?$/;
/** «1234567890@9998887776» → { customer, login }; null si no es un identificador de cuenta de Google Ads. */
export function parseAccount(externalId) {
  const m = String(externalId ?? '').match(ACCOUNT_RE);
  return m ? { customer: m[1], login: m[2] || null } : null;
}
/** «1234567890» → «123-456-7890» (como lo muestra Google Ads). */
export const formatCustomerId = id => { const s = String(id ?? ''); return /^\d{10}$/.test(s) ? `${s.slice(0, 3)}-${s.slice(3, 6)}-${s.slice(6)}` : s; };
/** Ids de `customers:listAccessibleCustomers` ({ resourceNames: ['customers/123'] }): las cuentas a las que la persona entra directo. */
export const rootsFrom = json => [...new Set((Array.isArray(json?.resourceNames) ? json.resourceNames : []).map(n => String(n).match(/^customers\/(\d{1,12})$/)?.[1]).filter(Boolean))];
export const HIERARCHY_QUERY = 'SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code, customer_client.manager, customer_client.level ' +
  "FROM customer_client WHERE customer_client.status = 'ENABLED'";
/**
 * Jerarquía de cada cuenta de entrada → cuentas de la conexión [{ external_id, name }]. `trees`: [{ root, rows }] con las filas de HIERARCHY_QUERY.
 * Las cuentas administradoras no tienen métricas: quedan afuera. Una cuenta a la que se llega por dos caminos aparece una vez (gana el acceso directo).
 */
export function accountsFrom(trees) {
  const found = new Map();
  for (const t of Array.isArray(trees) ? trees : []) for (const row of Array.isArray(t?.rows) ? t.rows : []) {
    const c = row?.customerClient, id = String(c?.id ?? '');
    if (!c || !/^\d{1,12}$/.test(id) || c.manager === true) continue;
    const direct = id === String(t.root), old = found.get(id);
    if (old && (old.direct || !direct)) continue;
    const label = String(c.descriptiveName || '').trim();
    found.set(id, { direct, external_id: direct ? id : id + '@' + t.root, name: ((label ? label + ' · ' : 'Cuenta ') + formatCustomerId(id)).slice(0, 80) });
  }
  return [...found.values()].map(({ direct, ...a }) => a).sort((x, y) => x.name.localeCompare(y.name) || x.external_id.localeCompare(y.external_id)).slice(0, 200);
}

// ---------------------------------------------------------------- métricas
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Consulta de los totales de la cuenta en un rango (sin segmentos: una fila). */
export function totalsQuery(startDate, endDate) {
  if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) throw new GoogleError('El rango de fechas no es válido.');
  return 'SELECT customer.currency_code, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value ' +
    `FROM customer WHERE segments.date BETWEEN '${startDate}' AND '${endDate}'`;
}
const num = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };   // la API manda los enteros grandes como texto
/**
 * Filas de `googleAds:search` → { spend_cents, impressions, clicks, conversions, revenue_cents, currency } (se suman si viene más de una).
 * La inversión llega en millonésimas de la moneda de la cuenta; las conversiones pueden ser fraccionarias y se redondean.
 * Sin filas (la cuenta no tuvo actividad) → ceros y `currency: null`.
 */
export function totalsFromRows(rows) {
  let micros = 0, impressions = 0, clicks = 0, conversions = 0, value = 0, currency = null;
  for (const r of Array.isArray(rows) ? rows : []) {
    const m = r?.metrics || {};
    micros += num(m.costMicros); impressions += num(m.impressions); clicks += num(m.clicks); conversions += num(m.conversions); value += num(m.conversionsValue);
    if (!currency && /^[A-Z]{3}$/.test(r?.customer?.currencyCode || '')) currency = r.customer.currencyCode;
  }
  impressions = Math.round(impressions);
  return { spend_cents: Math.round(micros / 10000), impressions, clicks: Math.min(impressions, Math.round(clicks)), conversions: Math.round(conversions), revenue_cents: Math.round(value * 100), currency };
}
/**
 * Suma por cliente y mes (un cliente puede tener varias cuentas): [{ client_id, period, spend_cents, impressions, clicks, conversions, revenue_cents, currency }].
 * Si las cuentas de un cliente están en monedas distintas, la inversión y el valor no se suman (quedan en null): nunca se mezclan monedas.
 * Una cuenta sin actividad en el mes no trae moneda y no cuenta para esa regla.
 */
export function mergeAds(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = r.client_id + '|' + r.period;
    const x = m.get(k) || { client_id: r.client_id, period: r.period, spend_cents: 0, impressions: 0, clicks: 0, conversions: 0, revenue_cents: 0, currencies: new Set() };
    x.impressions += r.impressions; x.clicks += r.clicks; x.conversions += r.conversions; x.spend_cents += r.spend_cents || 0; x.revenue_cents += r.revenue_cents || 0;
    if (r.currency) x.currencies.add(r.currency);
    m.set(k, x);
  }
  return [...m.values()].map(({ currencies, ...x }) => (currencies.size > 1 ? { ...x, spend_cents: null, revenue_cents: null, currency: null } : { ...x, currency: [...currencies][0] ?? null }))
    .sort((a, b) => a.client_id.localeCompare(b.client_id) || a.period.localeCompare(b.period));
}

// ---------------------------------------------------------------- cliente de la API (red inyectada)
const ADS_ERRORS = [
  ['CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION', 'El proyecto de Google Cloud de este servidor solo tiene acceso de prueba a la API de Google Ads: hay que pedir el acceso «Explorer» o «Basic» (ver supabase/functions/README.md).'],
  ['NOT_ADS_USER', 'Esa cuenta de Google no tiene ninguna cuenta de Google Ads.'],
  ['CUSTOMER_NOT_ENABLED', 'La cuenta de Google Ads no está activa (está cancelada o sin terminar de crear).'],
  ['USER_PERMISSION_DENIED', 'La cuenta de Google que conectaste ya no tiene acceso a esa cuenta de Google Ads.'],
  ['CUSTOMER_NOT_FOUND', 'Google Ads no encontró esa cuenta.'],
  ['REQUESTED_METRICS_FOR_MANAGER', 'Esa es una cuenta administradora y no tiene datos propios: asigná sus cuentas publicitarias.'],
  ['RESOURCE_EXHAUSTED', 'Se alcanzó el tope diario de consultas a Google Ads de este servidor. Probá de nuevo mañana.'],
];
/** Error propio de Google Ads para una respuesta fallida, o null si no es uno conocido (lo resuelve googleFailure). Del cuerpo solo se mira el código. */
export function adsFailure(status, body) {
  let text = ''; try { text = JSON.stringify(body ?? '') ; } catch { /* sin cuerpo */ }
  if (status === 401 && !text.includes('NOT_ADS_USER')) return new GoogleError(REAUTH_TEXT, { reauth: true });
  const hit = ADS_ERRORS.find(([code]) => text.includes(code));
  return hit ? new GoogleError(hit[1]) : null;
}
/** Cliente de la API de Google Ads (se combina con createGoogleClient, que pone el canje y el access token). */
export function createAdsClient({ fetch, version, timeoutMs = 15000, maxPages = 5, maxRoots = 20 } = {}) {
  const send = googleSend(fetch, timeoutMs, adsFailure), api = adsApi(version);
  async function search(accessToken, customer, login, query) {
    const rows = []; let token = '';
    for (let i = 0; i < maxPages; i++) {
      const page = await send(`${api}/customers/${customer}/googleAds:search`, { method: 'POST',
        headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json', ...(login ? { 'login-customer-id': login } : {}) },
        body: JSON.stringify({ query, ...(token ? { pageToken: token } : {}) }) });
      if (Array.isArray(page.results)) rows.push(...page.results);
      token = typeof page.nextPageToken === 'string' ? page.nextPageToken : '';
      if (!token) break;
    }
    return rows;
  }
  return {
    /** Todas las cuentas publicitarias a las que llega la persona, directo o a través de sus cuentas administradoras. */
    async adsAccounts(accessToken) {
      const roots = rootsFrom(await send(api + '/customers:listAccessibleCustomers', { headers: { Authorization: 'Bearer ' + accessToken } })).slice(0, maxRoots);
      const trees = []; let last = null;
      for (const root of roots) {
        try { trees.push({ root, rows: await search(accessToken, root, null, HIERARCHY_QUERY) }); }
        catch (e) { if (e?.reauth) throw e; last = e; }   // una cuenta cancelada o sin permiso no corta a las demás
      }
      if (roots.length && !trees.length) throw last;
      return accountsFrom(trees);
    },
    async adsTotals(accessToken, externalId, startDate, endDate) {
      const acc = parseAccount(externalId);
      if (!acc) throw new GoogleError('La cuenta de Google Ads no es válida.');
      return totalsFromRows(await search(accessToken, acc.customer, acc.login, totalsQuery(startDate, endDate)));
    },
  };
}

export const ADS_DRIVER = {
  noun: ['cuenta', 'cuentas'],
  list: (google, access) => google.adsAccounts(access),
  read: (google, access, account, range) => google.adsTotals(access, account.external_id, range.startDate, range.endDate),
  merge: rows => mergeAds(rows),
};
