// Conexiones de la agencia con servicios externos (docs/CONNECTORS.md, docs/DATA-MODEL.md → «Conexiones»): funciones puras, sin DOM ni red.
// Las usan el módulo Conexiones, la demo, los tests (tests/connections.test.mjs) y la Edge Function `connections`
// (copia idéntica en supabase/functions/connections/connections.js).
//
// Una conexión es de la agencia (no de una persona). Su credencial nunca vuelve al navegador: la cifra y la guarda la Edge Function.
// Cada conexión puede tener cuentas externas (connection_account) asignadas a un cliente: así un dato que llega de afuera sabe de quién es.

/**
 * Catálogo de proveedores. `auth`: cómo se conecta ('token' = la agencia pega una credencial; 'oauth' = inicia sesión en el proveedor).
 * `available: false` = todavía no se puede conectar desde Growthfy (se muestra como «Próximamente»).
 * `accountLabel` / `accountHint`: cómo se llama una cuenta externa de ese proveedor y de dónde se saca su identificador.
 */
export const PROVIDERS = [
  { id: 'mcp', label: 'Servidor MCP', auth: 'token', available: true, icon: 'link',
    hint: 'Cualquier servidor MCP remoto (HTTPS) con token: el oficial de Meta Ads, Windsor.ai, Porter Metrics, Supermetrics o uno propio.',
    accountLabel: 'Cuenta', accountHint: 'El identificador de la cuenta en ese servicio (por ejemplo, el id de la cuenta publicitaria).' },
  { id: 'search_console', label: 'Google Search Console', auth: 'oauth', available: false, icon: 'search',
    hint: 'Clics, impresiones y posición por sitio.', accountLabel: 'Propiedad', accountHint: 'La propiedad, tal como figura en Search Console (por ejemplo, sc-domain:cliente.com).' },
  { id: 'ga4', label: 'Google Analytics 4', auth: 'oauth', available: false, icon: 'chart',
    hint: 'Sesiones, conversiones e ingresos por propiedad.', accountLabel: 'Propiedad', accountHint: 'El id numérico de la propiedad de GA4.' },
  { id: 'google_ads', label: 'Google Ads', auth: 'oauth', available: false, icon: 'megaphone',
    hint: 'Inversión, clics y conversiones por cuenta.', accountLabel: 'Cuenta', accountHint: 'El id de cliente de Google Ads (123-456-7890).' },
  { id: 'meta_ads', label: 'Meta Ads', auth: 'oauth', available: false, icon: 'megaphone',
    hint: 'Inversión y resultados por cuenta publicitaria.', accountLabel: 'Cuenta publicitaria', accountHint: 'El id de la cuenta publicitaria (act_…).' },
];
export const PROVIDER_IDS = PROVIDERS.map(p => p.id);
export const providerOf = id => PROVIDERS.find(p => p.id === id) || null;

export const NAME_MAX = 80, URL_MAX = 500, TOKEN_MIN = 8, TOKEN_MAX = 4000, MAX_CONNECTIONS = 20, MAX_ACCOUNTS = 200, MAX_TOOLS = 100, EXTERNAL_ID_MAX = 200;

// ---------------------------------------------------------------- dirección del servidor
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
/** ¿El nombre de host apunta a esta máquina o a una red privada? (la Edge Function no debe llamar hacia adentro). */
export function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || !h.includes('.')) return true;
  if (h.startsWith('[') || h.includes(':')) return true;   // IPv6 literal: no se acepta
  const m = h.match(IPV4);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  return /^\d+$/.test(h.replace(/\./g, ''));   // «2130706433» y otras formas numéricas de una IP
}
/** '' si la dirección sirve como servidor MCP remoto; si no, el texto del error. */
export function endpointError(url) {
  const s = String(url ?? '').trim();
  if (!s) return 'Escribí la dirección del servidor.';
  if (s.length > URL_MAX) return `La dirección puede tener hasta ${URL_MAX} caracteres.`;
  let u; try { u = new URL(s); } catch { return 'La dirección no es válida. Tiene que empezar con https://.'; }
  if (u.protocol !== 'https:') return 'La dirección tiene que empezar con https://.';
  if (u.username || u.password) return 'La dirección no puede llevar usuario ni contraseña: el token se carga aparte.';
  if (isPrivateHost(u.hostname)) return 'La dirección tiene que ser un servidor público de internet.';
  return '';
}
/** Errores de una conexión por campo: { provider, name, endpoint_url }. Vacío si está bien. */
export function connectionErrors(c) {
  const e = {}, p = providerOf(c?.provider), name = String(c?.name ?? '').trim();
  if (!p) e.provider = 'Elegí qué querés conectar.';
  else if (!p.available) e.provider = p.label + ' todavía no se puede conectar desde acá.';
  if (!name) e.name = 'Ponele un nombre a la conexión.';
  else if (name.length > NAME_MAX) e.name = `El nombre puede tener hasta ${NAME_MAX} caracteres.`;
  if (p?.id === 'mcp') { const u = endpointError(c.endpoint_url); if (u) e.endpoint_url = u; }
  return e;
}
/** '' o el error del token que pega la persona. */
export function tokenError(token) {
  const t = String(token ?? '').trim();
  if (!t) return 'Pegá el token.';
  if (t.length < TOKEN_MIN) return 'El token es demasiado corto.';
  if (t.length > TOKEN_MAX) return 'El token es demasiado largo.';
  if (/[\r\n]/.test(t)) return 'El token tiene que ir en una sola línea.';
  return '';
}
/** Errores de una cuenta externa: { external_id, name }. */
export function accountErrors(a) {
  const e = {}, id = String(a?.external_id ?? '').trim(), name = String(a?.name ?? '').trim();
  if (!id) e.external_id = 'Escribí el identificador de la cuenta.';
  else if (id.length > EXTERNAL_ID_MAX) e.external_id = `El identificador puede tener hasta ${EXTERNAL_ID_MAX} caracteres.`;
  if (name.length > NAME_MAX) e.name = `El nombre puede tener hasta ${NAME_MAX} caracteres.`;
  return e;
}

// ---------------------------------------------------------------- estado
/** Estado que se muestra: needs_secret (falta el token) · untested · ok · error. */
export function connectionStatus(c) {
  if (!c?.secret_set_at) return 'needs_secret';
  if (c.last_check_ok == null) return 'untested';
  return c.last_check_ok ? 'ok' : 'error';
}
export const STATUS_TEXT = { needs_secret: 'Falta el token', untested: 'Sin probar', ok: 'Conectada', error: 'Con error' };
export const STATUS_TONE = { needs_secret: 'warn', untested: 'muted', ok: 'ok', error: 'danger' };

// ---------------------------------------------------------------- MCP (JSON-RPC sobre Streamable HTTP)
export const MCP_PROTOCOL = '2025-06-18';
export const mcpHeaders = token => ({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + token });
export const mcpInitialize = (id = 1) => ({ jsonrpc: '2.0', id, method: 'initialize',
  params: { protocolVersion: MCP_PROTOCOL, capabilities: {}, clientInfo: { name: 'growthfy', version: '1' } } });
export const mcpInitialized = () => ({ jsonrpc: '2.0', method: 'notifications/initialized' });
export const mcpListTools = (id = 2) => ({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });
/**
 * Lee la respuesta de un servidor MCP (JSON o un flujo SSE con líneas «data: {…}») y devuelve el mensaje JSON-RPC con ese `id`.
 * Lanza un Error con texto para la persona si el servidor respondió otra cosa o un error.
 */
export function parseMcpResponse(text, contentType, id) {
  const raw = String(text ?? '');
  let msgs = [];
  if (/text\/event-stream/i.test(contentType || '')) {
    for (const block of raw.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      if (!data) continue;
      try { msgs.push(JSON.parse(data)); } catch { /* un evento que no es JSON no interesa */ }
    }
  } else {
    let j; try { j = JSON.parse(raw); } catch { throw new Error('El servidor no respondió como un servidor MCP.'); }
    msgs = Array.isArray(j) ? j : [j];
  }
  const m = msgs.find(x => x && typeof x === 'object' && x.id === id);
  if (!m) throw new Error('El servidor no respondió como un servidor MCP.');
  if (m.error) throw new Error('El servidor respondió con un error: ' + clip(m.error.message || 'sin detalle', 200));
  return m.result ?? {};
}
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
/** Herramientas de un `tools/list` → [{ name, description }] (hasta MAX_TOOLS, textos recortados). */
export function toolsFrom(result) {
  const list = Array.isArray(result?.tools) ? result.tools : [];
  return list.filter(t => t && typeof t.name === 'string' && t.name.trim()).slice(0, MAX_TOOLS).map(t => ({ name: clip(t.name, 120), description: clip(t.description, 240) }));
}
/** Texto de una falla de HTTP al probar la conexión. */
export function httpFailure(status) {
  if (status === 401 || status === 403) return 'El servidor rechazó el token (' + status + '). Revisá que esté vigente y tenga permisos.';
  if (status === 404) return 'En esa dirección no hay un servidor MCP (404). Revisá la dirección.';
  if (status === 429) return 'El servidor pidió esperar (429). Probá de nuevo en unos minutos.';
  if (status >= 500) return 'El servidor falló (' + status + '). Probá de nuevo más tarde.';
  return 'El servidor respondió ' + status + '.';
}
/** Resumen de una prueba exitosa. */
export const checkMessage = (serverName, tools) => `Conectó con ${clip(serverName || 'el servidor', 80)}: ${tools.length === 1 ? '1 herramienta' : tools.length + ' herramientas'}.`;
/** «…a1b2»: los últimos caracteres de un token, para reconocerlo sin mostrarlo. */
export const tokenHint = token => { const t = String(token ?? '').trim(); return t.length >= 12 ? '…' + t.slice(-4) : '…'; };
