// Conector de Google Search Console (docs/CONNECTORS.md, docs/DATA-MODEL.md → «Search Console»): reglas puras y un cliente de las APIs de
// Google con la red inyectada. Sin imports de Deno ni npm: lo usan las Edge Functions `connections` y `connections-hook` (copias idénticas
// en sus carpetas), la demo y los tests (tests/search-console.test.mjs).
//
// Flujo: la agencia inicia sesión en Google (OAuth 2.0 con PKCE, solo lectura) → Growthfy guarda el refresh token CIFRADO → lista las
// propiedades (sitios) como cuentas de la conexión → la agencia asigna cada sitio a un cliente → se guardan clics e impresiones por mes en
// kpi_snapshot (canal `seo`). Nunca pisa un mes que alguien cargó a mano.

export const SCOPES = ['https://www.googleapis.com/auth/webmasters.readonly', 'openid', 'email'];
export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const API = 'https://www.googleapis.com/webmasters/v3';
export const STATE_TTL_MINUTES = 10;
/** Meses que trae cada sincronización, además del mes en curso: «ahora» (a pedido) y la diaria. */
export const SYNC_MONTHS_MANUAL = 12, SYNC_MONTHS_DAILY = 2, MAX_SYNC_MONTHS = 15;

// ---------------------------------------------------------------- OAuth
const b64url = bytes => { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
/** Texto al azar para `state` y para el verificador de PKCE (43 caracteres). */
export const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
/** Desafío S256 de PKCE a partir del verificador. */
export const challengeOf = async verifier => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
/** Dirección de Google donde la persona autoriza. `prompt=consent` + `access_type=offline`: Google devuelve siempre un refresh token. */
export function authUrl({ clientId, redirectUri, state, challenge, scopes = SCOPES }) {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(' '), state,
    code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false' });
  return AUTH_URL + '?' + q;
}
export const tokenBody = ({ code, verifier, clientId, clientSecret, redirectUri }) =>
  new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri }).toString();
export const refreshBody = ({ refreshToken, clientId, clientSecret }) =>
  new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret }).toString();
/** Email de la cuenta de Google que autorizó, leído del id_token que devuelve el propio Google por TLS (no hace falta verificar la firma). '' si no viene. */
export function emailFromIdToken(idToken) {
  try {
    const part = String(idToken).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part + '='.repeat((4 - (part.length % 4)) % 4)), c => c.charCodeAt(0))));
    return typeof p.email === 'string' ? p.email.slice(0, 120) : '';
  } catch { return ''; }
}
/** ¿La app puede volver a esa dirección después de Google? Solo a un origen de la lista (APP_URLS), para no mandar a nadie a otro sitio. */
export function returnAllowed(returnTo, allowed) {
  let u; try { u = new URL(returnTo); } catch { return false; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) return false;
  return String(allowed || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean).includes(u.origin);
}
/** Adónde vuelve la persona: la app en Conexiones, con el resultado en la parte de la ruta (nunca datos sensibles). */
export function returnUrl(returnTo, result) {
  const u = new URL(returnTo); u.hash = ''; u.search = '';
  return u.toString() + '#/conexiones?' + new URLSearchParams(result);
}

// ---------------------------------------------------------------- sitios y métricas
const PERMS = { siteOwner: 'Propietario', siteFullUser: 'Acceso completo', siteRestrictedUser: 'Acceso restringido' };
/** «sc-domain:cliente.com» → «cliente.com»; «https://www.cliente.com/» → «www.cliente.com». */
export const siteLabel = siteUrl => String(siteUrl || '').replace(/^sc-domain:/, '').replace(/^https?:\/\//, '').replace(/\/+$/, '').slice(0, 80);
/** Respuesta de `sites.list` → cuentas de la conexión [{ external_id, name }]. Los sitios sin verificar no dan datos: se dejan afuera. */
export function sitesFrom(json) {
  const list = Array.isArray(json?.siteEntry) ? json.siteEntry : [];
  return list.filter(s => s && typeof s.siteUrl === 'string' && s.siteUrl && PERMS[s.permissionLevel] && s.siteUrl.length <= 200)
    .map(s => ({ external_id: s.siteUrl, name: siteLabel(s.siteUrl) })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 200);
}
const pad = n => String(n).padStart(2, '0');
const addMonths = (period, n) => { const [y, m] = period.split('-').map(Number), t = y * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}-01`; };
const lastDay = period => new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0)).toISOString().slice(0, 10);
/**
 * Meses a pedir: los `months` anteriores completos y el mes en curso hasta `today` (AAAA-MM-DD). Del más viejo al más nuevo.
 * [{ period, startDate, endDate }]
 */
export function monthsToSync(today, months) {
  const n = Math.max(0, Math.min(MAX_SYNC_MONTHS, Math.floor(Number(months) || 0))), cur = String(today).slice(0, 7) + '-01', out = [];
  for (let i = n; i >= 1; i--) { const p = addMonths(cur, -i); out.push({ period: p, startDate: p, endDate: lastDay(p) }); }
  out.push({ period: cur, startDate: cur, endDate: String(today).slice(0, 10) });
  return out;
}
/** Cuerpo de `searchanalytics.query` para los totales de un rango (sin dimensiones: una sola fila). */
export const totalsQuery = (startDate, endDate) => ({ startDate, endDate, type: 'web', rowLimit: 1 });
/** Respuesta de `searchanalytics.query` → { clicks, impressions } enteros (0 si el sitio no tuvo datos). Los clics nunca superan las impresiones. */
export function totalsFrom(json) {
  const r = Array.isArray(json?.rows) && json.rows[0] ? json.rows[0] : {};
  const impressions = Math.max(0, Math.round(Number(r.impressions) || 0)), clicks = Math.min(impressions, Math.max(0, Math.round(Number(r.clicks) || 0)));
  return { clicks, impressions };
}
/** Suma por cliente y mes (un cliente puede tener varios sitios): [{ client_id, period, clicks, impressions }]. */
export function mergeKpis(rows) {
  const m = new Map();
  for (const r of rows) { const k = r.client_id + '|' + r.period, x = m.get(k) || { client_id: r.client_id, period: r.period, clicks: 0, impressions: 0 }; x.clicks += r.clicks; x.impressions += r.impressions; m.set(k, x); }
  return [...m.values()].sort((a, b) => a.client_id.localeCompare(b.client_id) || a.period.localeCompare(b.period));
}

// ---------------------------------------------------------------- cliente de Google (red inyectada)
/** Falla esperable al hablar con Google: su mensaje se puede mostrar. `reauth`: hay que volver a conectar la cuenta. */
export class GoogleError extends Error {
  constructor(message, { reauth = false } = {}) { super(message); this.reauth = reauth; }
  get expected() { return true; }
}
export const REAUTH_TEXT = 'Google ya no reconoce el acceso de esta conexión. Volvé a conectar la cuenta.';
/** Texto para una respuesta de error de Google (sin el cuerpo: podría traer datos de la cuenta). */
export function googleFailure(status, code) {
  if (code === 'invalid_grant' || status === 401) return new GoogleError(REAUTH_TEXT, { reauth: true });
  if (status === 403) return new GoogleError('Google no dio permiso para leer esos datos. Revisá que la cuenta siga teniendo acceso.');
  if (status === 429) return new GoogleError('Google pidió esperar: se hicieron demasiadas consultas. Probá de nuevo en unos minutos.');
  if (status >= 500) return new GoogleError('Google no respondió bien (' + status + '). Probá de nuevo más tarde.');
  return new GoogleError('Google respondió ' + status + '.');
}
/**
 * Un pedido a una API de Google: devuelve el JSON o lanza GoogleError (con tope de tiempo y sin dejar salir el cuerpo de un error).
 * `explain(status, cuerpo)`: opcional, para que un servicio nombre sus propios errores (devuelve un GoogleError o null).
 */
export function googleSend(fetch, timeoutMs = 15000, explain = null) {
  return async function send(url, init) {
    let res;
    try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }); }
    catch (e) { throw new GoogleError(e?.name === 'TimeoutError' ? 'Google no respondió a tiempo.' : 'No se pudo llegar a Google. Probá de nuevo en unos minutos.'); }
    let body = null; try { body = await res.json(); } catch { /* sin cuerpo JSON */ }
    if (!res.ok) throw (explain && explain(res.status, body)) || googleFailure(res.status, typeof body?.error === 'string' ? body.error : body?.error?.status);
    return body || {};
  };
}
export function createGoogleClient({ fetch, clientId, clientSecret, timeoutMs = 15000 } = {}) {
  const send = googleSend(fetch, timeoutMs);
  const form = body => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const auth = token => ({ Authorization: 'Bearer ' + token });
  return {
    /** Código de autorización → { refreshToken, email }. */
    async exchange(code, verifier, redirectUri) {
      const t = await send(TOKEN_URL, form(tokenBody({ code, verifier, clientId, clientSecret, redirectUri })));
      if (!t.refresh_token) throw new GoogleError('Google no entregó un acceso permanente. Probá conectar de nuevo.');
      return { refreshToken: t.refresh_token, email: emailFromIdToken(t.id_token) };
    },
    /** Refresh token → access token (dura una hora; no se guarda). */
    async accessToken(refreshToken) {
      const t = await send(TOKEN_URL, form(refreshBody({ refreshToken, clientId, clientSecret })));
      if (!t.access_token) throw new GoogleError(REAUTH_TEXT, { reauth: true });
      return t.access_token;
    },
    async sites(accessToken) { return sitesFrom(await send(API + '/sites', { headers: auth(accessToken) })); },
    async totals(accessToken, siteUrl, startDate, endDate) {
      return totalsFrom(await send(API + '/sites/' + encodeURIComponent(siteUrl) + '/searchAnalytics/query',
        { method: 'POST', headers: { ...auth(accessToken), 'Content-Type': 'application/json' }, body: JSON.stringify(totalsQuery(startDate, endDate)) }));
    },
  };
}

// ---------------------------------------------------------------- orquestación (todo el I/O inyectado)
//   svc(acción, args)   connection_service de la base, ya atado a la agencia y a la conexión
//   decrypt(caja)       descifra el refresh token
//   google              cliente de Google (createGoogleClient y, además, createGa4Client y createAdsClient)
// `driver` dice cómo es cada servicio (`brand`: con quién se conecta, «Google» si no lo dice): cómo se llaman sus cuentas, cómo se listan, qué se lee de cada una por mes y cómo se suma por cliente.
const plural = (n, [one, many]) => (n === 1 ? '1 ' + one : n + ' ' + many);
export const PENDING_KPIS = 'Hay meses pendientes. Sincronizá las demás conexiones de este servicio para completar los totales.';
export const ASSIGNMENT_CONFLICT = 'Cambió la asignación o una cuenta figura en dos clientes. Revisá las conexiones y volvé a sincronizar.';
export const SC_DRIVER = {
  noun: ['sitio', 'sitios'],
  list: (google, access) => google.sites(access),
  read: (google, access, account, range) => google.totals(access, account.external_id, range.startDate, range.endDate),
  merge: rows => mergeKpis(rows),
};
/** Lee las cuentas del servicio (sitios, propiedades) y las deja como cuentas de la conexión. Devuelve { ok, message, sites }. Anota el resultado como «prueba». */
export async function refreshSites({ svc, decrypt, google }, driver = SC_DRIVER) {
  const got = await svc('get', {});
  const brand = driver.brand || 'Google';
  if (!got.token_enc) return { ok: false, message: `Falta conectar la cuenta de ${brand}.`, sites: 0 };
  let ok = false, message = '', sites = [];
  try { sites = await driver.list(google, await google.accessToken(await decrypt(got.token_enc))); ok = true; message = `Conectó con ${brand}: ` + plural(sites.length, driver.noun) + '.'; }
  catch (e) { message = e?.expected ? e.message : `No se pudieron leer ${driver.noun[1] === 'sitios' ? 'los sitios' : 'las ' + driver.noun[1]}. Probá de nuevo en unos minutos.`; }
  if (ok) await svc('put_accounts', { accounts: sites });
  const saved = await svc('set_check', { ok, message });
  return { ok, message, sites: sites.length, connection: saved?.connection };
}
/**
 * Trae los datos de las cuentas asignadas a un cliente y los guarda por mes. Devuelve { ok, message, written, skipped }.
 * Una cuenta que falla no corta a las demás; si falla el acceso (hay que reconectar), se corta y se avisa.
 */
export async function syncConnection({ svc, decrypt, google }, { today, months }, driver = SC_DRIVER) {
  const t = await svc('sync_targets', {});
  const done = async (ok, message, extra = {}) => ({ ok, message, written: 0, skipped: 0, ...extra, connection: (await svc('set_sync', { ok, message }))?.connection });
  const brand = driver.brand || 'Google';
  if (!t.token_enc) return done(false, `Falta conectar la cuenta de ${brand}.`);
  const targets = Array.isArray(t.accounts) ? t.accounts : [];
  if (!targets.length) return done(false, `Asigná al menos ${driver.noun[0] === 'sitio' ? 'un sitio' : 'una ' + driver.noun[0]} a un cliente para traer sus datos.`);
  let access;
  try { access = await google.accessToken(await decrypt(t.token_enc)); }
  catch (e) { return done(false, e?.expected ? e.message : `No se pudo entrar a ${brand}. Probá de nuevo en unos minutos.`); }
  const ranges = monthsToSync(today, months), rows = [], broken = new Set(); let failed = 0, lastError = '';
  for (const a of targets) {
    try {
      const mine = [];   // una cuenta que falla a mitad de camino no deja meses a medias: sus filas se suman solo si llegó al final
      for (const r of ranges) mine.push({ ...(await driver.read(google, access, a, r)), client_id: a.client_id, external_id: a.external_id, period: r.period });
      rows.push(...mine);
    }
    catch (e) {
      if (e?.reauth) return done(false, e.message);
      failed++; lastError = e?.expected ? e.message : `No se pudo leer ${driver.noun[0] === 'sitio' ? 'un sitio' : 'una ' + driver.noun[0]}.`;
      broken.add(a.client_id);   // con una cuenta sin leer, el total de ese cliente quedaría incompleto: no se guarda
    }
  }
  const good = rows.filter(r => !broken.has(r.client_id));
  // Al abrir la sincronización, la base emite una revisión antes de hablar con el proveedor.
  // El contrato anterior solo admite el agregado de una conexión.
  const batch = t.sync_revision ? { sync_revision: t.sync_revision, rows: good } : { rows: driver.merge(good) };
  const put = good.length ? await svc('put_kpis', batch) : { written: 0, skipped_manual: 0 };
  if (put?.assignment_conflict) return done(false, ASSIGNMENT_CONFLICT);
  const written = Number(put?.written) || 0, skipped = Number(put?.skipped_manual) || 0, okN = targets.length - failed;
  const parts = [`${plural(okN, driver.noun)} · ${written === 1 ? '1 mes guardado' : written + ' meses guardados'}`];
  if (skipped) parts.push(`${skipped === 1 ? '1 mes cargado a mano no se tocó' : skipped + ' meses cargados a mano no se tocaron'}`);
  if (put?.pending) parts.push(PENDING_KPIS);
  if (put?.mixed_currency) parts.push('Se omitieron importes de cuentas con monedas distintas o desconocidas.');
  if (failed) parts.push(`${failed === 1 ? (driver.noun[0] === 'sitio' ? '1 sitio falló' : '1 ' + driver.noun[0] + ' falló') : failed + ' ' + driver.noun[1] + ' fallaron'}: ${lastError}`);
  return done(failed < targets.length, parts.join(' · '), { written, skipped });
}
