// Conector de Google Analytics 4 (docs/DATA-MODEL.md → «Google Analytics 4»): reglas puras y cliente de las APIs de GA4 con la red inyectada.
// Se apoya en search-console.js (mismo inicio de sesión con Google, mismos errores, mismas orquestaciones) y suma lo propio de GA4.
// Copias idénticas en las Edge Functions `connections` y `connections-hook`. Tests: tests/ga4.test.mjs.
//
// Qué trae: de cada propiedad asignada a un cliente, por mes, sesiones, eventos clave (lo que GA4 llamaba conversiones) e ingresos totales.
// Se guardan en kpi_snapshot con el canal `web` y `source = 'ga4'`. Nunca pisa un mes cargado a mano.
import { SCOPES, SC_DRIVER, googleSend, GoogleError } from './search-console.js';
import { ADS_SCOPES, ADS_DRIVER } from './google-ads.js';

export const GA4_SCOPES = ['https://www.googleapis.com/auth/analytics.readonly', 'openid', 'email'];
export const ADMIN_API = 'https://analyticsadmin.googleapis.com/v1beta';
export const DATA_API = 'https://analyticsdata.googleapis.com/v1beta';
export const METRICS = ['sessions', 'keyEvents', 'totalRevenue'];
const PROPERTY_RE = /^properties\/\d{1,20}$/;
export const isProperty = id => PROPERTY_RE.test(String(id ?? ''));

/** Respuesta de `accountSummaries.list` → propiedades [{ external_id: 'properties/123', name }], con la cuenta entre paréntesis si hay más de una. */
export function propertiesFrom(pages) {
  const accounts = (Array.isArray(pages) ? pages : [pages]).flatMap(p => (Array.isArray(p?.accountSummaries) ? p.accountSummaries : []));
  const many = accounts.filter(a => Array.isArray(a?.propertySummaries) && a.propertySummaries.length).length > 1;
  const out = [];
  for (const a of accounts) for (const p of Array.isArray(a?.propertySummaries) ? a.propertySummaries : []) {
    if (!p || !isProperty(p.property)) continue;
    const name = String(p.displayName || p.property).trim(), acc = String(a.displayName || '').trim();
    out.push({ external_id: p.property, name: (many && acc ? `${name} (${acc})` : name).slice(0, 80) });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name) || x.external_id.localeCompare(y.external_id)).slice(0, 200);
}
/** Cuerpo de `runReport` para los totales de un rango: sin dimensiones y con la fila de totales. */
export const reportQuery = (startDate, endDate) => ({ dateRanges: [{ startDate, endDate }], metrics: METRICS.map(name => ({ name })), metricAggregations: ['TOTAL'] });
/**
 * Respuesta de `runReport` → { sessions, conversions, revenue_cents, currency }. Lee la fila de totales (o la única fila) por el nombre de
 * cada métrica, no por su posición. Sin datos → ceros. `currency`: la moneda de la propiedad (metadata.currencyCode); sin moneda, sin ingresos.
 */
export function totalsFromReport(json) {
  const names = (Array.isArray(json?.metricHeaders) ? json.metricHeaders : []).map(h => h?.name);
  const row = (Array.isArray(json?.totals) && json.totals[0]) || (Array.isArray(json?.rows) && json.rows[0]) || null;
  const val = name => { const i = names.indexOf(name), n = i >= 0 ? Number(row?.metricValues?.[i]?.value) : NaN; return Number.isFinite(n) && n > 0 ? n : 0; };
  const currency = /^[A-Z]{3}$/.test(json?.metadata?.currencyCode || '') ? json.metadata.currencyCode : null;
  return { sessions: Math.round(val('sessions')), conversions: Math.round(val('keyEvents')), revenue_cents: currency ? Math.round(val('totalRevenue') * 100) : null, currency };
}
/**
 * Suma por cliente y mes (un cliente puede tener varias propiedades): [{ client_id, period, sessions, conversions, revenue_cents, currency }].
 * Si las propiedades de un cliente están en monedas distintas, los ingresos no se suman (quedan en null): nunca se mezclan monedas.
 */
export function mergeGa4(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = r.client_id + '|' + r.period;
    const x = m.get(k) || { client_id: r.client_id, period: r.period, sessions: 0, conversions: 0, revenue_cents: 0, currency: r.currency ?? null, mixed: false };
    x.sessions += r.sessions; x.conversions += r.conversions;
    if (r.revenue_cents == null || r.currency !== x.currency) x.mixed = x.mixed || r.currency !== x.currency || r.revenue_cents == null;
    if (!x.mixed) x.revenue_cents += r.revenue_cents;
    m.set(k, x);
  }
  return [...m.values()].map(({ mixed, ...x }) => (mixed || !x.currency ? { ...x, revenue_cents: null, currency: null } : x))
    .sort((a, b) => a.client_id.localeCompare(b.client_id) || a.period.localeCompare(b.period));
}

/** Cliente de las APIs de GA4 (se combina con createGoogleClient, que pone el canje y el access token). */
export function createGa4Client({ fetch, timeoutMs = 15000, maxPages = 10 } = {}) {
  const send = googleSend(fetch, timeoutMs), auth = token => ({ Authorization: 'Bearer ' + token });
  return {
    /** Todas las propiedades a las que llega la cuenta (paginado). */
    async properties(accessToken) {
      const pages = []; let token = '';
      for (let i = 0; i < maxPages; i++) {
        const page = await send(ADMIN_API + '/accountSummaries?pageSize=200' + (token ? '&pageToken=' + encodeURIComponent(token) : ''), { headers: auth(accessToken) });
        pages.push(page); token = typeof page.nextPageToken === 'string' ? page.nextPageToken : '';
        if (!token) break;
      }
      return propertiesFrom(pages);
    },
    async report(accessToken, property, startDate, endDate) {
      if (!isProperty(property)) throw new GoogleError('La propiedad de Analytics no es válida.');
      return totalsFromReport(await send(DATA_API + '/' + property + ':runReport',
        { method: 'POST', headers: { ...auth(accessToken), 'Content-Type': 'application/json' }, body: JSON.stringify(reportQuery(startDate, endDate)) }));
    },
  };
}

export const GA4_DRIVER = {
  noun: ['propiedad', 'propiedades'],
  list: (google, access) => google.properties(access),
  read: (google, access, account, range) => google.report(access, account.external_id, range.startDate, range.endDate),
  merge: rows => mergeGa4(rows),
};
/** Los servicios de Google que se conectan iniciando sesión: permisos que piden y cómo se leen. */
export const GOOGLE_PROVIDERS = {
  search_console: { scopes: SCOPES, driver: SC_DRIVER },
  ga4: { scopes: GA4_SCOPES, driver: GA4_DRIVER },
  google_ads: { scopes: ADS_SCOPES, driver: ADS_DRIVER },
};
