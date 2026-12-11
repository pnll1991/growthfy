// Núcleo de Growthfy: configuración, cliente de Supabase, utilidades y registro de módulos.
// Toda la lógica de negocio vive en Supabase (RLS, triggers y funciones). Acá solo se lee,
// se envía y se muestran los mensajes de error de la base. En la demo (?demo) no hay base: cada módulo usa js/demo/.
import { routes } from './routes.js';
import { PERM } from './rbac.js';
import { fmtDuration, dayNum, addDays, toCents } from './data/agency.js';
import { MISSING_CODES, isMissing } from './data/errors.js';
export { PERM };

export const cfg = window.APP_CONFIG || {};
export const demo = new URLSearchParams(location.search).has('demo');
// Enlace del correo de invitación o de recuperación de contraseña: Supabase lo trae en el #fragmento y supabase-js lo borra al crear el cliente, así que se lee antes.
const authHash = new URLSearchParams(location.hash.replace(/^#\/?/, '').replace(/^.*?(?=(access_token|error|type)=)/, ''));
export const authLink = { type: ['invite', 'recovery'].includes(authHash.get('type')) ? authHash.get('type') : '', error: authHash.get('error_description') || '' };

// ---- cliente de Supabase (en la demo no se crea: cada módulo trae sus datos ficticios)
export const db = demo || !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY
  ? null : window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
export const configured = demo || !!db;

export { MISSING_CODES, isMissing };   // «falta la migración» (js/data/errors.js)
/** Devuelve `data` o lanza el error de Supabase, para encadenar con await. */
export const check = ({ data, error }) => { if (error) throw error; return data; };

// ---- utilidades
/** El store del shell (sesión, agencia, permisos, navegación): `app().has('clientes:view')`, `app().go('tareas')`. */
export const app = () => window.Alpine.store('app');
/** Id de la agencia con sesión (todas las consultas filtran por tenant_id). */
export const tid = () => app().tenant.id;
/** Copia de `o` solo con las claves que tiene de `keys` (para armar un patch). */
export const pick = (o, keys) => Object.fromEntries(keys.filter(k => k in o).map(k => [k, o[k]]));
/** Fila con exactamente las columnas `cols` (las que faltan, en null): para insertar en una tabla. */
export const pickCols = (o, cols) => Object.fromEntries(cols.map(k => [k, o[k] ?? null]));
/** Error de permisos de la base (RLS o 42501). */
export const isDenied = e => e?.code === '42501' || /row-level security|permission denied/i.test(e?.message || '');
/**
 * Error de una Edge Function (`db.functions.invoke`) → { message, status }. message es lo que respondió la función; si no respondió nada
 * y da 404, cómo desplegarla; si no, null (el llamador elige su texto). Async: el cuerpo de la respuesta se lee una sola vez.
 */
export async function functionError(error, name) {
  const status = error?.context?.status;
  let body = null; try { body = (await error?.context?.json?.())?.error || null; } catch (_) { /* sin detalle */ }
  if (body) return { message: body, status };
  if (status === 404) return { message: `Falta desplegar la función ${name} en Supabase (ver supabase/functions/README.md).`, status };
  return { message: null, status };
}
/** Descarga `content` como archivo `name` (CSV, CSR…). La URL se libera después: si se libera en el acto, algunos navegadores cortan la descarga. */
export function downloadFile(name, content, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** Pestañas con teclado (patrón ARIA de tablist): ← y → pasan a la anterior o la siguiente (dando la vuelta), Inicio y Fin a la primera y la última. Devuelve el id o null. */
export function tabFromKey(key, ids, current) {
  const i = ids.indexOf(current), n = ids.length;
  const j = key === 'ArrowRight' ? (i + 1) % n : key === 'ArrowLeft' ? (i - 1 + n) % n : key === 'Home' ? 0 : key === 'End' ? n - 1 : -1;
  return j >= 0 && n ? ids[j] : null;
}
/** Los atajos de una sola tecla («/», «c»…) no se aplican con Cmd/Ctrl/Alt, con un diálogo abierto ni mientras se escribe en un campo. */
export const shortcutBlocked = e => e.metaKey || e.ctrlKey || e.altKey || !!document.querySelector('dialog[open]') || !!e.target?.closest?.('input, textarea, select, [contenteditable]');
/** Avisa a las otras pantallas que cambiaron filas de `table` (evento `gf:data-changed`). `source` = id del módulo que escribió: su propio listener lo ignora. */
export const emitChange = (table, source, extra = {}) => window.dispatchEvent(new CustomEvent('gf:data-changed', { detail: { table, source, ...extra } }));
export const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} },
};
export { dayNum, addDays, toCents };   // las fechas y centavos viven en data/agency.js; se reexportan porque casi todos los módulos ya importan core.js
export const todayIn = tz => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date()); } catch (_) { return new Date().toISOString().slice(0, 10); } };
/** Día calendario (AAAA-MM-DD) de un instante, en la zona horaria de la agencia: así un registro de las 22:00 no cae en el día siguiente (UTC). */
export const dayIn = (ts, tz) => { if (!ts) return ''; try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(ts)); } catch (_) { return String(ts).slice(0, 10); } };

/** Textos de los valores de la base (docs/DATA-MODEL.md). Un solo lugar para que todas las pantallas digan lo mismo. */
export const LABELS = {
  clientStatus: { onboarding: 'Onboarding', active: 'Activo', paused: 'En pausa', churned: 'Perdido' },
  health: { good: 'Bien', watch: 'Atención', risk: 'En riesgo' },
  taxCondition: { RI: 'Responsable inscripto', MONO: 'Monotributo', EXENTO: 'Exento', CF: 'Consumidor final', EXTERIOR: 'Cliente del exterior' },
  projectKind: { retainer: 'Mensual', one_off: 'Puntual' },
  projectStatus: { active: 'Activo', paused: 'En pausa', done: 'Terminado', cancelled: 'Cancelado' },
  pricing: { fixed: 'Precio fijo', hourly: 'Por hora', capped: 'Por hora con tope' },
  rollover: { none: 'Las horas no usadas se pierden', next_month: 'Pasan al mes siguiente', capped: 'Pasan al mes siguiente, con tope' },
  adjustIndex: { none: 'Sin ajuste', ipc: 'IPC (inflación)', usd: 'Dólar', fixed_pct: 'Porcentaje fijo' },
  taskStatus: { pending: 'Pendiente', approved: 'Aprobada', in_progress: 'En curso', review: 'En revisión', done: 'Terminada' },
  priority: { urgent: 'Urgente', high: 'Alta', normal: 'Normal', low: 'Baja' },
  accessPlatform: { meta_bm: 'Meta Business Manager', meta_ads: 'Meta Ads', google_ads: 'Google Ads', ga4: 'Google Analytics 4', gtm: 'Google Tag Manager',
    search_console: 'Search Console', tiktok_ads: 'TikTok Ads', linkedin_ads: 'LinkedIn Ads', cms: 'Web / CMS', other: 'Otro' },
  accessStatus: { requested: 'Pedido', granted: 'Otorgado', revoked: 'Revocado' },
  activityKind: { note: 'Nota', call: 'Llamada', meeting: 'Reunión', email: 'Email', whatsapp: 'WhatsApp' },
  expenseKind: { freelancer: 'Freelancer', tool: 'Herramienta', ad_spend: 'Pauta', other: 'Otro' },
  invoiceStatus: { draft: 'Borrador', issued: 'Emitida', partial: 'Cobro parcial', overdue: 'Vencida', paid: 'Cobrada', void: 'Anulada' },
  fiscalType: { A: 'Factura A', B: 'Factura B', C: 'Factura C', E: 'Factura E (exportación)', none: 'Sin comprobante fiscal' },
  payMethod: { transfer: 'Transferencia', cash: 'Efectivo', card: 'Tarjeta', mercadopago: 'Mercado Pago', check: 'Cheque', other: 'Otro' },
  // Fase 2
  dealStage: { lead: 'Lead', qualified: 'Calificado', proposal: 'Propuesta', negotiation: 'Negociación', won: 'Ganado', lost: 'Perdido' },
  dealSource: { referral: 'Referido', web: 'Web', ads: 'Anuncios', outbound: 'Prospección', event: 'Evento', partner: 'Partner', other: 'Otro' },
  valueKind: { monthly: 'Mensual', one_off: 'Puntual' },
  lostReason: { precio: 'Precio', timing: 'No es el momento', competencia: 'Eligió a otra agencia', 'sin respuesta': 'Dejó de responder', alcance: 'Alcance', otro: 'Otro' },
  proposalStatus: { draft: 'Borrador', sent: 'Enviada', viewed: 'Vista por el cliente', accepted: 'Aceptada', rejected: 'Rechazada', expired: 'Vencida' },
  proposalItemKind: { retainer: 'Mensual', one_off: 'Puntual' },
  contentChannel: { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', linkedin: 'LinkedIn', x: 'X', youtube: 'YouTube', blog: 'Blog', email: 'Email', ads: 'Anuncios', other: 'Otro' },
  contentFormat: { post: 'Post', carousel: 'Carrusel', reel: 'Reel', story: 'Historia', video: 'Video', article: 'Artículo', newsletter: 'Newsletter', ad: 'Anuncio', other: 'Otro' },
  contentStatus: { idea: 'Idea', in_progress: 'En producción', internal_review: 'Revisión interna', client_review: 'Esperando al cliente', changes_requested: 'Cambios pedidos',
    approved: 'Aprobado', scheduled: 'Programado', published: 'Publicado' },
  shareKind: { proposal: 'Propuesta', content: 'Aprobación de contenidos', portal: 'Portal del cliente' },
  kpiChannel: { meta: 'Meta Ads', google: 'Google Ads', tiktok: 'TikTok Ads', linkedin: 'LinkedIn Ads', seo: 'SEO', email: 'Email', web: 'Sitio web', other: 'Otro' },
};
/** Texto del ritmo de consumo de horas (un solo vocabulario en toda la app). */
export const PACE_TEXT = { ok: 'Va bien', warn: 'Consume rápido', over: 'Se pasó' };
/** Semáforo de utilización (horas cargadas ÷ capacidad): una sola definición para Equipo e Inicio. */
export const UTIL_BANDS = { low: 60, high: 100 };
/** Utilización en palabras, por clase de `utilPace` (el color de la barra nunca va solo). */
export const UTIL_TEXT = { 'pace-ok': 'En rango', 'pace-warn': 'Baja', 'pace-over': 'Sobrecarga' };
export const UTIL_LEGEND = 'En rango (verde): de 60 % a 100 % de la capacidad · Baja (naranja): menos de 60 % · Sobrecarga (rojo): más de 100 %.';
export const CURRENCIES = ['ARS', 'USD', 'EUR', 'BRL', 'CLP', 'UYU', 'PEN', 'MXN'];

let shortFmt, shortYearFmt, longFmt, rtf, money, numFmts = new Map(), locale = 'es-AR';
/** (Re)crea los formateadores con el idioma y la moneda vigentes: se llama al arrancar y cuando la agencia tiene su propia configuración. */
export function applyLocale() {
  const make = (locale, currency) => {
    shortFmt = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
    shortYearFmt = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    longFmt = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    money = new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 2 });
  };
  numFmts = new Map();
  try { make(cfg.LOCALE, cfg.CURRENCY || 'ARS'); locale = cfg.LOCALE; } catch (_) { make('es-AR', 'ARS'); locale = 'es-AR'; }   // un valor inválido nunca rompe la app
}
applyLocale();

/** Funciones de vista que se mezclan en cualquier componente de Alpine. */
export const helpers = {
  initials(name = '') { return (name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase(); },
  // Proporción áurea sobre el rango de 140°: ids parecidos (p1, p2…) caen en tonos bien distintos. Solo 180–319° (verdeazulados, azules y violetas):
  // los monogramas y avatares no usan el rojo, el ámbar ni el verde de los estados (STYLE-GUIDE §3)
  hue(id) { let h = 0; for (const c of String(id || '')) h = (h * 31 + c.charCodeAt(0)) % 3600; return 180 + Math.floor((h * 0.618034) % 1 * 140); },
  /** «30 oct» para fechas del año en curso y «30 oct 2024» para las demás (los datos abarcan varios años). */
  fmtShort(d, withYear = false) {
    if (!d) return '';
    const day = String(d).slice(0, 10), ms = dayNum(day) * 864e5, clean = x => x.replace(/\./g, '').replace(/\bsept\b/, 'sep');   // todos los meses en 3 letras (Intl da «sept»)
    if (!withYear && day.slice(0, 4) === todayIn(cfg.TIMEZONE).slice(0, 4)) return clean(shortFmt.format(ms));
    // «2 oct 2025»: en el orden del idioma, pero sin los «de» ni las comas que agrega Intl
    return clean(shortYearFmt.formatToParts(ms).map(x => x.type === 'literal' ? ' ' : x.value).join('').replace(/\s+/g, ' ').trim());
  },
  fmtLong(d) { return d ? longFmt.format(dayNum(d) * 864e5) : ''; },
  fmtMoney(n) { return money.format(Number(n) || 0); },
  /** Importe en una moneda; sin moneda, la base de la agencia. */
  fmtMoneyIn(n, currency) {
    if (!currency || currency === (cfg.CURRENCY || 'ARS')) return this.fmtMoney(n);
    try { return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(n) || 0); } catch (_) { return this.fmtMoney(n); }
  },
  /** Centavos → «US$ 1.234,56». En la base todo el dinero son centavos enteros (docs/DATA-MODEL.md). */
  fmtCents(cents, currency) { return cents == null ? '' : this.fmtMoneyIn((Number(cents) || 0) / 100, currency); },
  /** Centavos sin decimales («US$ 1.235»): para KPIs y tablas resumen. */
  fmtCentsShort(cents, currency) {
    if (cents == null) return '';
    try { return new Intl.NumberFormat(locale, { style: 'currency', currency: currency || cfg.CURRENCY || 'ARS', maximumFractionDigits: 0 }).format(Math.round((Number(cents) || 0) / 100)); }
    catch (_) { return this.fmtCents(cents, currency); }
  },
  /** Minutos → «12:30» (horas:minutos). */
  fmtHours(min) { return fmtDuration(min); },
  /** Minutos → «12,5 h». */
  hoursText(min, max = 1) { return this.num((Number(min) || 0) / 60, max) + '\u00a0h'; },
  /** Clase de ritmo (`pace-ok` / `pace-warn` / `pace-over`) de una utilización en %. */
  utilPace(pct) { return pct > UTIL_BANDS.high ? 'pace-over' : pct >= UTIL_BANDS.low ? 'pace-ok' : 'pace-warn'; },
  UTIL_LEGEND,
  UTIL_TEXT,
  /** Ícono de cada estado (`.state`): forma además del color. */
  STATE_ICON: { ok: 'check', 'pace-ok': 'check', warn: 'alert', 'pace-warn': 'trending-down', over: 'alert', 'pace-over': 'alert', info: 'info' },
  /** Texto de un valor de la base: `lbl('clientStatus', 'active')` → «Activo». */
  lbl(group, value) { return LABELS[group]?.[value] ?? value ?? ''; },
  LABELS,
  /** Número con el separador decimal y de miles del idioma de la agencia (`num(39.4)` → «39,4»). */
  num(n, max = 1) {
    if (n == null || n === '' || !Number.isFinite(Number(n))) return '';
    if (!numFmts.has(max)) numFmts.set(max, new Intl.NumberFormat(locale, { maximumFractionDigits: max }));
    return numFmts.get(max).format(Number(n));
  },
  /** Porcentaje legible: `pctText(39.4)` → «39,4 %». */
  pctText(n, max = 1) { const v = this.num(n, max); return v === '' ? '' : v + '\u00a0%'; },
  /** Cifra de KPI en tres partes para achicar la moneda y la unidad (`.cur`, `.unit` en ui/patterns.css):
   *  `figParts('US$ 3.606/mes')` → ['US$ ', '3.606', '/mes']; `figParts('12,5 h')` → ['', '12,5', ' h']. Sin número, todo va en el medio.
   *  El signo va con la cifra, a tamaño completo, aunque venga delante de la moneda: `figParts('−US$ 1.200')` → ['US$ ', '−1.200', '']. */
  figParts(text) {
    const s = String(text ?? ''), m = s.match(/^([+\-−]?)(\D*?)([+\-−]?\d(?:[\d.,]*\d)?)(.*)$/s);
    return m ? [m[2], m[1] + m[3], m[4]] : ['', s, ''];
  },
  /** `plural(1, 'abierta', 'abiertas')` → «1 abierta»; `plural(2, 'abierta', 'abiertas')` → «2 abiertas». */
  plural(n, one, other) { return this.num(n, 3) + ' ' + (Number(n) === 1 ? one : other); },
  dayIn(ts) { return dayIn(ts, cfg.TIMEZONE); },
  /** Instante → «14:05» (24 h, zona horaria de la agencia). */
  time(ts) {
    if (!ts) return '';
    try { return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: cfg.TIMEZONE || 'America/Argentina/Buenos_Aires' }).format(new Date(ts)); }
    catch (_) { return new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ts)); }
  },
  /** Instante → «8 nov · 14:05» (fecha y hora en la zona horaria de la agencia). */
  when(ts) { return ts ? this.fmtShort(this.dayIn(ts)) + ' · ' + this.time(ts) : ''; },
  pct(a, b) { return b ? Math.round((a / b) * 100) : 0; },
  relTime(ts) {
    if (!ts) return '';
    const s = (new Date(ts) - Date.now()) / 1000, a = Math.abs(s);
    const [v, u] = a < 60 ? [s, 'second'] : a < 3600 ? [s / 60, 'minute'] : a < 86400 ? [s / 3600, 'hour'] : a < 2592000 ? [s / 86400, 'day'] : [s / 2592000, 'month'];
    return rtf.format(Math.round(v), u);
  },
  msg(e) { return e?.message || String(e); },
  /** Si el error es una función o tabla de la base que no existe, devuelve un texto para el usuario y deja el nombre de la migración en la consola; si no, null. */
  missingFeature(e, migration) {
    if (!isMissing(e)) return null;
    console.warn('Falta aplicar la migración ' + migration + ' en Supabase.');
    return 'Esta función todavía no está habilitada en el servidor. Avisá a quien administra el sistema.';
  },
};

// ---- registro de módulos: cada pantalla se registra y aparece sola en el menú y la paleta ⌘K
export const modules = routes.filter(m => demo || !m.demoOnly).map(m => ({ ...m, template: '/views/' + m.id + '.html' }));
/** Módulo montado (su componente de Alpine), para llamarlo desde otro: `instanceOf('clients')?.open(id)`. */
// ---- formularios: cambios sin guardar y errores en el campo (docs/MODULES.md → «Formularios»)
/**
 * Protege un <dialog> con cambios sin guardar. `isDirty()` dice si hay algo para perder. Esc y el clic en el fondo piden confirmación;
 * para cerrar desde un botón usá `await closeGuarded(dialog)`. El shell también lo consulta antes de cambiar de pantalla (`app.go`).
 */
export function guardDialog(dialog, isDirty) {
  if (!dialog) return;
  dialog._gfDirty = isDirty;
  if (dialog._gfGuarded) return;
  dialog._gfGuarded = true;
  // En fase de captura y frenando al resto: Basecoat también escucha `cancel` y cerraría el panel (con animación) antes de que se pueda preguntar.
  dialog.addEventListener('cancel', e => { if (dialog._gfDirty?.()) { e.preventDefault(); e.stopImmediatePropagation(); closeGuarded(dialog); } }, true);
}
/**
 * Pantallas con formulario propio (no son un <dialog>, p. ej. Configuración): registran acá si tienen cambios sin guardar.
 * `app().go()` lo consulta antes de salir de esa pantalla. Uso: `registerPageGuard('agency', () => this.dirty)`.
 */
export const pageGuards = new Map();
export const registerPageGuard = (moduleId, isDirty) => pageGuards.set(moduleId, isDirty);

/** Cierra el diálogo; si tiene cambios sin guardar, pregunta antes. Devuelve true si se cerró. */
export async function closeGuarded(dialog, opts) {
  if (!dialog?.open) return true;
  if (dialog._gfDirty?.() && !(await app().confirmDiscard(opts))) return false;
  dialog._gfDirty = null; dialog.close(); return true;
}
/**
 * Lleva la vista al primer campo con error dentro de `root` (un campo con `data-invalid="true"` o `aria-invalid="true"`) y le da el foco.
 * Llamalo después de marcar los errores (esperá al siguiente tick de Alpine: `this.$nextTick(() => focusFirstError(this.$el))`).
 */
export function focusFirstError(root = document) {
  const bad = root.querySelector('[data-invalid="true"], [aria-invalid="true"]');
  if (!bad) return false;
  bad.scrollIntoView({ block: 'center', behavior: 'smooth' });
  (bad.matches('input, select, textarea, button') ? bad : bad.querySelector('input, select, textarea, button'))?.focus({ preventScroll: true });
  return true;
}

export const instanceOf = id => { const el = document.querySelector(`[data-controller="${id}"]`); return el && window.Alpine?.$data(el); };
// Los metadatos están en routes.js. El módulo aporta la lógica al importarse.
export function register(m) {
  const route = modules.find(x => x.id === m.id);
  if (!route) throw new Error('Falta la ruta del módulo ' + m.id);
  Object.assign(route, m);
}
