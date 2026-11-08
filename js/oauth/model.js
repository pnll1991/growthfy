// Pantalla de autorización OAuth (oauth-consent.html): funciones puras, sin DOM, para que corran también en Node (tests/oauth-consent.test.mjs).
// Contrato: docs/DATA-MODEL.md → «OAuth para clientes MCP interactivos».
import { isMissing } from '../data/errors.js';

/** Esquemas que nunca se aceptan como destino de retorno, aunque el cliente los tenga registrados. */
export const BLOCKED_SCHEMES = ['javascript', 'data', 'file', 'vbscript', 'blob', 'about', 'ftp', 'ws', 'wss', 'chrome', 'view-source'];
export const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;     // SHA-256 en base64url sin relleno
export const CLIENT_ID_RE = /^[A-Za-z0-9_.-]{1,200}$/;

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;

/** Esquema en minúsculas de una URI absoluta, o ''. */
export function schemeOf(uri) { const m = SCHEME_RE.exec(String(uri || '').trim()); return m ? m[1].toLowerCase() : ''; }

/**
 * ¿Se puede volver a esta dirección? https://, http://localhost (o 127.0.0.1) y esquemas propios de aplicaciones (cursor://).
 * Nunca javascript:, data:, file: ni similares; nunca con fragmento (#) ni con datos de acceso (usuario:clave@).
 */
export function isSafeRedirect(uri) {
  const s = String(uri || '').trim();
  if (!s || s !== String(uri) || /[\s\u0000-\u001f]/.test(s) || s.length > 2000) return false;
  const scheme = schemeOf(s);
  if (!scheme || BLOCKED_SCHEMES.includes(scheme) || s.includes('#')) return false;
  let u; try { u = new URL(s); } catch { return false; }
  if (u.username || u.password) return false;
  if (scheme === 'https') return !!u.hostname;
  if (scheme === 'http') return LOCAL_HOSTS.includes(u.hostname);
  return true;
}

/** A dónde vuelve la persona, para mostrarlo bien grande: { host, scheme, custom }. https → «app.ejemplo.com»; cursor://x → «cursor://x». */
export function redirectHost(uri) {
  const s = String(uri || '').trim(), scheme = schemeOf(s);
  let host = '';
  try { host = new URL(s).host; } catch { /* sigue vacío */ }
  const custom = !!scheme && scheme !== 'http' && scheme !== 'https';
  if (!host) host = custom ? s.replace(SCHEME_RE, '').replace(/^\/\//, '').split(/[/?]/)[0] : '';
  return { host, scheme, custom, label: custom ? `${scheme}://${host}`.replace(/\/+$/, '') : host };
}

const MSG = {
  response_type: 'El pedido no es válido: falta indicar que se espera un código de autorización.',
  client_id: 'El pedido no es válido: falta la identificación de la aplicación.',
  redirect_uri: 'El pedido no es válido: la dirección de retorno falta o no es segura.',
  code_challenge: 'El pedido no es válido: falta la verificación de seguridad (PKCE).',
  code_challenge_method: 'El pedido no es válido: solo se acepta la verificación S256.',
  scope: 'El pedido no es válido: pide permisos que Growthfy no ofrece. Solo existe lectura.',
  resource: 'El pedido no es válido: el recurso pedido no es una dirección válida.',
  state: 'El pedido no es válido: el dato de control es demasiado largo.',
};

/**
 * Lee y valida el pedido de autorización desde la query string (`location.search` o URLSearchParams).
 * → { ok, errors: { campo: mensaje }, firstError, req: { client_id, redirect_uri, code_challenge, state, scope, resource } }
 * `state` y `resource` son opcionales; `scope` por defecto es «read» y solo se acepta «read».
 */
export function parseRequest(search) {
  const p = search instanceof URLSearchParams ? search : new URLSearchParams(String(search || ''));
  const get = k => p.get(k) ?? '';
  const errors = {};
  if (get('response_type') !== 'code') errors.response_type = MSG.response_type;
  if (!CLIENT_ID_RE.test(get('client_id'))) errors.client_id = MSG.client_id;
  if (!isSafeRedirect(get('redirect_uri'))) errors.redirect_uri = MSG.redirect_uri;
  if (!CHALLENGE_RE.test(get('code_challenge'))) errors.code_challenge = MSG.code_challenge;
  if (get('code_challenge_method') !== 'S256') errors.code_challenge_method = MSG.code_challenge_method;
  const scope = get('scope').trim();
  if (scope && !scope.split(/\s+/).every(x => x === 'read')) errors.scope = MSG.scope;
  const resource = get('resource').trim();
  if (resource && !/^https?:\/\/[^\s#]+$/i.test(resource)) errors.resource = MSG.resource;
  if (get('state').length > 2000) errors.state = MSG.state;
  const req = {
    client_id: get('client_id'), redirect_uri: get('redirect_uri'), code_challenge: get('code_challenge'),
    state: p.has('state') ? get('state') : null, scope: 'read', resource: resource || null,
  };
  return { ok: !Object.keys(errors).length, errors, firstError: Object.values(errors)[0] || '', req };
}

/**
 * Dirección de retorno con los parámetros agregados: `code`+`state`, o `error`+`state`. Respeta una query que ya traiga la dirección
 * y codifica cada valor (el `state` vuelve idéntico al recibido). Sin `state` no lo agrega.
 */
export function buildRedirect(redirectUri, { code, error, state } = {}) {
  const parts = [];
  if (error) parts.push('error=' + encodeURIComponent(error));
  else parts.push('code=' + encodeURIComponent(code || ''));
  if (state != null && state !== '') parts.push('state=' + encodeURIComponent(state));
  return String(redirectUri) + (String(redirectUri).includes('?') ? '&' : '?') + parts.join('&');
}

/** La dirección registrada coincide exacto con la pedida y es segura. `info`: { client_name, redirect_uris } de oauth_client_info. */
export function checkClient(info, redirectUri) {
  if (!info || typeof info !== 'object' || !info.client_name) return { ok: false, reason: 'unknown_client', message: 'No reconocemos esta aplicación. Volvé a ella y reintentá la conexión.' };
  const list = Array.isArray(info.redirect_uris) ? info.redirect_uris : [];
  if (!list.includes(redirectUri) || !isSafeRedirect(redirectUri)) return { ok: false, reason: 'bad_redirect', message: 'La dirección de retorno no coincide con la que la aplicación registró. Por seguridad no seguimos. Volvé a la aplicación y reintentá.' };
  return { ok: true, name: String(info.client_name).slice(0, 80) };
}

/** Mensaje para quien lee, no el técnico (mismo criterio que el login de la app). */
export function authMessage(e) {
  const m = (e && (e.message || e.error_description)) || String(e || '');
  if (/failed to fetch|networkerror|network request|load failed|fetch/i.test(m)) return 'No hay conexión con el servidor. Revisá internet y volvé a intentar.';
  if (/invalid login credentials/i.test(m)) return 'El email o la contraseña no son correctos. Revisalos y volvé a intentar.';
  return m || 'No se pudo iniciar sesión. Volvé a intentar.';
}

/** Errores del formulario de ingreso, por campo. */
export function loginErrors({ email, password }) {
  const e = {};
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim())) e.email = 'Escribí tu email, por ejemplo nombre@agencia.com.';
  if (!password) e.password = 'Escribí tu contraseña.';
  return e;
}

/** Mensaje de un error de `oauth_approve`. */
export function approveMessage(e) {
  const m = (e && e.message) || '';
  if (/fetch|network/i.test(m)) return 'No hay conexión con el servidor. Revisá internet y volvé a intentar.';
  if (/pendiente|pending|invit|inactiv|inactive/i.test(m)) return 'Tu invitación todavía está pendiente o tu usuario está inactivo, así que no podés autorizar apps. Aceptá la invitación desde tu mail.';
  if (/invalid_client|invalid_request|redirect/i.test(m)) return 'El pedido ya no es válido. Volvé a la aplicación y reintentá la conexión.';
  if (isMissing(e) || /oauth_approve|does not exist|PGRST202/i.test(m)) return 'Esta función todavía no está activada en el servidor (falta la migración de OAuth). Avisá a quien administra el sistema.';
  return 'No se pudo autorizar la aplicación. Volvé a intentar en un momento.';
}
