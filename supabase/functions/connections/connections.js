// Conexiones de la agencia con servicios externos (docs/CONNECTORS.md, docs/DATA-MODEL.md → «Conexiones»): funciones puras, sin DOM ni red.
// Las usan el módulo Conexiones, la demo, los tests (tests/connections.test.mjs) y la Edge Function `connections`
// (copia idéntica en supabase/functions/connections/connections.js).
//
// Una conexión es de la agencia (no de una persona). Su credencial nunca vuelve al navegador: la cifra y la guarda la Edge Function.
// Cada conexión puede tener cuentas externas (connection_account) asignadas a un cliente: así un dato que llega de afuera sabe de quién es.

/**
 * Catálogo de proveedores. `auth`: cómo se conecta ('token' = la agencia pega una credencial; 'oauth' = inicia sesión en el proveedor).
 * `available: false` = todavía no se puede conectar desde Growthfy (se muestra como «Próximamente»).
 * `syncs: true` = además trae datos a Growthfy (KPIs del cliente) de las cuentas asignadas.
 * `accountLabel` / `accountHint`: cómo se llama una cuenta externa de ese proveedor y de dónde se saca su identificador.
 */
export const PROVIDERS = [
  { id: 'mcp', label: 'Servidor MCP', auth: 'token', available: true, icon: 'link',
    hint: 'Cualquier servidor MCP remoto (HTTPS) con token: el oficial de Meta Ads, Windsor.ai, Porter Metrics, Supermetrics o uno propio.',
    accountLabel: 'Cuenta', accountHint: 'El identificador de la cuenta en ese servicio (por ejemplo, el id de la cuenta publicitaria).' },
  { id: 'search_console', label: 'Google Search Console', auth: 'oauth', available: true, icon: 'search', syncs: true,
    hint: 'Iniciás sesión con Google (solo lectura), asignás cada sitio a un cliente y Growthfy guarda sus clics e impresiones de cada mes en los KPIs del cliente (canal SEO).',
    accountLabel: 'Sitio', accountHint: 'Los sitios se leen solos de la cuenta de Google que conectaste.' },
  { id: 'ga4', label: 'Google Analytics 4', auth: 'oauth', available: true, icon: 'chart', syncs: true,
    hint: 'Iniciás sesión con Google (solo lectura), asignás cada propiedad a un cliente y Growthfy guarda sus sesiones, eventos clave e ingresos de cada mes en los KPIs del cliente (canal Sitio web).',
    accountLabel: 'Propiedad', accountHint: 'Las propiedades se leen solas de la cuenta de Google que conectaste.' },
  { id: 'google_ads', label: 'Google Ads', auth: 'oauth', available: true, icon: 'megaphone', syncs: true,
    hint: 'Iniciás sesión con Google, asignás cada cuenta publicitaria a un cliente y Growthfy guarda su inversión, impresiones, clics y conversiones de cada mes en los KPIs del cliente (canal Google Ads). Growthfy solo lee: nunca cambia campañas.',
    accountLabel: 'Cuenta', accountHint: 'Las cuentas se leen solas de la cuenta de Google que conectaste.' },
  { id: 'meta_ads', label: 'Meta Ads', auth: 'oauth', available: true, icon: 'megaphone', syncs: true,
    hint: 'Iniciás sesión con Facebook (solo lectura), asignás cada cuenta publicitaria a un cliente y Growthfy guarda su inversión, impresiones, clics, leads y compras de cada mes en los KPIs del cliente (canal Meta Ads).',
    accountLabel: 'Cuenta publicitaria', accountHint: 'Las cuentas publicitarias se leen solas de la cuenta de Meta que conectaste.' },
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
  else if (p?.available && p.auth === 'oauth' && !c?.id) e.provider = p.label + ' se conecta iniciando sesión, no con un formulario.';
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
/** En una conexión que se autoriza iniciando sesión (OAuth) no hay token que pegar: lo que falta es conectar la cuenta. */
export const statusText = c => (connectionStatus(c) === 'needs_secret' && providerOf(c?.provider)?.auth === 'oauth' ? 'Falta conectar la cuenta' : STATUS_TEXT[connectionStatus(c)]);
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
export const MAX_SCHEMA_BYTES = 8000;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Esquema de entrada que se guarda de una herramienta: el del servidor si es un objeto de tamaño razonable; si no, uno abierto. */
function schemaOf(t) {
  const s = t.inputSchema;
  if (!isObj(s) || s.type !== 'object') return { type: 'object' };
  try { return JSON.stringify(s).length <= MAX_SCHEMA_BYTES ? s : { type: 'object' }; } catch { return { type: 'object' }; }
}
/**
 * Herramientas de un `tools/list` → [{ name, description, input_schema, read_only }] (hasta MAX_TOOLS, textos recortados).
 * `read_only` solo es true si el servidor lo declara (`annotations.readOnlyHint === true`): ante la duda, la herramienta puede modificar datos.
 */
export function toolsFrom(result) {
  const list = Array.isArray(result?.tools) ? result.tools : [];
  return list.filter(t => t && typeof t.name === 'string' && t.name.trim()).slice(0, MAX_TOOLS)
    .map(t => ({ name: clip(t.name, 120), description: clip(t.description, 240), input_schema: schemaOf(t), read_only: t.annotations?.readOnlyHint === true }));
}

// ---------------------------------------------------------------- herramientas externas para el asistente
// El servidor MCP de Growthfy puede ofrecerle a la IA las herramientas de una conexión, con el nombre «<slug>__<herramienta>».
// `slug` identifica a la conexión (connection.slug: sale del nombre al crearla y no cambia más, así los nombres son estables).
export const SLUG_MAX = 16, EXTERNAL_SEP = '__';
export const EXTERNAL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Slug de una conexión a partir de su nombre: minúsculas, lo que no sea a–z ni 0–9 pasa a «_» (misma regla que private.connection_slug). */
export function slugFrom(name) {
  const s = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, SLUG_MAX).replace(/_+$/, '');
  return s || 'conexion';
}
/** Nombre con el que la IA ve una herramienta externa; null si no entra en las reglas de nombres de herramientas (64 caracteres, a–z 0–9 _ -). */
export function externalToolName(slug, tool) {
  const n = slug + EXTERNAL_SEP + tool;
  return EXTERNAL_NAME_RE.test(n) && !String(tool).startsWith('_') ? n : null;
}
/** «meta_ads__get_insights» → { slug, tool }; null si no es el nombre de una herramienta externa. */
export function splitExternalName(name) {
  const s = String(name ?? ''), i = s.indexOf(EXTERNAL_SEP);
  return i > 0 && i + EXTERNAL_SEP.length < s.length ? { slug: s.slice(0, i), tool: s.slice(i + EXTERNAL_SEP.length) } : null;
}
/** ¿El asistente puede ofrecer esta herramienta? De lectura, siempre que la conexión esté habilitada; las demás, solo si además se permite modificar. */
export const toolOffered = (conn, tool) => !!conn?.assistant_enabled && (tool.read_only === true || !!conn.assistant_write);
export const MAX_RESULT_CHARS = 60000;
/**
 * Resultado de un `tools/call` remoto → { content: [{ type: 'text', text }], isError }. Solo texto (lo demás se nombra y se omite) y con tope
 * de tamaño: lo que vuelve de un servicio externo es contenido no confiable y no tiene por qué entrar entero en la conversación.
 */
export function toolContent(result) {
  const items = Array.isArray(result?.content) ? result.content : [];
  let left = MAX_RESULT_CHARS, truncated = false; const content = [];
  for (const it of items) {
    let text = it?.type === 'text' && typeof it.text === 'string' ? it.text : `[contenido de tipo ${clip(it?.type || 'desconocido', 30)} omitido]`;
    if (text.length > left) { text = text.slice(0, left); truncated = true; }
    left -= text.length;
    if (text) content.push({ type: 'text', text });
    if (truncated) break;
  }
  if (!content.length && isObj(result?.structuredContent)) { const t = JSON.stringify(result.structuredContent); truncated = t.length > MAX_RESULT_CHARS; content.push({ type: 'text', text: t.slice(0, MAX_RESULT_CHARS) }); }
  if (truncated) content.push({ type: 'text', text: '[respuesta recortada: el servicio devolvió más datos de los que se muestran]' });
  if (!content.length) content.push({ type: 'text', text: '(sin contenido)' });
  return { content, isError: result?.isError === true };
}
export const mcpCallTool = (name, args, id = 3) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args ?? {} } });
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
