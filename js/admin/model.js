// Backoffice: funciones puras (sin DOM ni Supabase) para clasificar agencias, filtrar, ordenar, armar gráficos y exportar a CSV.
// Las usan main.js y tests/admin.test.mjs.

const DAY = 864e5;

/** Días enteros desde `ts` hasta `now` (null si no hay fecha). */
export const daysSince = (ts, now = Date.now()) => (ts ? Math.max(0, Math.floor((now - new Date(ts).getTime()) / DAY)) : null);

/**
 * Estado comercial de una agencia según su último ingreso:
 * nueva (creada hace ≤ 7 días) · activa (ingresó hace ≤ 14) · en riesgo (≤ 45) · inactiva (más) · sin ingresos (nadie volvió a entrar).
 */
export const AGENCY_STATUS = [['new', 'Nueva'], ['active', 'Activa'], ['at_risk', 'En riesgo'], ['inactive', 'Inactiva'], ['never', 'Sin ingresos']];
export function agencyStatus(a, now = Date.now()) {
  if (daysSince(a.created_at, now) <= 7) return 'new';
  const d = daysSince(a.last_login_at, now);
  if (d == null) return 'never';
  return d <= 14 ? 'active' : d <= 45 ? 'at_risk' : 'inactive';
}
export const statusLabel = key => (AGENCY_STATUS.find(s => s[0] === key) || [key, key])[1];
export const statusTone = key => ({ new: 'info', active: 'ok', at_risk: 'warn', inactive: 'bad', never: 'muted' })[key] || '';

/** Variación porcentual entre dos períodos. null si no hay con qué comparar. */
export function pctDelta(cur, prev) {
  cur = Number(cur) || 0; prev = Number(prev) || 0;
  if (prev === 0) return null;
  return Math.round(((cur - prev) / prev) * 100);
}

/** Quita acentos y mayúsculas para buscar. */
export const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const matches = (q, ...fields) => { const t = norm(q).trim(); return !t || fields.some(f => norm(f).includes(t)); };

export function filterAgencies(list, { q = '', status = 'all' } = {}, now = Date.now()) {
  return list.filter(a => (status === 'all' || agencyStatus(a, now) === status) && matches(q, a.name, a.owner_name, a.owner_email));
}
export function filterUsers(list, { q = '', kind = 'all' } = {}) {
  return list.filter(u => (kind === 'all'
    || (kind === 'unconfirmed' && !u.confirmed)
    || (kind === 'no_agency' && !u.tenant_id)
    || (kind === 'owners' && u.is_owner)
    || (kind === 'admins' && u.is_admin)
    || (kind === 'never' && !u.last_sign_in_at)) && matches(q, u.email, u.name, u.tenant_name));
}

/** Ordena una copia por `key` (texto sin acentos, números y fechas); los vacíos siempre al final. */
export function sortRows(rows, key, dir = 'desc') {
  const k = dir === 'asc' ? 1 : -1;
  const val = r => { const v = r[key]; return typeof v === 'string' && /^\d{4}-\d\d-\d\d/.test(v) ? new Date(v).getTime() : typeof v === 'string' ? norm(v) : v; };
  return [...rows].sort((a, b) => {
    const x = val(a), y = val(b);
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * k;
  });
}

/**
 * Geometría de un gráfico de barras y líneas en un lienzo de w × h (sin ejes: el valor se lee en el título de cada barra).
 * series: [{ d, n }]. Devuelve el máximo, las barras, y los trazos de línea y de área.
 */
export function chartGeom(series, { w = 300, h = 80, gap = 0.2 } = {}) {
  const n = series.length, max = Math.max(1, ...series.map(s => Number(s.n) || 0));
  const slot = n ? w / n : w, bw = Math.max(0.5, slot * (1 - gap));
  const bars = series.map((s, i) => {
    const v = Number(s.n) || 0, bh = v ? Math.max(1.5, (v / max) * (h - 4)) : 0;
    return { d: s.d, n: v, x: +(i * slot + (slot - bw) / 2).toFixed(2), y: +(h - bh).toFixed(2), w: +bw.toFixed(2), h: +bh.toFixed(2) };
  });
  const pts = series.map((s, i) => [+(i * slot + slot / 2).toFixed(2), +(h - 2 - ((Number(s.n) || 0) / max) * (h - 6)).toFixed(2)]);
  const line = pts.length ? 'M' + pts.map(p => p.join(' ')).join(' L') : '';
  const area = pts.length ? `${line} L${pts[pts.length - 1][0]} ${h} L${pts[0][0]} ${h} Z` : '';
  return { max, bars, line, area, pts };
}

/** Suma de la serie. */
export const total = series => series.reduce((t, s) => t + (Number(s.n) || 0), 0);

/** Texto de CSV de un celda; neutraliza fórmulas (=, +, -, @) para que Excel no las ejecute. */
function csvCell(v) {
  let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
/** CSV con BOM (Excel lo abre bien con acentos). cols: [[clave, título], …]. */
export function toCsv(rows, cols) {
  const head = cols.map(c => csvCell(c[1])).join(',');
  const body = rows.map(r => cols.map(c => csvCell(typeof c[2] === 'function' ? c[2](r) : r[c[0]])).join(','));
  return '﻿' + [head, ...body].join('\r\n') + '\r\n';
}

/** Porcentaje entero de a sobre b (0 si b es 0). */
export const ratio = (a, b) => (b ? Math.round((a / b) * 100) : 0);

/** Qué mirar hoy: lista priorizada con lo que pide atención del equipo de Growthfy. */
export function attentionItems(ov, agencies = [], now = Date.now()) {
  const out = [];
  const s = ov?.support || {};
  if (s.bugs_new > 0) out.push({ tone: 'bad', icon: 'bug', text: `${s.bugs_new} ${s.bugs_new === 1 ? 'reporte nuevo sin atender' : 'reportes nuevos sin atender'}`, go: 'bugs' });
  if (s.errors_24h > 0) out.push({ tone: 'warn', icon: 'alert', text: `${s.errors_24h} ${s.errors_24h === 1 ? 'error' : 'errores'} en las últimas 24 h (${s.users_with_errors_24h} ${s.users_with_errors_24h === 1 ? 'persona afectada' : 'personas afectadas'})`, go: 'logs' });
  const risk = agencies.filter(a => ['at_risk'].includes(agencyStatus(a, now)) && (a.clients > 0 || a.time_entries > 0));
  if (risk.length) out.push({ tone: 'warn', icon: 'trending-down', text: `${risk.length} ${risk.length === 1 ? 'agencia con datos cargados dejó de entrar' : 'agencias con datos cargados dejaron de entrar'} (más de 14 días)`, go: 'agencies', filter: 'at_risk' });
  const stuck = agencies.filter(a => agencyStatus(a, now) === 'new' && a.clients === 0 && daysSince(a.created_at, now) >= 2);
  if (stuck.length) out.push({ tone: 'info', icon: 'users', text: `${stuck.length} ${stuck.length === 1 ? 'agencia nueva todavía sin clientes' : 'agencias nuevas todavía sin clientes'}: ofrecerles ayuda`, go: 'agencies', filter: 'new' });
  const t = ov?.totals || {};
  if (t.accounts_unconfirmed > 0) out.push({ tone: 'info', icon: 'mail', text: `${t.accounts_unconfirmed} ${t.accounts_unconfirmed === 1 ? 'cuenta sin confirmar el email' : 'cuentas sin confirmar el email'}`, go: 'users', filter: 'unconfirmed' });
  if (t.accounts_without_agency > 0) out.push({ tone: 'info', icon: 'building', text: `${t.accounts_without_agency} ${t.accounts_without_agency === 1 ? 'cuenta se registró y no creó su agencia' : 'cuentas se registraron y no crearon su agencia'}`, go: 'users', filter: 'no_agency' });
  return out;
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Contenido SVG de un gráfico de barras (kind 'bars') o de línea con área (kind 'line') para poner con x-html en un <svg viewBox="0 0 300 80">.
 * Cada barra / punto lleva su <title> con la fecha y el valor (tooltip nativo). `fmtDay(d)` da el texto de la fecha.
 */
export function chartSvg(series, { kind = 'bars', w = 300, h = 80, fmtDay = d => d, unit = '' } = {}) {
  const g = chartGeom(series, { w, h });
  const grid = [0.25, 0.5, 0.75].map(f => `<line class="gridline" x1="0" x2="${w}" y1="${(h * f).toFixed(1)}" y2="${(h * f).toFixed(1)}"/>`).join('');
  if (kind === 'line') {
    const dots = g.pts.map((p, i) => `<circle class="hit" cx="${p[0]}" cy="${p[1]}" r="${Math.max(2, w / series.length / 2)}"><title>${esc(fmtDay(series[i].d))}: ${series[i].n}${esc(unit)}</title></circle>`).join('');
    return `${grid}<path class="area" d="${g.area}"/><path class="line" d="${g.line}"/>${dots}`;
  }
  const rects = g.bars.map(b => `<rect class="bar${b.n ? '' : ' zero'}" x="${b.x}" y="${b.n ? b.y : h - 1}" width="${b.w}" height="${b.n ? b.h : 1}" rx="1"><title>${esc(fmtDay(b.d))}: ${b.n}${esc(unit)}</title></rect>`).join('');
  return grid + rects;
}
