// Módulo Conexiones: la agencia conecta servicios externos (servidores MCP remotos con token, y Search Console, GA4, Google Ads y Meta Ads iniciando sesión)
// y dice a qué cliente pertenece cada cuenta externa.
// Contrato: supabase/migrations/20261127000100_connections.sql (connection, connection_account) y la Edge Function `connections`
// (set_secret, test). El token nunca vuelve al navegador: acá vive solo mientras se envía. Reglas y catálogo: js/data/connections.js.
// Asistente de IA (supabase/migrations/20261128000100_assistant_external.sql): cada conexión se puede habilitar para que la IA conectada al
// MCP de Growthfy use sus herramientas («<slug>__<herramienta>»); las que modifican datos piden un permiso aparte.
// Servicios de Google (auth 'oauth'): se conectan iniciando sesión (oauth_start → Google → vuelve a `#/conexiones?google=…`), sus cuentas se
// leen solas y `sync` guarda sus datos en los KPIs de cada cliente asignado. Search Console (20261201000100_search_console.sql,
// js/data/search-console.js): sitios → clics e impresiones, canal SEO. Google Analytics 4 (20261202000100_ga4.sql, js/data/ga4.js):
// propiedades → sesiones, eventos clave e ingresos, canal Sitio web. Los textos de cada uno salen de providerText().
import { app, LABELS, emitChange, demo, db, check, helpers, register, instanceOf, guardDialog, closeGuarded, focusFirstError, tid, shortcutBlocked, functionError, isDenied, MISSING_CODES } from '../core.js';
import { table, demoHas, deny, delay, fail, nowIso, demoMeId, demoToday, demoSettings } from '../demo/db.js';
import { CONNECTIONS_PERMS } from '../rbac.js';
import * as C from '../data/connections.js';
import * as G from '../data/search-console.js';
import * as GA from '../data/ga4.js';
import * as ADS from '../data/google-ads.js';
import * as META from '../data/meta-ads.js';

// Las administra quien tiene conexiones:manage o agencia:manage (20261218000100_no_money): no hace falta configurar la agencia.
const MANAGE = CONNECTIONS_PERMS;
const requirePerm = (perms, msg) => { if (!perms.some(demoHas)) deny(msg); };
const MIGRATION = '20261127000100_connections.sql';
const ASSISTANT_MIGRATION = '20261128000100_assistant_external.sql';
const NO_PERM = 'No tenés permiso para administrar las conexiones.';
const DUP_NAME = 'Ya hay una conexión con ese nombre.';
const DUP_ACCOUNT = 'Esa cuenta ya está cargada en esta conexión.';
const MAX_CONN = `Llegaste al máximo de ${C.MAX_CONNECTIONS} conexiones. Quitá una para sumar otra.`;
const MAX_ACC = `Llegaste al máximo de ${C.MAX_ACCOUNTS} cuentas en esta conexión.`;
const NO_TOKEN = 'Falta cargar el token de esta conexión.';
const GONE = 'La conexión no existe.';
/** Con quién se inicia sesión para ese proveedor («Google» si no dice otra cosa). */
export const brandOf = providerId => OAUTH_TEXT[providerId]?.brand || 'Google';
const noAccount = providerId => `Falta conectar la cuenta de ${brandOf(providerId)}.`;
const NOT_YET = 'Ese servicio todavía no se puede conectar.';
const SEP = '\u00a0· ';
const SEP_PLAIN = ' · ';   // el de los nombres que arma la base («Search Console · cuenta»)
const NO_SYNC = 'Esta conexión no trae datos a Growthfy.';
/** Por qué el asistente no ofrece una herramienta (toolRow().why → texto). */
export const TOOL_WHY = { name: 'el nombre no es compatible', disabled: 'la conexión no está habilitada', write: 'no se permite modificar datos',
  token: 'falta cargar el token', check: 'la última prueba falló' };
/** Por qué el asistente no ve una conexión aunque esté habilitada (assistantBlock() → texto). */
export const BLOCK_TEXT = { token: 'falta cargar el token', check: 'la última prueba falló' };

// ---------------------------------------------------------------- funciones puras (tests/connections.test.mjs)
/** Host de una dirección («mcp.windsor.ai»); '' si no se puede leer. */
export function hostOf(url) { try { return new URL(String(url ?? '').trim()).host; } catch { return ''; } }
const norm = s => String(s ?? '').trim().toLowerCase();
/** Cuentas por conexión: { [connection_id]: { total, unassigned } }. */
export function accountCounts(accounts = []) {
  const m = {};
  for (const a of accounts) { const k = (m[a.connection_id] ||= { total: 0, unassigned: 0 }); k.total++; if (!a.client_id) k.unassigned++; }
  return m;
}
/** «3 herramientas · 3 cuentas · 1 sin asignar» (sin herramientas no las nombra; sin cuentas lo dice). */
export function countsText({ tools = 0, accounts = 0, unassigned = 0 } = {}) {
  const n = (v, one, other) => v + ' ' + (v === 1 ? one : other);
  return [tools ? n(tools, 'herramienta', 'herramientas') : '', accounts ? n(accounts, 'cuenta', 'cuentas') : 'Sin cuentas', unassigned ? unassigned + ' sin asignar' : ''].filter(Boolean).join(SEP);
}
/**
 * Lo propio de cada servicio que se conecta iniciando sesión: cómo se llaman sus cuentas (`one`/`many`, `fem` = género), el servicio
 * (`service`), el nombre que la base le pone a la conexión (`prefix` + « · cuenta de Google»), qué datos trae (`data`) y a qué canal de KPIs. `writeScope`: el permiso que da Google no es de solo lectura. `brand`: con quién se inicia sesión («Google» si no lo dice). `expires`: el acceso vence y hay que renovarlo.
 * Los sustantivos son los mismos que usan los mensajes del servidor (SC_DRIVER / GA4_DRIVER).
 */
const OAUTH_TEXT = {
  search_console: { one: 'sitio', many: 'sitios', fem: false, service: 'Search Console', prefix: 'Search Console', data: 'los clics y las impresiones', channel: 'seo' },
  ga4: { one: 'propiedad', many: 'propiedades', fem: true, service: 'Google Analytics 4', prefix: 'Google Analytics', data: 'las sesiones, los eventos clave y los ingresos', channel: 'web' },
  google_ads: { one: 'cuenta', many: 'cuentas', fem: true, service: 'Google Ads', prefix: 'Google Ads', data: 'la inversión, las impresiones, los clics, las conversiones y su valor', channel: 'google', writeScope: true },
  meta_ads: { one: 'cuenta publicitaria', many: 'cuentas publicitarias', fem: true, service: 'Meta Ads', prefix: 'Meta Ads', data: 'la inversión, las impresiones, los clics en el enlace, los leads, las compras y su valor', channel: 'meta', brand: 'Meta', expires: true },
};
const ACCOUNT_TEXT = { one: 'cuenta', many: 'cuentas', fem: true, service: '', prefix: '', data: 'los datos', channel: '' };
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
/**
 * Textos de un proveedor para la pantalla, con el género resuelto («un sitio» / «una propiedad», «Todos los sitios…» / «Todas las propiedades…»).
 * Un proveedor sin entrada propia (un servidor MCP, uno desconocido) habla de «cuentas».
 */
export function providerText(providerId) {
  const p = C.providerOf(providerId), b = OAUTH_TEXT[providerId] || ACCOUNT_TEXT, { one, many, fem } = b;
  const service = b.service || p?.label || 'el servicio', channel = LABELS.kpiChannel[b.channel] || '';
  const a = (fem ? 'una ' : 'un ') + one, the = (fem ? 'la ' : 'el ') + one, thePlural = (fem ? 'las ' : 'los ') + many, each = 'cada ' + one, eachOne = fem ? 'cada una' : 'cada uno';
  const count = n => (n === 1 ? '1 ' + one : n + ' ' + many), brand = b.brand || 'Google';
  return {
    brand, accountTitle: 'Cuenta de ' + brand, connectWith: 'Conectar con ' + brand, opening: `Abriendo ${brand}…`,
    one, many, fem, a, the, thePlural, each, eachOne, count, service, prefix: b.prefix || p?.label || '', channel,
    title: cap(many), none: 'Sin ' + many,
    /** «1 sitio sin asignar de 3: todavía no trae datos» / «Todas las propiedades están asignadas a un cliente». */
    assignment: (unassigned, total) => (unassigned ? `${count(unassigned)} sin asignar de ${total}: todavía no trae datos`
      : `${fem ? 'Todas' : 'Todos'} ${thePlural} están ${fem ? 'asignadas' : 'asignados'} a un cliente`),
    listHelp: `Son ${thePlural} de ${service} de esa cuenta: se leen ${fem ? 'solas' : 'solos'}. Asigná ${eachOne} a un cliente: solo ${thePlural} ${fem ? 'asignadas' : 'asignados'} traen datos.`,
    listEmpty: `Todavía no hay ${many}. Tocá «Actualizar ${many}» para ${fem ? 'leerlas' : 'leerlos'} de la cuenta de ${brand}.`,
    listOff: `${cap(thePlural)} aparecen acá cuando conectás la cuenta de ${brand}.`,
    connectFirst: `Conectá la cuenta para leer sus ${many}.`, connectToRead: `Conectá la cuenta de ${brand} para traer sus ${many}.`,
    refresh: 'Actualizar ' + many, refreshed: `${cap(many)} ${fem ? 'actualizadas' : 'actualizados'}`, refreshFailed: `No se pudieron leer ${thePlural}`,
    /** Los mismos mensajes que refreshSites y syncConnection con el driver del servicio. */
    checkMessage: n => `Conectó con ${brand}: ${count(n)}.`, noAssigned: `Asigná al menos ${a} a un cliente para traer sus datos.`,
    reconnectHelp: b.expires ? 'Meta solicita acceso a los datos de anuncios y permiso para publicar en Facebook e Instagram. El acceso vence cada 60 días aproximadamente. Si falta un destino o el acceso venció, volvé a conectar con la misma cuenta y autorizá las páginas que usás. Se conservan los clientes asignados.'
      : `${b.writeScope ? 'Google no ofrece un permiso de solo lectura para ' + service + ': Growthfy solo consulta datos y nunca cambia campañas.' : 'El permiso es de solo lectura.'} Volvé a conectar si Google dejó de reconocer el acceso (por ejemplo, si lo quitaste desde tu cuenta de Google): iniciá sesión con la misma cuenta y ${thePlural} y sus clientes quedan como están.`,
    dataHelp: `Guarda ${b.data} de cada mes (los últimos 12 y el mes en curso) en los KPIs del cliente${channel ? ', canal ' + channel : ''}: se ven en Reportes → KPIs y en la ficha del cliente. Nunca pisa un mes que alguien cargó a mano, y se actualiza sola todos los días.`,
    clientOf: name => `Cliente de${fem ? ' la' : 'l'} ${one} ${name}`, removeLabel: name => `Quitar ${the} ${name}`, removeTitle: `Quitar ${the} de la lista`,
    removed: `${cap(one)} ${fem ? 'quitada' : 'quitado'}`,
    /** Lo que se borra al quitar la conexión (va después de «Nombre: »). */
    deleteText: n => `se borran el acceso a la cuenta de ${brand} y sus ${many}${n ? ` (${count(n)}, con el cliente que tenían asignado)` : ''}, y se dejan de traer datos. Los que ya se guardaron en los KPIs de los clientes quedan.`,
    /** Toast al volver de Google con la cuenta conectada, según cuántas cuentas se leyeron y cuántas faltan asignar. */
    connected: (total, unassigned) => (!total ? `Todavía no se leyeron sus ${many}: tocá «Actualizar ${many}» y después asigná ${eachOne} a un cliente.`
      : unassigned ? `Ahora asigná ${each} a un cliente: solo ${thePlural} ${fem ? 'asignadas' : 'asignados'} traen datos.` : `${fem ? 'Todas' : 'Todos'} sus ${many} ya están ${fem ? 'asignadas' : 'asignados'} a un cliente.`),
    connectLabel: 'Conectar ' + (p?.label || 'el servicio'),
  };
}
/** Proveedores que hoy se conectan iniciando sesión (para el menú «Conectar», el estado vacío y ⌘K). */
export const oauthProviders = () => C.PROVIDERS.filter(p => p.available && p.auth === 'oauth');
/** «3 sitios · 1 sin asignar» / «2 propiedades»; sin ninguna lo dice. */
export function sitesText({ accounts = 0, unassigned = 0 } = {}, providerId = 'search_console') {
  const t = providerText(providerId);
  return [accounts ? t.count(accounts) : t.none, unassigned ? unassigned + ' sin asignar' : ''].filter(Boolean).join(SEP);
}
/** ¿La conexión se autoriza iniciando sesión en el proveedor (sin dirección ni token)? */
export const isOauth = c => C.providerOf(c?.provider)?.auth === 'oauth';
/**
 * Resultado de la vuelta de Google leído de la ruta («#/conexiones?google=ok&id=…»): { result: 'ok' | 'cancelada' | 'error', id } o null si la
 * ruta no trae ninguno. Un valor desconocido cuenta como error; el `id` solo acompaña a `ok`.
 */
export function googleReturn(hash) {
  const [path, query = ''] = String(hash ?? '').replace(/^#\/?/, '').split('?');
  if (path.split('/')[0] !== 'conexiones') return null;
  const q = new URLSearchParams(query);
  if (!q.has('google')) return null;
  const result = ['ok', 'cancelada'].includes(q.get('google')) ? q.get('google') : 'error';
  return { result, id: result === 'ok' ? q.get('id') || null : null, ...(q.get('via') === 'meta' ? { via: 'meta' } : {}) };   // `via`: la vuelta fue de Meta, no de Google
}
/** La misma ruta sin el resultado de Google (para que no se repita al refrescar); lo demás de la dirección se conserva. */
export function withoutGoogleReturn(hash) {
  const [path, query = ''] = String(hash ?? '').split('?');
  const q = new URLSearchParams(query); q.delete('google'); q.delete('id'); q.delete('via');
  const rest = q.toString();
  return path + (rest ? '?' + rest : '');
}
/**
 * Última sincronización para mostrar: { ok, label, message, at } con la palabra del resultado («Sincronizó bien» / «Falló»); null si nunca corrió.
 */
export function lastSync(c) {
  if (!c?.last_sync_at) return null;
  const ok = c.last_sync_ok === true;
  return { ok, label: ok ? 'Sincronizó bien' : 'Falló', message: c.last_sync_message || (ok ? 'Se guardaron los datos.' : 'No se pudieron traer los datos.'), at: c.last_sync_at };
}
/**
 * ¿Se puede sincronizar? { can, reason, assigned }: hace falta la cuenta conectada y al menos un sitio (o propiedad) asignado a un cliente sin archivar
 * (las mismas reglas y textos que syncConnection). `clients` es opcional: sin la lista, todo cliente asignado cuenta.
 */
export function syncState(conn, accounts = [], clients = null) {
  const archived = new Set((clients || []).filter(c => c.archived_at).map(c => c.id));
  const assigned = accounts.filter(a => a.connection_id === conn?.id && a.client_id && !archived.has(a.client_id)).length;
  const reason = !conn?.secret_set_at ? noAccount(conn?.provider) : !assigned ? providerText(conn.provider).noAssigned : '';
  return { can: !reason, reason, assigned };
}
/** Clics e impresiones de ejemplo de un sitio en un mes: deterministas (salen del sitio y del mes) y con clics ≤ impresiones. */
export function demoTotals(siteId, period) {
  let h = 2166136261;
  for (const ch of siteId + '|' + period) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  const impressions = 4000 + (h % 36000), clicks = Math.min(impressions, Math.round(impressions * (0.02 + ((h >>> 8) % 40) / 1000)));
  return { clicks, impressions };
}
/**
 * Sesiones, eventos clave e ingresos de ejemplo de una propiedad de GA4 en un mes, con la forma de totalsFromReport: deterministas (salen de
 * la propiedad y del mes), con eventos clave ≤ sesiones e ingresos en la moneda que se le pasa.
 */
export function demoGa4Totals(propertyId, period, currency = 'ARS') {
  let h = 2166136261;
  for (const ch of propertyId + '|' + period) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  const sessions = 2500 + (h % 21500), conversions = Math.min(sessions, Math.round(sessions * (0.008 + ((h >>> 8) % 30) / 1000)));
  const ticket = currency === 'ARS' ? 14000 + ((h >>> 16) % 26000) : 35 + ((h >>> 16) % 85);
  return { sessions, conversions, revenue_cents: conversions * ticket * 100, currency };
}
/**
 * Inversión, impresiones, clics, conversiones y valor de ejemplo de una cuenta de Google Ads en un mes, con la forma de totalsFromRows:
 * deterministas (salen de la cuenta y del mes), con clics ≤ impresiones y conversiones ≤ clics, en la moneda que se le pasa.
 */
export function demoAdsTotals(accountId, period, currency = 'ARS') {
  let h = 2166136261;
  for (const ch of accountId + '|' + period) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  const impressions = 30000 + (h % 170000), clicks = Math.round(impressions * (0.015 + ((h >>> 8) % 35) / 1000)), conversions = Math.round(clicks * (0.02 + ((h >>> 14) % 40) / 1000));
  const cpc = currency === 'ARS' ? 90 + ((h >>> 18) % 160) : 0.4 + ((h >>> 18) % 16) / 10, ticket = currency === 'ARS' ? 22000 + ((h >>> 22) % 30000) : 45 + ((h >>> 22) % 90);
  return { spend_cents: Math.round(clicks * cpc * 100), impressions, clicks, conversions, revenue_cents: conversions * ticket * 100, currency };
}
/**
 * Inversión, impresiones, clics en el enlace, leads, compras y valor de ejemplo de una cuenta publicitaria de Meta en un mes, con la forma de
 * totalsFromInsights: deterministas (salen de la cuenta y del mes), con clics ≤ impresiones, en la moneda que se le pasa.
 */
export function demoMetaTotals(accountId, period, currency = 'ARS') {
  let h = 2166136261;
  for (const ch of accountId + '|' + period) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
  const impressions = 60000 + (h % 340000), clicks = Math.round(impressions * (0.006 + ((h >>> 8) % 20) / 1000)), leads = Math.round(clicks * (0.01 + ((h >>> 13) % 30) / 1000)), conversions = Math.round(clicks * (0.005 + ((h >>> 17) % 20) / 1000));
  const cpm = currency === 'ARS' ? 1800 + ((h >>> 20) % 2600) : 3 + ((h >>> 20) % 9), ticket = currency === 'ARS' ? 20000 + ((h >>> 24) % 28000) : 40 + ((h >>> 24) % 80);
  return { spend_cents: Math.round((impressions / 1000) * cpm * 100), impressions, clicks, leads, conversions, revenue_cents: conversions * ticket * 100, currency };
}
/**
 * Vencimiento del acceso para mostrar: { expired, soon, text } o null si la conexión no vence (Google) o no lo dice.
 * `soon`: faltan 7 días o menos (la renovación automática ya debería haber pasado: conviene volver a conectar).
 */
export function accessExpiry(c, now = Date.now()) {
  const at = Date.parse(c?.secret_expires_at || ''); if (!c?.secret_set_at || !Number.isFinite(at)) return null;
  const days = Math.ceil((at - now) / 86400000), brand = brandOf(c.provider);
  if (days <= 0) return { expired: true, soon: false, text: `El acceso de ${brand} venció. Volvé a conectar la cuenta para seguir trayendo datos.` };
  return { expired: false, soon: days <= 7, text: days <= 7 ? `El acceso de ${brand} vence ${days === 1 ? 'mañana' : 'en ' + days + ' días'}. Volvé a conectar la cuenta para no dejar de traer datos.`
    : `El acceso de ${brand} vence en ${days} días; Growthfy intenta renovarlo solo.` };
}
/** ¿La fila trae las columnas del asistente? (false = la base todavía no tiene la migración 20261128000100_assistant_external). */
export const hasAssistant = c => typeof c?.slug === 'string' && !!c.slug && typeof c.assistant_enabled === 'boolean';
/** ¿El error dice que falta una columna? (Postgres 42703, PostgREST PGRST204): la migración del asistente no está aplicada. */
export const isMissingColumn = e => ['42703', 'PGRST204'].includes(e?.code);
/** Por qué el asistente no ve la conexión aunque esté habilitada: 'token' (no tiene) · 'check' (la última prueba falló) · '' (la ve). */
export const assistantBlock = c => (!c?.secret_set_at ? 'token' : c.last_check_ok === false ? 'check' : '');
/**
 * Fila de una herramienta para mostrar: { name, description, readOnly, offered, why, reason, aiName }.
 * `offered`: el asistente la ofrece hoy (a un token de IA con los permisos que hagan falta). Si no, `why` es la clave del motivo y `reason` su texto.
 * `aiName`: el nombre con el que la ve la IA; null si no se ofrece.
 */
export function toolRow(conn, tool) {
  const name = String(tool?.name ?? ''), readOnly = tool?.read_only === true, ai = conn?.slug ? C.externalToolName(conn.slug, name) : null;
  const why = !ai ? 'name' : !conn.assistant_enabled ? 'disabled' : !C.toolOffered(conn, tool) ? 'write' : assistantBlock(conn);
  return { name, description: tool?.description || '', readOnly, offered: !why, why, reason: why ? TOOL_WHY[why] : '', aiName: why ? null : ai };
}
export const toolRows = conn => (Array.isArray(conn?.tools) ? conn.tools : []).map(t => toolRow(conn, t));
/** Renglón del asistente en la lista: «Asistente: sí · 3 herramientas»; '' si la conexión no está habilitada (o la base no tiene la función). */
export function assistantSummary(c) {
  if (!hasAssistant(c) || !c.assistant_enabled) return '';
  const block = assistantBlock(c);
  if (block) return 'Asistente: no la ve (' + BLOCK_TEXT[block] + ')';
  const n = toolRows(c).filter(t => t.offered).length;
  return 'Asistente: sí' + SEP + (n ? n + (n === 1 ? ' herramienta' : ' herramientas') : 'sin herramientas');
}
/** Slug libre para una conexión nueva, como private.connection_slug: el del nombre y, si está tomado, «_2», «_3»… sin pasar de SLUG_MAX. */
export function freeSlug(name, taken = []) {
  const base = C.slugFrom(name), used = new Set(taken);
  let s = base;
  for (let n = 2; used.has(s); n++) s = base.slice(0, C.SLUG_MAX - ('_' + n).length).replace(/_+$/, '') + '_' + n;
  return s;
}
/** Lo que se guarda al mover un interruptor del asistente: solo esos dos campos, y «modificar» nunca queda encendido con la conexión apagada. */
export function assistantPatch(cur, x = {}) {
  const enabled = !!(x.assistant_enabled ?? cur?.assistant_enabled);
  return { assistant_enabled: enabled, assistant_write: enabled && !!(x.assistant_write ?? cur?.assistant_write) };
}
/**
 * Lo que muestra la lista de una conexión: estado (palabra + tono), proveedor, host, contadores y el renglón del asistente.
 * Una conexión con inicio de sesión (`oauth: true`: Search Console, GA4) muestra la cuenta (`account`), sus sitios o propiedades y la última sincronización
 * (`sync`, con la palabra del resultado adelante si falló) en vez de dirección y herramientas; el asistente no aplica.
 */
export function connectionSummary(c, counts = {}) {
  const status = C.connectionStatus(c), k = counts[c.id] || { total: 0, unassigned: 0 }, tools = Array.isArray(c.tools) ? c.tools.length : 0;
  const base = { status, statusText: C.statusText(c), tone: C.STATUS_TONE[status], provider: C.providerOf(c.provider)?.label || c.provider, accounts: k.total, unassigned: k.unassigned };
  if (isOauth(c)) {
    const s = lastSync(c);
    return { ...base, oauth: true, account: c.account_label || '', host: '', tools: 0, counts: sitesText({ accounts: k.total, unassigned: k.unassigned }, c.provider), assistant: '',
      sync: status === 'needs_secret' ? providerText(c.provider).connectToRead : !s ? 'Todavía no se sincronizó.' : (s.ok ? '' : 'La última sincronización falló: ') + s.message, syncAt: s?.at || null };
  }
  return { ...base, oauth: false, account: '', host: hostOf(c.endpoint_url), tools, counts: countsText({ tools, accounts: k.total, unassigned: k.unassigned }), assistant: assistantSummary(c), sync: '', syncAt: null };
}
/** Clientes a los que se puede asignar una cuenta: ni internos ni archivados, por nombre. El ya asignado se conserva aunque esté archivado. */
export function clientChoices(clients = [], currentId = null) {
  return clients.filter(c => !c.is_internal && (!c.archived_at || c.id === currentId))
    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'es'))
    .map(c => ({ id: c.id, label: c.name + (c.archived_at ? ' (archivado)' : '') }));
}
/** ¿Guardar este borrador borra el token y la última prueba? (cambió la dirección de una conexión que ya tiene token). */
export function losesToken(saved, draft) {
  return !!saved?.secret_set_at && String(draft?.endpoint_url ?? '').trim() !== String(saved.endpoint_url ?? '').trim();
}
/** ¿Ya hay otra conexión con ese nombre? (sin distinguir mayúsculas ni espacios de los bordes, como el índice de la base). */
export const nameTaken = (list, name, exceptId = null) => list.some(c => c.id !== exceptId && norm(c.name) === norm(name));
/** Texto de un error al escribir (`kind`: 'connection' | 'account'): permiso, duplicado, o null si es otro error. */
export function writeError(e, kind = 'connection') {
  if (isDenied(e)) return NO_PERM;
  if (e?.code === '23505') return kind === 'account' ? DUP_ACCOUNT : DUP_NAME;
  return null;
}
/** Cuentas de una conexión: primero las sin asignar, después por nombre o identificador. */
export function sortAccounts(accounts = [], connectionId) {
  const key = a => norm(a.name || a.external_id);
  return accounts.filter(a => a.connection_id === connectionId).sort((a, b) => (!!a.client_id - !!b.client_id) || key(a).localeCompare(key(b), 'es'));
}

// ---------------------------------------------------------------- acceso a datos
/** Llamada a la Edge Function connections; los errores vuelven con el texto de la función. */
async function fnCall(action, body) {
  const { data, error } = await db.functions.invoke('connections', { body: { action, ...body } });
  if (error) {
    const f = await functionError(error, 'connections');
    const e = new Error(f.message || error.message); e.code = f.status === 403 ? '42501' : '23514'; throw e;
  }
  return data;
}

const realApi = {
  async load() {
    const t = tid();
    const [connections, accounts] = await Promise.all([
      db.from('connection').select('*').eq('tenant_id', t).order('created_at'),
      db.from('connection_account').select('*').eq('tenant_id', t).order('created_at'),
    ]).then(r => r.map(check));
    // Los clientes solo hacen falta para asignar: sin permiso para verlos, la pantalla igual abre.
    let clients = [];
    try { clients = check(await db.from('client').select('id, name, is_internal, archived_at').eq('tenant_id', t).order('name')); } catch (_) { /* sin clientes */ }
    return { connections, accounts, clients };
  },
  async createConnection(x) { return check(await db.from('connection').insert({ provider: x.provider, name: x.name.trim(), endpoint_url: x.endpoint_url.trim() }).select().single()); },
  /** De una conexión con inicio de sesión solo se puede cambiar el nombre. */
  async updateConnection(id, x) {
    const patch = isOauth(x) ? { name: x.name.trim() } : { name: x.name.trim(), endpoint_url: x.endpoint_url.trim() };
    return check(await db.from('connection').update(patch).eq('tenant_id', tid()).eq('id', id).select().single());
  },
  async setAssistant(id, x) {
    return check(await db.from('connection').update({ assistant_enabled: !!x.assistant_enabled, assistant_write: !!x.assistant_enabled && !!x.assistant_write }).eq('tenant_id', tid()).eq('id', id).select().single());
  },
  async removeConnection(id) { check(await db.from('connection').delete().eq('tenant_id', tid()).eq('id', id).select('id').single()); },
  async setSecret(id, token) { return (await fnCall('set_secret', { connection_id: id, token })).connection; },
  async test(id) { return fnCall('test', { connection_id: id }); },
  /** Devuelve { url }: la dirección de Google donde la persona autoriza. Google la devuelve a esta misma página (`#/conexiones?google=…`). */
  async oauthStart(provider) { return fnCall('oauth_start', { provider, return_to: location.origin + location.pathname }); },
  async sync(id) { return fnCall('sync', { connection_id: id }); },
  async addAccount(x) {
    return check(await db.from('connection_account').insert({ connection_id: x.connection_id, external_id: x.external_id.trim(), name: x.name?.trim() || null, client_id: x.client_id || null }).select().single());
  },
  async setAccountClient(id, client_id) { return check(await db.from('connection_account').update({ client_id: client_id || null }).eq('tenant_id', tid()).eq('id', id).select().single()); },
  async removeAccount(id) { check(await db.from('connection_account').delete().eq('tenant_id', tid()).eq('id', id).select('id').single()); },
};

/** Herramientas de ejemplo para la primera prueba de una conexión de la demo. */
const DEMO_TOOLS = [
  { name: 'list_accounts', description: 'Cuentas a las que tiene acceso el token.', input_schema: { type: 'object' }, read_only: true },
  { name: 'get_report', description: 'Métricas de una cuenta en un rango de fechas.', read_only: true,
    input_schema: { type: 'object', properties: { account_id: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' } }, required: ['account_id'] } },
];
/** Cuenta y sitios de ejemplo de la demo al «iniciar sesión» en Google. */
export const DEMO_GOOGLE = { account: 'marketing@impulso.digital', sites: ['sc-domain:nomadehostels.com', 'https://www.estudiocontablerios.com.ar/', 'sc-domain:modaurbana.com.ar'], extra: 'sc-domain:sitio-de-ejemplo.com.ar' };
/** Propiedades de GA4 de ejemplo de esa misma cuenta (`extra`: la que aparece al actualizar una conexión que se quedó sin ninguna). */
export const DEMO_GA4 = { properties: [{ external_id: 'properties/287654310', name: 'Estudio Contable Ríos · Web' }, { external_id: 'properties/331902874', name: 'Moda Urbana · Tienda' },
  { external_id: 'properties/356710492', name: 'Nómade Hostels · Reservas' }], extra: { external_id: 'properties/400000001', name: 'Propiedad de ejemplo' } };
/** Cuentas de Google Ads de ejemplo de esa misma cuenta: una directa y dos a través de una cuenta administradora. */
export const DEMO_ADS = { accounts: [{ external_id: '4471029385', name: 'Moda Urbana · 447-102-9385' }, { external_id: '5820934716@9001234567', name: 'Nómade Hostels · 582-093-4716' },
  { external_id: '6139847205@9001234567', name: 'Sonrisa Dental · 613-984-7205' }], extra: { external_id: '7000000001', name: 'Cuenta de ejemplo · 700-000-0001' } };
/** Persona y cuentas publicitarias de ejemplo de la demo al «iniciar sesión» en Meta. */
export const DEMO_META = { account: 'Impulso Digital', accounts: [{ external_id: 'act_1203948571', name: 'Moda Urbana · 1203948571' }, { external_id: 'act_2948175630', name: 'Nómade Hostels · 2948175630' },
  { external_id: 'act_3371920485', name: 'Sonrisa Dental · 3371920485' }], extra: { external_id: 'act_4000000001', name: 'Cuenta de ejemplo · 4000000001' } };
const demoObservations = new Map();
const demoSite = s => ({ external_id: s, name: G.siteLabel(s) });
/**
 * Cómo simula la demo cada servicio de Google: sus cuentas de ejemplo, el canal y las columnas de kpi_snapshot que escribe, los totales de
 * una cuenta en un mes y cómo se suman por cliente (la misma función que usa el servidor). `source` de sus filas = el id del proveedor.
 */
const DEMO_OAUTH = {
  search_console: { accounts: () => DEMO_GOOGLE.sites.map(demoSite), extra: () => demoSite(DEMO_GOOGLE.extra), channel: 'seo', merge: G.SC_DRIVER.merge,
    totals: (id, period) => demoTotals(id, period), fields: r => ({ clicks: r.clicks, impressions: r.impressions }) },
  // Como put_kpis: sin moneda no hay ingresos, y la fila queda en la moneda de la agencia.
  ga4: { accounts: () => DEMO_GA4.properties, extra: () => DEMO_GA4.extra, channel: 'web', merge: GA.GA4_DRIVER.merge,
    totals: (id, period, currency) => demoGa4Totals(id, period, currency),
    fields: (r, currency) => ({ sessions: r.sessions, conversions: r.conversions, revenue_cents: r.currency ? r.revenue_cents : null, currency: r.currency || currency }) },
  meta_ads: { accounts: () => DEMO_META.accounts, extra: () => DEMO_META.extra, channel: 'meta', merge: META.META_DRIVER.merge, label: DEMO_META.account, days: 60,
    totals: (id, period, currency) => demoMetaTotals(id, period, currency),
    fields: (r, currency) => ({ spend_cents: r.spend_cents, impressions: r.impressions, clicks: r.clicks, leads: r.leads, conversions: r.conversions, revenue_cents: r.revenue_cents, currency: r.currency || currency }) },
  google_ads: { accounts: () => DEMO_ADS.accounts, extra: () => DEMO_ADS.extra, channel: 'google', merge: ADS.ADS_DRIVER.merge,
    totals: (id, period, currency) => demoAdsTotals(id, period, currency),
    fields: (r, currency) => ({ spend_cents: r.spend_cents, impressions: r.impressions, clicks: r.clicks, conversions: r.conversions, revenue_cents: r.revenue_cents, currency: r.currency || currency }) },
};
/** Suma a la conexión las cuentas que todavía no tiene (como put_accounts: no toca las que ya están ni su cliente). Devuelve cuántas quedan. */
function demoPutAccounts(connectionId, accounts) {
  const t = table('connection_account'), have = new Set(t.rows().filter(a => a.connection_id === connectionId).map(a => a.external_id));
  for (const a of accounts) if (!have.has(a.external_id)) t.insert({ connection_id: connectionId, external_id: a.external_id, name: a.name, client_id: null });
  return t.rows().filter(a => a.connection_id === connectionId).length;
}
const CLEARED = { secret_set_at: null, secret_hint: null, last_check_at: null, last_check_ok: null, last_check_message: null, tools: [] };

export const demoApi = {
  async load() {
    await delay(); requirePerm(MANAGE, NO_PERM);
    return { connections: table('connection').list(), accounts: table('connection_account').list(),
      clients: table('client').list().map(c => ({ id: c.id, name: c.name, is_internal: c.is_internal, archived_at: c.archived_at })) };
  },
  async createConnection(x) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const err = Object.values(C.connectionErrors(x))[0]; if (err) fail(err);
    const t = table('connection');
    if (t.rows().length >= C.MAX_CONNECTIONS) fail(MAX_CONN);
    if (nameTaken(t.rows(), x.name)) fail(DUP_NAME, '23505');
    // Como en la base: el slug sale del nombre al crear, es único en la agencia y no cambia más.
    return t.insert({ provider: x.provider, name: x.name.trim(), slug: freeSlug(x.name, t.rows().map(c => c.slug)), assistant_enabled: false, assistant_write: false,
      endpoint_url: x.endpoint_url.trim(), created_by: demoMeId(), ...CLEARED, updated_at: nowIso() });
  },
  async updateConnection(id, x) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const t = table('connection'), cur = t.get(id); if (!cur) fail(GONE, 'P0002');
    const next = { id, provider: cur.provider, name: x.name, endpoint_url: x.endpoint_url };
    const err = Object.values(C.connectionErrors(next))[0]; if (err) fail(err);
    if (nameTaken(t.rows(), x.name, id)) fail(DUP_NAME, '23505');
    if (isOauth(cur)) return t.update(id, { name: x.name.trim(), updated_at: nowIso() });   // con inicio de sesión solo cambia el nombre
    const url = x.endpoint_url.trim();
    // Como en la base: si cambia la dirección, el token guardado y la última prueba dejan de valer.
    return t.update(id, { name: x.name.trim(), endpoint_url: url, ...(url !== cur.endpoint_url ? CLEARED : {}), updated_at: nowIso() });
  },
  /** Solo los dos interruptores del asistente; «modificar» no queda encendido con la conexión apagada. */
  async setAssistant(id, x) {
    await delay(120); requirePerm(MANAGE, NO_PERM);
    const t = table('connection'), cur = t.get(id); if (!cur) fail(GONE, 'P0002');
    return t.update(id, { ...assistantPatch(cur, x), updated_at: nowIso() });
  },
  async removeConnection(id) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    table('connection').remove(id);
    const acc = table('connection_account'); for (const a of acc.list(a => a.connection_id === id)) acc.remove(a.id);
  },
  /** Como la función: guarda que hay un token y cómo termina. El token en sí no se guarda en ningún lado. */
  async setSecret(id, token) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const err = C.tokenError(token); if (err) fail(err);
    if (!table('connection').get(id)) fail(GONE, 'P0002');
    return table('connection').update(id, { secret_set_at: nowIso(), secret_hint: C.tokenHint(token), last_check_at: null, last_check_ok: null, last_check_message: null });
  },
  async test(id) {
    await delay(600); requirePerm(MANAGE, NO_PERM);
    const cur = table('connection').get(id); if (!cur) fail(GONE, 'P0002');
    const d = DEMO_OAUTH[cur.provider];
    if (d) {   // «Actualizar sitios» / «Actualizar propiedades», como refreshSites: sin cuenta no es un error, es `ok: false`
      if (!cur.secret_set_at) return { ok: false, message: noAccount(cur.provider), sites: 0 };
      const had = table('connection_account').rows().some(a => a.connection_id === id);
      const sites = demoPutAccounts(id, had ? [] : [d.extra()]), message = providerText(cur.provider).checkMessage(sites);
      return { ok: true, message, sites, connection: table('connection').update(id, { last_check_at: nowIso(), last_check_ok: true, last_check_message: message }) };
    }
    if (!cur.secret_set_at) fail(NO_TOKEN);
    const tools = cur.tools?.length ? cur.tools : DEMO_TOOLS, message = C.checkMessage(cur.name, tools);
    return { ok: true, message, connection: table('connection').update(id, { last_check_at: nowIso(), last_check_ok: true, last_check_message: message, tools }) };
  },
  /**
   * Simula el inicio de sesión en Google sin salir de la app: crea la conexión de esa cuenta para ese servicio (o la reutiliza, como
   * oauth_finish) con sus sitios o propiedades sin asignar y devuelve { demo: true, connection } para que el módulo la abra como si hubiera vuelto de Google.
   */
  async oauthStart(provider) {
    await delay(600); requirePerm(MANAGE, NO_PERM);
    const d = DEMO_OAUTH[provider], txt = providerText(provider); if (!d || !C.providerOf(provider)?.available) fail(NOT_YET);
    const t = table('connection'), label = d.label || DEMO_GOOGLE.account;
    const access = { secret_set_at: nowIso(), secret_hint: null, updated_at: nowIso(), secret_expires_at: d.days ? new Date(Date.now() + d.days * 86400000).toISOString() : null };
    let c = t.rows().find(r => r.provider === provider && r.account_label === label);
    if (c) c = t.update(c.id, access);
    else {
      if (t.rows().length >= C.MAX_CONNECTIONS) fail(MAX_CONN);
      let name = txt.prefix + SEP_PLAIN + label;
      for (let n = 2; nameTaken(t.rows(), name); n++) name = txt.prefix + SEP_PLAIN + label + ' (' + n + ')';
      c = t.insert({ provider, name, slug: freeSlug(name, t.rows().map(r => r.slug)), assistant_enabled: false, assistant_write: false, endpoint_url: null, created_by: demoMeId(),
        account_label: label, ...CLEARED, ...access, last_sync_at: null, last_sync_ok: null, last_sync_message: null });
    }
    const message = txt.checkMessage(demoPutAccounts(c.id, d.accounts()));
    return { demo: true, connection: t.update(c.id, { last_check_at: nowIso(), last_check_ok: true, last_check_message: message }) };
  },
  /**
   * Como syncConnection con el driver del servicio: mismas reglas y mensajes. Guarda datos de ejemplo (12 meses + el actual) en los KPIs de cada
   * cliente asignado: clics e impresiones en el canal SEO (Search Console) o sesiones, eventos clave e ingresos en el canal Sitio web (GA4).
   * Un mes de ese canal que no vino de ese servicio está cargado a mano y no se toca.
   */
  async sync(id) {
    await delay(700); requirePerm(MANAGE, NO_PERM);
    const t = table('connection'), cur = t.get(id); if (!cur) fail(GONE, 'P0002');
    const d = DEMO_OAUTH[cur.provider], txt = providerText(cur.provider); if (!d) fail(NO_SYNC);
    const done = (ok, message, extra = {}) => ({ ok, message, written: 0, skipped: 0, ...extra, connection: t.update(id, { last_sync_at: nowIso(), last_sync_ok: ok, last_sync_message: message }) });
    if (!cur.secret_set_at) return done(false, noAccount(cur.provider));
    const live = new Set(table('client').rows().filter(c => !c.archived_at).map(c => c.id));
    const targets = table('connection_account').rows().filter(a => a.connection_id === id && a.client_id && live.has(a.client_id));
    if (!targets.length) return done(false, txt.noAssigned);
    const ranges = G.monthsToSync(demoToday(), G.SYNC_MONTHS_MANUAL), currency = demoSettings()?.currency || 'ARS';
    // El histórico de la demo vive hasta recargar. Cada cuenta aporta una vez,
    // aunque se acceda a ella a través de dos credenciales o administradoras.
    const connections = new Set(t.rows().filter(c => c.provider === cur.provider).map(c => c.id));
    const clients = new Set(targets.map(a => a.client_id)), assigned = new Map();
    const accountKey = a => cur.provider === 'google_ads' ? a.external_id.split('@')[0] : a.external_id;
    for (const a of table('connection_account').rows()) {
      if (!connections.has(a.connection_id) || !live.has(a.client_id)) continue;
      const key = accountKey(a), other = assigned.get(key);
      if (other && other !== a.client_id && (clients.has(other) || clients.has(a.client_id))) return done(false, G.ASSIGNMENT_CONFLICT);
      assigned.set(key, a.client_id);
    }
    if (!demoObservations.has(cur.provider)) demoObservations.set(cur.provider, new Map());
    const observations = demoObservations.get(cur.provider), changed = new Set(clients);
    for (const a of targets) {
      const key = accountKey(a), old = observations.get(key);
      if (old) changed.add(old.client_id);
      observations.set(key, { client_id: a.client_id, rows: ranges.map(({ period }) => ({
        client_id: a.client_id, period, ...d.totals(key, period, currency),
      })) });
    }
    const incomplete = new Set();
    for (const [key, client] of assigned) if (clients.has(client) && observations.get(key)?.client_id !== client) incomplete.add(client);
    const kpi = table('kpi_snapshot'); let written = 0, skipped = 0;
    const rows = [...observations.values()].filter(o => changed.has(o.client_id) && !incomplete.has(o.client_id)).flatMap(o => o.rows);
    const totals = d.merge(rows);
    for (const c of changed) if (!clients.has(c) && !totals.some(r => r.client_id === c)) {
      for (const k of kpi.list(r => r.client_id === c && r.channel === d.channel && r.source === cur.provider && ranges.some(m => m.period === r.period))) kpi.remove(k.id);
    }
    for (const r of totals) {
      const old = kpi.rows().find(k => k.client_id === r.client_id && k.period === r.period && k.channel === d.channel);
      if (old && old.source !== cur.provider) { if (clients.has(r.client_id)) skipped++; continue; }
      if (old) kpi.update(old.id, { ...d.fields(r, currency), synced_at: nowIso() });
      else kpi.insert({ client_id: r.client_id, period: r.period, channel: d.channel, spend_cents: null, currency, impressions: null, clicks: null, leads: null, conversions: null,
        revenue_cents: null, sessions: null, notes: null, ...d.fields(r, currency), source: cur.provider, synced_at: nowIso() });
      if (clients.has(r.client_id)) written++;
    }
    const parts = [`${txt.count(targets.length)} · ${written === 1 ? '1 mes guardado' : written + ' meses guardados'}`];
    if (skipped) parts.push(`${skipped === 1 ? '1 mes cargado a mano no se tocó' : skipped + ' meses cargados a mano no se tocaron'}`);
    if (incomplete.size) parts.push(G.PENDING_KPIS);
    return done(true, parts.join(' · '), { written, skipped });
  },
  async addAccount(x) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const err = Object.values(C.accountErrors(x))[0]; if (err) fail(err);
    if (!table('connection').get(x.connection_id)) fail(GONE, 'P0002');
    const t = table('connection_account'), mine = t.rows().filter(a => a.connection_id === x.connection_id), ext = x.external_id.trim();
    if (mine.length >= C.MAX_ACCOUNTS) fail(MAX_ACC);
    if (mine.some(a => a.external_id === ext)) fail(DUP_ACCOUNT, '23505');
    return t.insert({ connection_id: x.connection_id, external_id: ext, name: x.name?.trim() || null, client_id: x.client_id || null });
  },
  async setAccountClient(id, client_id) { await delay(120); requirePerm(MANAGE, NO_PERM); return table('connection_account').update(id, { client_id: client_id || null }); },
  async removeAccount(id) { await delay(120); requirePerm(MANAGE, NO_PERM); table('connection_account').remove(id); },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
const STATUS_ICON = { needs_secret: 'key', untested: 'clock', ok: 'circle-check', error: 'alert' };
const emptyAccount = () => ({ external_id: '', name: '', client_id: '' });

function connectionsPage() {
  return {
    ...helpers, PROVIDERS: C.PROVIDERS, OAUTH: oauthProviders(), STATUS_ICON,
    loaded: false, loading: false, loadError: '', missing: '', gen: 0, loadPromise: null,
    connections: [], accounts: [], clients: [],
    draft: null, snap: '', tried: false, error: '', busy: false,
    token: '', tokenError: '', tokenBusy: false, replacing: false,
    testing: false, testError: '', asBusy: false, asMissing: '',
    oauthBusy: '', oauthError: '', oauthFrom: '', oauthFor: '', syncing: false, syncError: '',
    acc: emptyAccount(), accTried: false, accError: '', accBusy: false, rowBusy: '',
    toDelete: null,

    init() {
      const maybeLoad = () => {
        if (app().view !== 'app' || app().page !== 'connections') return;
        // Vuelta de Google: el resultado viene en la ruta y se saca de la dirección antes de atenderlo, para que refrescar no lo repita.
        const back = googleReturn(location.hash);
        if (back) history.replaceState(null, '', location.pathname + location.search + withoutGoogleReturn(location.hash));
        if (!this.canManage) return;
        if (!this.loaded) this.load(); else if (back?.result === 'ok') this.load(true);
        if (back) this.afterGoogle(back);
      };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('hashchange', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.connections = []; this.accounts = []; this.clients = []; this.forget();
        this.$refs.confirm?.open && this.$refs.confirm.close(); this.$refs.confirmWrite?.open && this.$refs.confirmWrite.close(); this.$refs.drawer?.open && this.$refs.drawer.close(); maybeLoad();
      });
      window.addEventListener('gf:data-changed', e => {
        if (e.detail?.source === 'connections') return;
        if (['connection', 'connection_account', 'client'].includes(e.detail?.table)) { if (app().page === 'connections' && this.loaded) this.load(true); else this.loaded = false; }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'connections' && this.loaded) this.load(true); });   // refresco automático del shell
      maybeLoad();
    },

    get canManage() { return app().hasAny(...MANAGE); },

    /** Carga (o recarga en silencio: sin esqueletos si ya hay datos). Descarta respuestas viejas. */
    async load(silent = false) {
      const gen = ++this.gen;
      this.loaded = true; this.loading = !silent || !this.connections.length; if (!silent) { this.loadError = ''; this.missing = ''; }
      this.loadPromise = (async () => {
        try {
          const d = await api().load();
          if (gen === this.gen) { Object.assign(this, d); this.loadError = ''; this.missing = ''; }
        } catch (e) {
          if (gen === this.gen) {
            this.missing = this.missingFeature(e, MIGRATION) || '';
            this.loadError = this.missing ? '' : 'No se pudieron cargar las conexiones: ' + (isDenied(e) ? NO_PERM : this.msg(e));
          }
        }
        if (gen === this.gen) this.loading = false;
      })();
      return this.loadPromise;
    },
    async ready() { if (!this.loaded) this.load(); await this.loadPromise; },

    // ---- lectura
    get counts() { return accountCounts(this.accounts); },
    get rows() { const k = this.counts; return this.connections.map(c => ({ ...c, s: connectionSummary(c, k) })); },
    providerOf(id) { return C.providerOf(id); },
    hostOf,
    /** «…a1b2» del token guardado; '' si era tan corto que no deja ver nada. */
    get tokenHint() { const h = this.cur?.secret_hint; return h && h !== '…' ? h : ''; },
    /** La conexión abierta, tal como está guardada (el borrador solo tiene nombre y dirección). */
    get cur() { return this.draft?.id ? this.connections.find(c => c.id === this.draft.id) || null : null; },
    get curSummary() { return this.cur ? connectionSummary(this.cur, this.counts) : null; },
    get provider() { return C.providerOf(this.draft?.provider); },
    /** La conexión abierta se autoriza iniciando sesión (Search Console, GA4): sin dirección, token, herramientas ni asistente. */
    get oauth() { return isOauth(this.draft); },
    /** Textos del proveedor de la conexión abierta (sitios / propiedades, qué datos trae). */
    get txt() { return providerText(this.draft?.provider); },
    textOf(providerId) { return providerText(providerId); },
    get curUnassigned() { return this.curAccounts.filter(a => !a.client_id).length; },
    get curSync() { return lastSync(this.cur); },
    get syncInfo() { return syncState(this.cur, this.accounts, this.clients); },
    get curAccounts() { return this.draft?.id ? sortAccounts(this.accounts, this.draft.id) : []; },
    /** Herramientas de la conexión abierta con lo que el asistente hace con cada una (toolRow). */
    get curTools() { return toolRows(this.cur); },
    /** 'token' | 'check' | '': por qué el asistente no ve la conexión abierta. */
    get asBlock() { return this.cur ? assistantBlock(this.cur) : ''; },
    get asBlockText() {
      const on = !!this.cur?.assistant_enabled;
      if (this.asBlock === 'token') return on ? 'Está habilitada, pero el asistente no la ve: falta cargar el token.' : 'Aunque la habilites, el asistente no la va a ver hasta que cargues el token.';
      if (this.asBlock === 'check') return on ? 'Está habilitada, pero el asistente no la ve: la última prueba falló. Probala de nuevo.' : 'Aunque la habilites, el asistente no la va a ver mientras la última prueba siga fallando.';
      return '';
    },
    /** «update_campaign_status, delete_ad y 2 más»: las herramientas que modifican, para el diálogo de confirmación. */
    get writeTools() { const w = this.curTools.filter(t => !t.readOnly).map(t => t.name); return w.slice(0, 2).join(', ') + (w.length > 2 ? ' y ' + (w.length - 2) + ' más' : ''); },
    get asOffered() { return this.curTools.filter(t => t.offered).length; },
    get hasToken() { return !!this.cur?.secret_set_at; },
    /** Vencimiento del acceso de la conexión abierta (Meta); null si no vence. */
    get expiry() { return accessExpiry(this.cur); },
    get showTokenField() { return !this.hasToken || this.replacing; },
    get atLimit() { return this.connections.length >= C.MAX_CONNECTIONS; },
    choicesFor(a) { return clientChoices(this.clients, a?.client_id || null); },
    lastCheck(c) { return c?.last_check_at ? (c.last_check_message || (c.last_check_ok ? 'La prueba salió bien.' : 'La prueba falló.')) : ''; },

    // ---- panel
    get formDirty() { return !!this.draft && JSON.stringify(this.draft) !== this.snap; },
    /** También cuenta lo que quedó escrito sin enviar (un token pegado, una cuenta a medio cargar). */
    get dirty() { return this.formDirty || !!this.token.trim() || !!this.acc.external_id.trim() || !!this.acc.name.trim(); },
    get errs() { return this.tried && this.draft ? C.connectionErrors(this.draft) : {}; },
    get errCount() { return Object.keys(this.errs).length; },
    get errSummary() { const v = Object.values(this.errs); return v[0] + (v.length > 1 ? ` (y ${v.length - 1} más para revisar)` : ''); },
    get accErrs() { return this.accTried ? C.accountErrors(this.acc) : {}; },
    get willLoseToken() { return losesToken(this.cur, this.draft); },
    showError() { focusFirstError(this.$refs.drawer); },
    /** Borra todo lo escrito en el panel (el token primero). */
    forget() {
      this.token = ''; this.tokenError = ''; this.replacing = false; this.testError = ''; this.error = ''; this.tried = false;
      this.syncError = ''; if (this.oauthFrom === 'panel') this.oauthError = '';
      this.acc = emptyAccount(); this.accTried = false; this.accError = '';
    },
    onClosed() { this.forget(); },
    async closeDrawer() { return closeGuarded(this.$refs.drawer); },
    openDrawer() { const d = this.$refs.drawer; this.forget(); guardDialog(d, () => this.dirty); this.snap = JSON.stringify(this.draft); if (!d.open) d.showModal(); },
    async openCreate(providerId = 'mcp') {
      await this.ready();
      if (!this.canManage) { app().toast('error', NO_PERM, 'Pedile el acceso a quien administra la agencia.'); return; }
      if (this.missing || this.loadError) return;
      if (!C.providerOf(providerId)?.available) return;
      if (isOauth({ provider: providerId })) return this.connectGoogle(providerId);
      if (this.atLimit) { app().toast('error', 'No se puede sumar otra conexión', MAX_CONN); return; }
      this.draft = { id: null, provider: providerId, name: '', endpoint_url: '' }; this.asMissing = '';
      this.openDrawer();
      this.$nextTick(() => document.getElementById('cn-name')?.focus());
    },
    async openConnection(id) {
      await this.ready();
      const c = this.connections.find(c => c.id === id);
      if (!c) { app().toast('error', 'Esa conexión ya no existe', 'Puede que alguien la haya quitado.'); return; }
      this.draft = { id: c.id, provider: c.provider, name: c.name, endpoint_url: c.endpoint_url || '' };
      this.openDrawer();
      // Base sin la migración del asistente: la fila no trae sus columnas y esa sección solo lo avisa.
      this.asMissing = hasAssistant(c) || isOauth(c) ? '' : this.missingFeature({ code: MISSING_CODES[0] }, ASSISTANT_MIGRATION);
    },

    // ---- inicio de sesión en Google (Search Console, GA4)
    /**
     * Inicia la conexión con Google: en real la página se va a Google y vuelve a `#/conexiones?google=…`; la demo lo simula sin salir.
     * `from`: dónde se muestra el error ('catalog' = tarjeta del catálogo, 'panel' = «Volver a conectar» de la conexión abierta).
     */
    async connectGoogle(providerId = 'search_console', from = 'catalog') {
      await this.ready();
      if (!this.canManage) { app().toast('error', NO_PERM, 'Pedile el acceso a quien administra la agencia.'); return; }
      if (this.missing || this.loadError || this.oauthBusy) return;
      if (from !== 'panel' && this.atLimit) { app().toast('error', 'No se puede sumar otra conexión', MAX_CONN); return; }
      this.oauthBusy = providerId; this.oauthFrom = from; this.oauthFor = providerId; this.oauthError = '';
      try {
        const r = await api().oauthStart(providerId);
        if (r?.demo) { await this.load(true); this.oauthBusy = ''; emitChange('connection', 'connections'); emitChange('connection_account', 'connections'); return this.afterGoogle({ result: 'ok', id: r.connection.id }); }
        if (!r?.url) throw new Error(`El servidor no devolvió la dirección de ${brandOf(providerId)}. Probá de nuevo.`);
        location.assign(r.url);   // el botón sigue en «Abriendo Google…» hasta que la página se va
        return;
      } catch (e) {
        this.oauthError = this.explain(e, 'connection'); app().toast('error', 'No se pudo abrir ' + brandOf(providerId), this.oauthError);
      }
      this.oauthBusy = '';
    },
    /** Lo que se le dice a la persona al volver de Google (`r` de googleReturn): con `ok` abre la conexión para asignar sus sitios o propiedades. */
    async afterGoogle(r) {
      const brand = r.via === 'meta' ? 'Meta' : 'Google';
      if (r.result === 'cancelada') { app().toast('info', 'No se conectó con ' + brand, `Cancelaste el permiso en ${brand}. Podés intentarlo de nuevo cuando quieras.`); return; }
      if (r.result === 'error') {
        app().toast('error', 'No se pudo conectar con ' + brand, `${brand} no completó la conexión o pasaron más de 10 minutos. Probá de nuevo con «Conectar con ${brand}» y revisá que esa cuenta tenga acceso al servicio que querés conectar (` + oauthProviders().filter(p => brandOf(p.id) === brand).map(p => providerText(p.id).service).join(', ') + ').');
        return;
      }
      await this.loadPromise;
      if (this.missing || this.loadError) return;
      const c = this.connections.find(c => c.id === r.id);
      if (c) await this.openConnection(c.id);
      const k = (c && this.counts[c.id]) || { total: 0, unassigned: 0 };
      app().toast('success', `Cuenta de ${c ? brandOf(c.provider) : brand} conectada`, !c ? 'Abrí la conexión y asigná cada cuenta a un cliente.' : providerText(c.provider).connected(k.total, k.unassigned));
    },
    async sync() {
      if (!this.cur || this.syncing || !this.syncInfo.can) return;
      const id = this.cur.id;
      this.syncing = true; this.syncError = '';
      try {
        const r = await api().sync(id);
        if (r?.connection) this.put(r.connection);
        emitChange('connection', 'connections'); emitChange('kpi_snapshot', 'connections');
        if (r?.ok) app().toast('success', 'Datos sincronizados', r.message); else app().toast('error', 'La sincronización falló', r?.message || '');
      } catch (e) { this.syncError = this.explain(e, 'connection'); app().toast('error', 'No se pudo sincronizar', this.syncError); }
      this.syncing = false;
    },
    /** Reemplaza (o suma) la fila guardada en la lista. */
    put(row) { const i = this.connections.findIndex(c => c.id === row.id); if (i >= 0) this.connections.splice(i, 1, row); else this.connections.push(row); },
    explain(e, kind) { return writeError(e, kind) || this.missingFeature(e, MIGRATION) || this.msg(e); },

    async save() {
      if (!this.draft || this.busy) return;
      this.tried = true; this.error = '';
      if (this.errCount) { this.$nextTick(() => this.showError()); return; }
      const d = this.draft, lost = this.willLoseToken;
      this.busy = true;
      try {
        const row = d.id ? await api().updateConnection(d.id, d) : await api().createConnection(d);
        this.put(row);
        // El panel sigue abierto en la conexión: recién creada falta cargarle el token.
        this.draft = { id: row.id, provider: row.provider, name: row.name, endpoint_url: row.endpoint_url || '' };
        this.snap = JSON.stringify(this.draft); this.tried = false;
        if (lost) { this.replacing = false; this.testError = ''; }
        emitChange('connection', 'connections');
        app().toast('success', d.id ? 'Conexión guardada' : 'Conexión creada', d.id ? (lost ? 'Cambió la dirección: cargá el token de nuevo.' : row.name) : 'Ahora cargá el token para poder probarla.');
        if ((!d.id || lost) && !isOauth(row)) this.$nextTick(() => document.getElementById('cn-token')?.focus());
      } catch (e) {
        this.error = this.explain(e, 'connection'); app().toast('error', 'No se pudo guardar la conexión', this.error);
      }
      this.busy = false;
    },

    // ---- token: vive en `this.token` solo hasta que se envía
    startReplace() { this.replacing = true; this.tokenError = ''; this.$nextTick(() => document.getElementById('cn-token')?.focus()); },
    cancelReplace() { this.replacing = false; this.token = ''; this.tokenError = ''; },
    async saveToken() {
      if (!this.cur || this.tokenBusy) return;
      this.tokenError = C.tokenError(this.token);
      if (this.tokenError) { this.$nextTick(() => document.getElementById('cn-token')?.focus()); return; }
      const id = this.cur.id, secret = this.token.trim();
      this.token = ''; this.tokenBusy = true;   // se borra del estado antes de esperar la respuesta
      try {
        this.put(await api().setSecret(id, secret));
        this.replacing = false; this.testError = '';
        emitChange('connection', 'connections');
        app().toast('success', 'Token guardado', 'Probá la conexión para ver si el servidor lo acepta.');
      } catch (e) {
        this.tokenError = (this.explain(e, 'connection')) + ' Pegá el token de nuevo.';
        app().toast('error', 'No se pudo guardar el token', this.explain(e, 'connection'));
      }
      this.tokenBusy = false;
    },
    async test() {
      if (!this.cur || this.testing || !this.hasToken) return;
      const id = this.cur.id;
      this.testing = true; this.testError = '';
      try {
        const r = await api().test(id);
        if (r?.connection) this.put(r.connection);
        emitChange('connection', 'connections');
        if (this.oauth) {   // «Actualizar sitios» / «Actualizar propiedades»: las escribe el servidor, así que se vuelven a leer
          const txt = this.txt;
          if (r?.ok) { await this.load(true); emitChange('connection_account', 'connections'); }
          const left = accountCounts(this.accounts)[id]?.unassigned || 0;
          if (r?.ok) app().toast('success', txt.refreshed, r.message + (left ? ' Hay ' + left + ' sin asignar.' : '')); else app().toast('error', txt.refreshFailed, r?.message || '');
        } else if (r?.ok) app().toast('success', 'La conexión funciona', r.message); else app().toast('error', 'La prueba falló', r?.message || '');
      } catch (e) { this.testError = this.explain(e, 'connection'); app().toast('error', 'No se pudo probar la conexión', this.testError); }
      this.testing = false;
    },

    // ---- asistente de IA: los interruptores se guardan en el momento
    /** Encender «modificar» pide confirmación: el interruptor vuelve a su lugar hasta que se confirme. */
    toggleAssistant(field, el) {
      const c = this.cur; if (!c || this.asBusy) { if (el && c) el.checked = !!c[field]; return; }
      const on = !!el.checked;
      if (field === 'assistant_write' && on) { el.checked = false; this.$refs.confirmWrite.showModal(); return; }
      return this.saveAssistant({ [field]: on });
    },
    confirmWrite() { this.$refs.confirmWrite.close(); return this.saveAssistant({ assistant_write: true }); },
    async saveAssistant(x) {
      const c = this.cur; if (!c || this.asBusy) return;
      const next = assistantPatch(c, x);
      if (next.assistant_enabled === !!c.assistant_enabled && next.assistant_write === !!c.assistant_write) return;
      this.asBusy = true;
      try {
        this.put(await api().setAssistant(c.id, next));
        emitChange('connection', 'connections');
      } catch (e) {
        const i = this.connections.findIndex(r => r.id === c.id);
        if (i >= 0) this.connections.splice(i, 1, { ...this.connections[i] });   // los interruptores vuelven a lo que quedó guardado
        if (isMissingColumn(e)) this.asMissing = this.missingFeature({ code: MISSING_CODES[0] }, ASSISTANT_MIGRATION);
        app().toast('error', 'No se pudo guardar el cambio', this.asMissing || this.explain(e, 'connection'));
      }
      this.asBusy = false;
    },

    // ---- cuentas
    async addAccount() {
      if (!this.cur || this.accBusy) return;
      this.accTried = true; this.accError = '';
      if (Object.keys(this.accErrs).length) { this.$nextTick(() => focusFirstError(this.$refs.accForm)); return; }
      this.accBusy = true;
      try {
        const row = await api().addAccount({ connection_id: this.cur.id, ...this.acc });
        this.accounts.push(row); this.acc = emptyAccount(); this.accTried = false;
        emitChange('connection_account', 'connections');
        this.$nextTick(() => document.getElementById('cn-acc-id')?.focus());
      } catch (e) { this.accError = this.explain(e, 'account'); app().toast('error', 'No se pudo agregar la cuenta', this.accError); }
      this.accBusy = false;
    },
    async setAccountClient(a, clientId) {
      if (this.rowBusy) return;
      const before = a.client_id || null, next = clientId || null;
      if (before === next) return;
      this.rowBusy = a.id;
      const i = this.accounts.findIndex(x => x.id === a.id);
      try {
        const row = await api().setAccountClient(a.id, next);
        if (i >= 0) this.accounts.splice(i, 1, row);
        emitChange('connection_account', 'connections');
      } catch (e) {
        if (i >= 0) this.accounts.splice(i, 1, { ...this.accounts[i] });   // vuelve a dibujar la fila con el cliente que quedó guardado
        app().toast('error', 'No se pudo asignar la cuenta', this.explain(e, 'account'));
      }
      this.rowBusy = '';
    },
    async removeAccount(a) {
      if (this.rowBusy) return;
      this.rowBusy = a.id;
      try {
        await api().removeAccount(a.id);
        this.accounts = this.accounts.filter(x => x.id !== a.id);
        emitChange('connection_account', 'connections');
        app().toast('success', this.oauth ? this.txt.removed : 'Cuenta quitada', a.name || a.external_id);
      } catch (e) { app().toast('error', 'No se pudo quitar la cuenta', this.explain(e, 'account')); }
      this.rowBusy = '';
    },

    // ---- quitar la conexión
    askDelete() { if (!this.cur) return; this.toDelete = { ...this.cur, accounts: this.curAccounts.length, oauth: this.oauth, text: this.oauth ? this.txt.deleteText(this.curAccounts.length) : '' }; this.$refs.confirm.showModal(); },
    async confirmDelete() {
      if (this.busy || !this.toDelete) return;
      const c = this.toDelete;
      this.busy = true;
      try {
        await api().removeConnection(c.id);
        this.connections = this.connections.filter(x => x.id !== c.id); this.accounts = this.accounts.filter(a => a.connection_id !== c.id);
        this.forget(); this.snap = JSON.stringify(this.draft);
        this.$refs.confirm.close(); this.$refs.drawer.close();
        emitChange('connection', 'connections'); emitChange('connection_account', 'connections');
        app().toast('success', 'Conexión quitada', c.name);
      } catch (e) { this.$refs.confirm.close(); this.error = this.explain(e, 'connection'); app().toast('error', 'No se pudo quitar la conexión', this.error); }
      this.busy = false;
    },

    // ---- atajos, búsqueda y comandos
    onKey(e) {
      if (app().page !== 'connections' || !this.canManage) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.$refs.drawer?.open && !this.$refs.confirm?.open && !this.$refs.confirmWrite?.open) { e.preventDefault(); this.save(); return; }
      if (shortcutBlocked(e)) return;
      if (e.key.toLowerCase() === 'c') { e.preventDefault(); this.openMenu(); }
    },
    /** «Conectar» deja elegir qué: abre su menú con el foco en la primera opción. */
    openMenu() {
      const b = document.getElementById('cn-new-trigger'); if (!b || this.missing) return;
      b.focus(); if (b.getAttribute('aria-expanded') !== 'true') b.click();
    },
    search(q) {
      if (!q || !this.canManage) return [];
      return this.rows.filter(c => [c.name, c.s.provider, c.s.host, c.s.account].join(' ').toLowerCase().includes(q)).slice(0, 7)
        .map(c => ({ label: c.name, sub: c.s.provider + SEP + c.s.statusText, icon: 'link', run: async () => { if (await app().go('connections')) this.openConnection(c.id); } }));
    },
    commands() {
      return this.canManage ? [{ label: 'Conectar un servidor MCP', icon: 'plus', run: async () => { if (await app().go('connections')) this.openCreate(); } },
        ...oauthProviders().map(p => ({ label: providerText(p.id).connectLabel, icon: p.icon, run: async () => { if (await app().go('connections')) this.connectGoogle(p.id); } }))] : [];
    },
  };
}

register({
  id: 'connections', component: connectionsPage,
  search: q => instanceOf('connections')?.search(q) || [], commands: () => instanceOf('connections')?.commands() || [],
});
