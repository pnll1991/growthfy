// Módulo Proyectos: retainers mensuales (kind = 'retainer') y proyectos puntuales (kind = 'one_off') en un solo concepto con tipo.
// Lista con consumo del mes, panel con datos, meses, ajustes de fee, horas, tareas y rentabilidad. Docs: docs/MODULES.md y docs/DATA-MODEL.md.
//
// Modo real:
//  * Horas: nunca se lee time_entry directo (las tarifas no se pueden leer y RLS deja ver solo las propias sin horas:view_all). Se usa la RPC
//    project_usage(p_from, p_to, p_project_ids) y A.usageToEntries: tarjetas (mes anterior y actual; todo el historial de los puntuales),
//    horas por persona del mes y rentabilidad (labor_cents, solo con finanzas:view).
//  * Meses del retainer: RPC retainer_periods(p_project_id, p_from, p_to). La demo los calcula con computePeriods (las mismas reglas).
//  * Ajustes: RPC apply_fee_adjustment. El primer project_fee de un retainer lo crea un trigger de la base (acá no se inserta).
//  * Montos (20261218000100_no_money): project.fee_cents y hourly_rate_cents no se leen directo (se piden las columnas de PROJECT_COLS); con
//    proyectos:fees llegan por la RPC project_money y se suman a cada proyecto. Sin él, ni fee, ni precio, ni tarifa, ni ajustes (quedan en null).
//  * Editar sin montos (20261223000300_project_edit): con proyectos:edit y sin proyectos:manage el panel edita solo EDIT_FIELDS (nombre,
//    responsables, fechas y estado) y marca entregables; fee, moneda, horas y ajustes quedan en solo lectura (la base lo cierra igual).
import { app, emitChange, cfg, demo, db, check, helpers, register, instanceOf, LABELS, CURRENCIES, guardDialog, closeGuarded, focusFirstError, PACE_TEXT, tid, shortcutBlocked, tabFromKey } from '../core.js';
import { table, requirePerm, delay, clone, fail, deny, demoHas, demoMeId, demoToday } from '../demo/db.js';
import * as A from '../data/agency.js';
import { adjustApplied } from '../data/alerts.js';

export { adjustApplied };

const VIEW = 'proyectos:view', EDIT = 'proyectos:edit', MANAGE = 'proyectos:manage', FEES = 'proyectos:fees';
const { PROJECT_COLS, withMoney, stripMoney } = A;
const KINDS = ['retainer', 'one_off'], STATUSES = ['active', 'paused', 'done', 'cancelled'], PRICINGS = ['fixed', 'hourly', 'capped'];
const ROLLOVERS = ['none', 'next_month', 'capped'], ADJUSTS = ['none', 'ipc', 'usd', 'fixed_pct'];
const NAME_MIN = 2, NAME_MAX = 160;   // 160: el máximo de la base (project_name_len) y del MCP; con menos, un proyecto creado por el MCP no se podía editar
const pad = n => String(n).padStart(2, '0');

// ================================================================ funciones puras (tests/projects.test.mjs)
export { PACE_TEXT };

/** Fecha desplazada n meses conservando el día (31 ene + 1 → 28/29 feb). */
export function addMonthsDate(d, n) {
  const day = Number(String(d).slice(8, 10)) || 1, p = A.addMonths(A.periodOf(d), n);
  return p.slice(0, 8) + pad(Math.min(day, A.daysInPeriod(p)));
}
/** Fee sugerido con un porcentaje de ajuste (redondeado a centavos enteros). */
export const suggestFee = (feeCents, pct) => Math.round((Number(feeCents) || 0) * (1 + (Number(pct) || 0) / 100));
/** Porcentaje entre dos fees (null si no hay base). */
export const pctChange = (from, to) => (from ? ((Number(to) - Number(from)) / Number(from)) * 100 : null);
/** Próxima fecha de ajuste después de aplicar uno que vale desde `effectiveOn`: corre next_adjust_on cada adjust_every_months. */
export function nextAdjustAfter(p, effectiveOn) {
  const every = Number(p.adjust_every_months) || 0;
  if (!every || !p.adjust_index || p.adjust_index === 'none') return p.next_adjust_on ?? null;
  let next = addMonthsDate(p.next_adjust_on || effectiveOn, every);
  while (next <= effectiveOn) next = addMonthsDate(next, every);
  return next;
}
/** Minutos → texto para un input de horas: 1200 → «20», 1230 → «20:30». */
export const minutesToInput = min => (min == null || min === '' ? '' : (Number(min) % 60 ? A.fmtDuration(min) : String(Number(min) / 60)));

/** Reglas del proyecto (las mismas que la base). Recibe la fila con centavos y minutos. Devuelve '' o el texto del error.
 *  `feeOptional`: al editar no se exige fee ni precio si el proyecto ya no lo tenía o si el fee no se toca (el de un mensual cambia con
 *  Ajustes de fee). La base acepta 0 y el MCP (create_project) crea proyectos sin fee: sin esto, esos proyectos no se podían editar. */
export function validateProject(r, { skipContract = false, internal = false, feeOptional = false } = {}) {
  const name = String(r.name ?? '').trim();
  if (!r.client_id) return 'Elegí el cliente.';
  if (name.length < NAME_MIN) return `El nombre necesita al menos ${NAME_MIN} caracteres.`;
  if (name.length > NAME_MAX) return `El nombre puede tener hasta ${NAME_MAX} caracteres.`;
  if (!KINDS.includes(r.kind)) return 'Elegí si es un proyecto mensual o puntual.';
  if (!STATUSES.includes(r.status)) return 'El estado no es válido.';
  if (!/^[A-Z]{3}$/.test(r.currency || '')) return 'Elegí la moneda.';
  if (!r.start_on) return 'Elegí la fecha de inicio.';
  if (r.end_on && r.end_on < r.start_on) return 'La fecha de fin no puede ser anterior al inicio.';
  if (['done', 'cancelled'].includes(r.status) && !r.end_on) return 'Para terminar o cancelar el proyecto indicá la fecha de fin.';
  const hours = r.hours_budget_minutes, fee = Number(r.fee_cents) || 0, rate = Number(r.hourly_rate_cents) || 0;
  if (hours != null && (!Number.isInteger(hours) || hours < 0)) return 'Las horas tienen que ser un número positivo.';
  if (fee < 0 || rate < 0) return 'Los montos no pueden ser negativos.';
  if (r.kind === 'retainer') {
    if (r.pricing !== 'fixed') return 'Un proyecto mensual siempre tiene fee fijo.';
    if (fee <= 0 && !feeOptional) return 'Escribí el fee mensual.';
    if (skipContract) return '';   // cambiar el estado (pausar, terminar, archivar) no revalida rollover ni ajuste: docs/DATA-MODEL.md → «Pausar un proyecto»
    if (!ROLLOVERS.includes(r.rollover)) return 'Elegí qué pasa con las horas que no se usan.';
    if (r.rollover !== 'none' && !hours) return 'Para pasar horas al mes siguiente, indicá las horas incluidas por mes.';
    if (r.rollover === 'capped' && !(Number(r.rollover_cap_minutes) > 0)) return 'Indicá el tope de horas que pasan al mes siguiente.';
    if (!ADJUSTS.includes(r.adjust_index)) return 'Elegí cómo se ajusta el fee.';
    if (r.adjust_index !== 'none') {
      if (!(Number.isInteger(Number(r.adjust_every_months)) && Number(r.adjust_every_months) >= 1 && Number(r.adjust_every_months) <= 24)) return 'Indicá cada cuántos meses se ajusta el fee (de 1 a 24).';
      if (!r.next_adjust_on) return 'Indicá la fecha del próximo ajuste.';
      if (r.adjust_index === 'fixed_pct' && !(Number(r.adjust_pct) > 0 && Number(r.adjust_pct) <= 1000)) return 'Indicá el porcentaje de ajuste (mayor que 0).';
    }
  } else {
    if (!PRICINGS.includes(r.pricing)) return 'Elegí cómo se cobra el proyecto.';
    if (internal) return '';   // horas internas: no se cobra, no lleva precio ni tarifa
    if (r.pricing === 'fixed' && fee <= 0 && !feeOptional) return 'Escribí el precio total del proyecto.';
    if (r.pricing !== 'fixed' && rate <= 0) return 'Escribí la tarifa por hora.';
    if (r.pricing === 'capped' && !hours) return 'Indicá el tope de horas.';
  }
  return '';
}

/** Entregable pactado ({ name, quantity }): '' o el texto del error (las mismas reglas que la base). */
export function validateDeliverable(r) {
  const name = String(r?.name ?? '').trim();
  if (!name) return 'Escribí qué se entrega (por ejemplo «Posteos»).';
  if (name.length > 120) return 'El nombre puede tener hasta 120 caracteres.';
  if (!(Number.isInteger(r.quantity) && r.quantity >= 1 && r.quantity <= 9999)) return 'La cantidad tiene que ser un número entre 1 y 9.999.';
  return '';
}
/** Ritmo de los entregables (A.deliverableProgress.pace) → texto y tono de las barras (`pace-ok` / `pace-warn`). */
export const DELIVERY_TEXT = { done: 'Completo', ok: 'Al día', behind: 'Atrasado' };
export const deliveryTone = pace => (pace === 'behind' ? 'warn' : 'ok');

/** Al editar, ¿se puede guardar sin fee? Sí si el patch no toca el fee o si el proyecto ya estaba sin fee (lo dejó así el MCP); no si se lo sacan. */
export const editFeeOptional = (cur, patch) => !('fee_cents' in (patch || {})) || !(Number(cur?.fee_cents) > 0);

/** ¿El patch solo cambia el estado o el archivo del proyecto? (entonces no se revalidan rollover ni ajuste). */
export const isStatusPatch = patch => Object.keys(patch || {}).length > 0 && Object.keys(patch).every(k => ['status', 'end_on', 'archived_at'].includes(k));

/** Limpia los campos que no aplican al tipo y a la modalidad (así la base no guarda datos contradictorios). */
export function normalizeProject(r) {
  const x = { ...r, name: String(r.name ?? '').trim() };
  if (x.kind === 'retainer') {
    Object.assign(x, { pricing: 'fixed', hourly_rate_cents: null });
    if (x.rollover !== 'capped') x.rollover_cap_minutes = null;
    if (x.adjust_index === 'none') Object.assign(x, { adjust_every_months: null, adjust_pct: null, next_adjust_on: null });
    else if (x.adjust_index !== 'fixed_pct') x.adjust_pct = null;
  } else {
    Object.assign(x, { rollover: 'none', rollover_cap_minutes: null, adjust_index: 'none', adjust_every_months: null, adjust_pct: null, next_adjust_on: null });
    if (x.pricing === 'fixed') x.hourly_rate_cents = null;
    else x.fee_cents = 0;
  }
  return x;
}

/** Fila de proyecto → borrador del formulario (textos). */
export function draftFrom(p) {
  return {
    id: p.id || null, client_id: p.client_id || '', name: p.name || '', kind: p.kind || '', status: p.status || 'active', currency: p.currency || 'ARS',
    fee: A.centsToInput(p.fee_cents || null), pricing: p.pricing || 'fixed', rate: A.centsToInput(p.hourly_rate_cents), hours: minutesToInput(p.hours_budget_minutes),
    rollover: p.rollover || 'none', rollover_cap: minutesToInput(p.rollover_cap_minutes), adjust_index: p.adjust_index || 'none',
    adjust_every_months: p.adjust_every_months == null ? '' : String(p.adjust_every_months), adjust_pct: p.adjust_pct == null ? '' : String(p.adjust_pct).replace('.', ','),
    next_adjust_on: p.next_adjust_on || '', start_on: p.start_on || '', end_on: p.end_on || '', owner_id: p.owner_id || '', co_owner_id: p.co_owner_id || '',
  };
}

/** Borrador → fila. Devuelve { row } o { error, field } con un mensaje para mostrar. */
export function rowFromDraft(d, { internal = false, feeOptional = false } = {}) {
  const money = (v, field, what) => { if (String(v ?? '').trim() === '') return { v: null }; const c = A.toCents(v); return c == null || c < 0 ? { error: `Revisá ${what}: escribí un número, por ejemplo 1.400.000.`, field } : { v: c }; };
  const dur = (v, field, what) => { if (String(v ?? '').trim() === '') return { v: null }; const m = A.parseDuration(v); return m == null ? { error: `Revisá ${what}: escribí horas como «20» o «20:30».`, field } : { v: m }; };
  const fee = money(d.fee, 'fee', d.kind === 'retainer' ? 'el fee' : 'el precio'), rate = money(d.rate, 'rate', 'la tarifa por hora');
  const hours = dur(d.hours, 'hours', 'las horas'), cap = dur(d.rollover_cap, 'rollover_cap', 'el tope de rollover');
  for (const x of [fee, rate, hours, cap]) if (x.error) return x;
  const pctS = String(d.adjust_pct ?? '').trim().replace(',', '.'), pct = pctS === '' ? null : Number(pctS);
  if (pct != null && !Number.isFinite(pct)) return { error: 'Revisá el porcentaje de ajuste: escribí un número, por ejemplo 8,5.', field: 'adjust_pct' };
  const every = String(d.adjust_every_months ?? '').trim() === '' ? null : Number(d.adjust_every_months);
  const row = normalizeProject({
    client_id: d.client_id || null, name: d.name, kind: d.kind, status: d.status || 'active', currency: d.currency, fee_cents: fee.v ?? 0, pricing: d.kind === 'retainer' ? 'fixed' : d.pricing,
    hourly_rate_cents: rate.v, hours_budget_minutes: hours.v, rollover: d.rollover, rollover_cap_minutes: cap.v, adjust_index: d.adjust_index,
    adjust_every_months: every, adjust_pct: pct, next_adjust_on: d.next_adjust_on || null, start_on: d.start_on || null, end_on: d.end_on || null, ...A.normalizeOwners(d.owner_id || null, d.co_owner_id || null),
  });
  const error = validateProject(row, { internal, feeOptional });
  if (error) return { error, field: fieldOf(error) };
  return { row };
}
const FIELD_HINTS = [[/cliente/, 'client_id'], [/nombre/, 'name'], [/moneda/, 'currency'], [/inicio/, 'start_on'], [/fin/, 'end_on'], [/fee mensual|precio total/, 'fee'],
  [/tarifa/, 'rate'], [/tope de horas que pasan/, 'rollover_cap'], [/horas incluidas|tope de horas|horas tienen/, 'hours'], [/cada cuántos/, 'adjust_every_months'],
  [/próximo ajuste/, 'next_adjust_on'], [/porcentaje/, 'adjust_pct']];
const fieldOf = msg => FIELD_HINTS.find(([re]) => re.test(msg))?.[1] || '';

/** Lo que se cambia con proyectos:edit sin proyectos:manage: las mismas columnas que private.project_edit_columns() en la base. */
export const EDIT_FIELDS = ['name', 'owner_id', 'co_owner_id', 'status', 'start_on', 'end_on'];
/** ¿El patch toca solo EDIT_FIELDS? (lo que puede guardar quien edita sin montos). */
export const isEditPatch = patch => Object.keys(patch || {}).length > 0 && Object.keys(patch).every(k => EDIT_FIELDS.includes(k));
/** Borrador → patch de quien edita sin montos: nombre, responsables y fechas (el estado va por su diálogo). Mismas reglas que validateProject
 *  para esos campos; `status` es el estado actual (terminado o cancelado piden fecha de fin). Devuelve { row } o { error, field }. */
export function editRowFromDraft(d, { status = d.status } = {}) {
  const row = { name: String(d.name ?? '').trim(), start_on: d.start_on || null, end_on: d.end_on || null, ...A.normalizeOwners(d.owner_id || null, d.co_owner_id || null) };
  const error = row.name.length < NAME_MIN ? `El nombre necesita al menos ${NAME_MIN} caracteres.` : row.name.length > NAME_MAX ? `El nombre puede tener hasta ${NAME_MAX} caracteres.`
    : !row.start_on ? 'Elegí la fecha de inicio.' : row.end_on && row.end_on < row.start_on ? 'La fecha de fin no puede ser anterior al inicio.'
    : ['done', 'cancelled'].includes(status) && !row.end_on ? 'Para terminar o cancelar el proyecto indicá la fecha de fin.' : '';
  return error ? { error, field: fieldOf(error) } : { row };
}

/** Agrupa time_entry por proyecto (para no recorrer todas las horas por cada tarjeta). */
export function byProject(entries) { const m = {}; for (const e of entries) (m[e.project_id] ||= []).push(e); return m; }

/**
 * Resumen de una tarjeta. ctx = { today, entries (del proyecto), fees, warnPct, critPct, adjustNotice, contractNotice, hours, dl }.
 * Retainer: período actual (A.retainerPeriod). Puntual: presupuesto (A.oneOffBudget) y % del plazo transcurrido.
 * `hours: false` (la agencia no carga horas): no hay consumo ni ritmo de horas. `dl`: avance de entregables (A.deliverableProgress); atrasado suma riesgo.
 */
export function summarize(p, ctx) {
  const { today, fees = [], warnPct = 80, critPct = 100, adjustNotice = 15, contractNotice = 30, hours = true, dl = null } = ctx;
  const entries = hours ? ctx.entries || [] : [];
  if (!hours) p = { ...p, hours_budget_minutes: null, rollover: 'none' };
  const cur = A.periodOf(today), live = ['active', 'paused'].includes(p.status) && !p.archived_at;
  const days = d => (d ? A.dayNum(d) - A.dayNum(today) : null);
  const s = { id: p.id, live, endDays: days(p.end_on), adjustDays: null, risk: 0 };
  if (p.kind === 'retainer') {
    const per = A.retainerPeriod(p, cur, entries, { today, fees, warnPct, critPct });
    Object.assign(s, { period: per, runs: A.retainerRunsIn(p, cur), fee_cents: A.feeFor(p, cur, fees), used: per.used, available: per.available, rollover_in: per.rollover_in,
      burn_pct: per.burn_pct, bar_pct: Math.min(100, Number.isFinite(per.burn_pct) ? per.burn_pct : 100), elapsed_pct: per.elapsed_pct, pace: per.available || per.used ? per.pace : null });
    s.adjustApplied = adjustApplied(p, fees);   // ya hay un fee desde el mes del ajuste: no está vencido
    if (p.adjust_index && p.adjust_index !== 'none' && p.next_adjust_on && !s.adjustApplied) s.adjustDays = days(p.next_adjust_on);
    s.adjustDue = s.adjustDays != null && s.adjustDays <= adjustNotice;
    s.ending = s.endDays != null && s.endDays >= 0 && s.endDays <= contractNotice;
  } else {
    const b = A.oneOffBudget(p, entries, { warnPct, critPct });
    const span = p.end_on ? A.dayNum(p.end_on) - A.dayNum(p.start_on) + 1 : 0;
    const elapsed = span ? Math.max(0, Math.min(100, ((A.dayNum(today) - A.dayNum(p.start_on) + 1) / span) * 100)) : null;
    Object.assign(s, { used: b.used, available: b.budget, burn_pct: b.burn_pct, bar_pct: Math.min(100, b.burn_pct), elapsed_pct: elapsed, pace: b.budget ? b.pace : null });
    s.overdue = live && p.status === 'active' && s.endDays != null && s.endDays < 0;
    s.ending = live && s.endDays != null && s.endDays >= 0 && s.endDays <= 7;
  }
  // riesgo: primero lo que ya se pasó, después lo que consume rápido, entregas vencidas, ajustes y contratos por vencer
  s.risk = !live ? -1000 + (p.status === 'paused' ? 1 : 0)
    : (s.pace === 'over' ? 100 : s.pace === 'warn' ? 50 : 0) + (s.overdue ? 80 : 0) + (s.adjustDays != null && s.adjustDays < 0 ? 30 : s.adjustDue ? 10 : 0)
      + (s.ending ? 20 : 0) + Math.min(40, (Number.isFinite(s.burn_pct) ? s.burn_pct : 200) / 5) + (p.status === 'paused' ? -500 : 0);
  s.dl = dl;
  if (live && dl?.pace === 'behind') s.risk += 60;
  return s;
}

/** Meses a mostrar de un retainer: hasta 6 hasta el actual, sin pasar el inicio ni el fin del contrato. Del más nuevo al más viejo. */
export function periodWindow(p, today, n = 6) {
  const cur = A.periodOf(today), start = A.periodOf(p.start_on);
  const to = p.end_on && A.periodOf(p.end_on) < cur ? A.periodOf(p.end_on) : cur;
  let from = A.addMonths(to, -(n - 1)); if (from < start) from = start;
  return from > to ? [] : A.periodsBetween(from, to).reverse();
}
/**
 * Meses de un retainer con la misma forma que la RPC retainer_periods: { period, fee_cents, included, rollover_in, used, invoice_id }.
 * billed: { [period]: invoice_id } (líneas `fee` en facturas no anuladas).
 */
export function computePeriods(p, periods, entries, fees, billed = {}) {
  return periods.map(per => { const r = A.retainerPeriod(p, per, entries, { fees }); return { period: per, fee_cents: r.fee_cents, included: r.included, rollover_in: r.rollover_in, used: r.used, invoice_id: billed[per] || null }; });
}
/** Fila de la RPC (o de computePeriods) → fila para mostrar, con consumo y ritmo calculados por A.retainerPeriod. */
export function periodView(p, row, { today, warnPct = 80, critPct = 100 } = {}) {
  const available = (Number(row.included) || 0) + (Number(row.rollover_in) || 0), used = Number(row.used) || 0;
  // Se le pasa a retainerPeriod un proyecto sin rollover con las horas disponibles de ese mes: mismo cálculo de consumo y ritmo que el resto de la app.
  const r = A.retainerPeriod({ ...p, rollover: 'none', hours_budget_minutes: available }, row.period, [{ project_id: p.id, date: row.period, minutes: used }], { today, warnPct, critPct });
  const closed = !!today && row.period < A.periodOf(today);
  // Mes cerrado: el estado sale del resultado final, no del ritmo (closedStatus). Mes en curso: ritmo.
  return { ...row, closed, available, used, remaining: available - used, burn_pct: r.burn_pct, elapsed_pct: r.elapsed_pct, pace: closed ? null : (available || used ? r.pace : null),
    result: closed ? (used > available && available ? 'over' : 'ok') : null,
    bar_pct: Math.min(100, Number.isFinite(r.burn_pct) ? r.burn_pct : 100) };
}
/** Horas del mes por persona: [{ member_id, minutes, billable }] de mayor a menor. */
export function hoursByMember(entries) {
  const m = new Map();
  for (const e of entries) { const x = m.get(e.member_id) || { member_id: e.member_id, minutes: 0, billable: 0 }; x.minutes += e.minutes; if (e.billable !== false) x.billable += e.minutes; m.set(e.member_id, x); }
  return [...m.values()].sort((a, b) => b.minutes - a.minutes);
}
/** Mes del ajuste sugerido: el del próximo ajuste (si no pasó), o el actual; si ya hay un fee desde ese mes, el siguiente al último. */
export function suggestedEffective(p, fees, today) {
  const cur = A.periodOf(today), last = fees.filter(f => f.project_id === p.id).map(f => f.effective_on).sort().pop();
  let eff = p.next_adjust_on && A.periodOf(p.next_adjust_on) > cur ? A.periodOf(p.next_adjust_on) : cur;
  if (last && eff <= A.periodOf(last)) eff = A.addMonths(A.periodOf(last), 1);
  return eff;
}
const monthName = per => new Intl.DateTimeFormat('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(A.dayNum(per) * 864e5);

/**
 * Tramo del fee de un mensual que corrige «Corregir fee» (las mismas reglas que public.correct_project_fee): el de `feeId` o, sin él, el
 * vigente hoy (si el retainer todavía no empezó, el primero). Devuelve { fee_id, from, to, old_cents } (`to`: último mes del tramo, o null si
 * sigue) o null si no hay tramos.
 */
export function feeTramo(p, fees, today, feeId = null) {
  const mine = fees.filter(f => f.project_id === p.id).sort((a, b) => a.effective_on.localeCompare(b.effective_on));
  const cur = [A.periodOf(today), A.periodOf(p.start_on)].sort().pop();
  const f = feeId ? mine.find(x => x.id === feeId) : [...mine].reverse().find(x => x.effective_on <= cur) || mine[0];
  if (!f) return null;
  const next = mine.find(x => x.effective_on > f.effective_on);
  return { fee_id: f.id, from: f.effective_on, to: next ? A.addMonths(next.effective_on, -1) : null, old_cents: Number(f.fee_cents) || 0 };
}
/** Una línea para la interfaz: desde cuándo rige una corrección y qué pasa con lo ya facturado. `r`: respuesta (o vista previa) de correctFee. */
export function correctionScope(r) {
  if (!r) return '';
  const billed = Number(r.billed) || 0;
  if (r.kind === 'retainer') {
    const span = r.to ? `de ${monthName(A.periodOf(r.from))} a ${monthName(A.periodOf(r.to))}` : `desde ${monthName(A.periodOf(r.from))} en adelante`;
    return `Rige ${span}, todo ese tramo, sin crear un ajuste.`
      + (billed ? ` ${billed === 1 ? 'El mes ya facturado no cambia: su factura queda' : `Los ${billed} meses ya facturados no cambian: sus facturas quedan`} como está${billed === 1 ? '' : 'n'}.` : '');
  }
  return 'Rige para todo el proyecto.' + (billed ? ` ${billed === 1 ? 'La factura ya hecha no cambia' : `Las ${billed} facturas ya hechas no cambian`}.` : '');
}

/** La ayuda corta debajo del fee en Datos cuando se cambia: desde cuándo rige y que lo facturado no cambia. `r`: vista previa de correctFee. */
export function feeEditNote(r) {
  if (!r) return '';
  const billed = Number(r.billed) > 0 ? ' Lo ya facturado no cambia.' : '';
  if (r.kind === 'retainer') return `Corrige el fee desde ${monthName(A.periodOf(r.from))}${r.to ? ` hasta ${monthName(A.periodOf(r.to))}` : ''} (no es un ajuste).${billed}`;
  return billed.trim();
}
/** Una línea para la moneda: si hay facturas hechas, quedan en la moneda anterior y el cambio rige para lo que viene. `r`: vista previa de correctFee. */
export function currencyNote(r, oldCur) {
  if (r?.invoices == null) return `Rige para lo que viene: las facturas ya hechas quedan en ${oldCur}.`;   // sin la migración 20261222000200
  const n = Number(r.invoices) || 0;
  if (!n) return 'Rige para todo el proyecto: todavía no tiene facturas.';
  return `Rige para lo que viene: ${n === 1 ? 'la factura ya hecha queda' : `las ${n} facturas ya hechas quedan`} en ${oldCur}.`;
}
/** Al editar, el patch lleva la moneda y los montos solo si cambiaron (en la base, cambiarlos pide proyectos:fees y el fee de un mensual se
 *  guarda como corrección del tramo vigente: docs/DATA-MODEL.md → «Corregir el fee»). Así quien no ve los montos no los pisa. */
export function moneyPatch(patch, cur) {
  const out = { ...patch };
  for (const k of ['currency', 'fee_cents', 'hourly_rate_cents']) if (k in out && (out[k] ?? null) === (cur?.[k] ?? null)) delete out[k];
  return out;
}

// ================================================================ API real (Supabase)
/** PostgREST devuelve hasta 1000 filas por pedido: pide de a páginas. */
async function fetchAll(build) {
  const out = []; for (let i = 0; ; i += 1000) { const rows = check(await build().range(i, i + 999)); out.push(...rows); if (rows.length < 1000) return out; }
}
/** Horas agregadas de todo el equipo (RPC project_usage: sin columnas de tarifas; labor_cents solo con finanzas:view) → «entradas» de agency.js. */
async function usage(from, to, ids = null) {
  const rows = check(await db.rpc('project_usage', { p_from: from, p_to: to, p_project_ids: ids })) || [];
  return A.usageToEntries(rows.map(r => (typeof r === 'string' ? JSON.parse(r) : r)));
}

const realApi = {
  async list(today) {
    const t = tid(), prev = A.addMonths(A.periodOf(today), -1);
    const money = app().has(FEES);
    const [projects, clients, members, fees, recent, amounts] = await Promise.all([
      db.from('project').select(PROJECT_COLS).eq('tenant_id', t).order('name').then(check),
      db.from('client').select('id, name, currency, is_internal, status, archived_at').eq('tenant_id', t).order('name').then(check),
      db.from(app().memberTable).select('id, name, active').eq('tenant_id', t).eq('kind', 'human').order('name').then(check),   // sin los agentes de IA
      money ? fetchAll(() => db.from('project_fee').select('id, project_id, effective_on, fee_cents, reason').eq('tenant_id', t).order('effective_on')) : [],
      usage(prev, A.periodEnd(A.periodOf(today))),
      money ? db.rpc('project_money').then(check) : null,
    ]);
    // puntuales: también las horas anteriores al mes pasado (el presupuesto es de todo el proyecto)
    const oneOff = projects.filter(p => p.kind === 'one_off' && !p.archived_at && A.periodOf(p.start_on) < prev);
    const first = oneOff.map(p => A.periodOf(p.start_on)).sort()[0];
    const older = oneOff.length ? await usage(first, A.addDays(prev, -1), oneOff.map(p => p.id)) : [];
    return { projects: withMoney(projects, amounts), clients, members, fees, entries: [...recent, ...older] };
  },
  async count() {
    const { count, error } = await db.from('project').select('id, client!inner(is_internal)', { count: 'exact', head: true })
      .eq('tenant_id', tid()).eq('status', 'active').is('archived_at', null).eq('client.is_internal', false);
    if (error) throw error; return count;
  },
  async create(row) { return this.money(check(await db.from('project').insert({ ...row, tenant_id: tid() }).select(PROJECT_COLS).single())); },   // el trigger crea el primer project_fee
  async update(id, patch) { return this.money(check(await db.from('project').update(patch).eq('tenant_id', tid()).eq('id', id).select(PROJECT_COLS).single())); },
  /** El proyecto recién guardado con sus montos (si se pueden ver). */
  async money(p) { return withMoney([p], app().has(FEES) ? check(await db.rpc('project_money', { p_ids: [p.id] })) : null)[0]; },
  async setArchived(id, archived) { return this.update(id, { archived_at: archived ? new Date().toISOString() : null }); },
  async remove(id) { check(await db.from('project').delete().eq('tenant_id', tid()).eq('id', id).select('id').single()); },   // horas, gastos o facturas lo frenan (23503)
  async applyAdjustment(id, effective_on, fee_cents, reason) {
    check(await db.rpc('apply_fee_adjustment', { p_project_id: id, p_effective_on: effective_on, p_fee_cents: fee_cents, p_reason: reason }));
  },
  /** Corrige un monto mal cargado (no es un ajuste): public.correct_project_fee. Con `dry` solo devuelve qué cambiaría. */
  async correctFee(id, fee_cents, fee_id = null, note = '', dry = false) {
    return check(await db.rpc('correct_project_fee', { p_project_id: id, p_fee_cents: fee_cents, p_fee_id: fee_id, p_note: note || null, p_dry_run: dry }));
  },
  async corrections(id) {
    if (!app().has(FEES)) return [];
    const q = cols => db.from('project_fee_correction').select('id, fee_id, field, effective_on, old_cents, new_cents, note, member_id, created_at' + cols)
      .eq('tenant_id', tid()).eq('project_id', id).order('created_at', { ascending: false }).limit(50);
    const r = await q(', old_currency, new_currency');   // sin la migración 20261222000200, sin la moneda de cada valor
    return check(r.error ? await q('') : r);
  },
  async fees(id) { if (!app().has(FEES)) return []; return check(await db.from('project_fee').select('*').eq('tenant_id', tid()).eq('project_id', id).order('effective_on', { ascending: false })); },
  async periods(p, periods) {
    if (!periods.length) return [];
    const rows = check(await db.rpc('retainer_periods', { p_project_id: p.id, p_from: periods[periods.length - 1], p_to: periods[0] })) || [];
    return rows.map(r => (typeof r === 'string' ? JSON.parse(r) : r)).map(r => ({ period: String(r.period).slice(0, 10), fee_cents: r.fee_cents == null ? null : Number(r.fee_cents),
      included: Number(r.included ?? 0), rollover_in: Number(r.rollover_in ?? 0), used: Number(r.used ?? 0), invoice_id: r.invoice_id ?? null }))
      .sort((a, b) => b.period.localeCompare(a.period));
  },
  /** Entregables pactados y lo entregado por mes. Sin la migración 20261125 (o sin permiso) la lista sigue andando sin entregables. */
  async deliverables() {
    try {
      const t = tid();
      const [deliverables, logs] = await Promise.all([
        fetchAll(() => db.from('project_deliverable').select('id, project_id, name, quantity, position').eq('tenant_id', t).order('position').order('id')),
        fetchAll(() => db.from('deliverable_log').select('id, deliverable_id, period, done').eq('tenant_id', t).order('period').order('id')),
      ]);
      return { deliverables, logs };
    } catch (_) { return { deliverables: [], logs: [] }; }
  },
  async saveDeliverable({ id, ...row }) {
    return id ? check(await db.from('project_deliverable').update(row).eq('tenant_id', tid()).eq('id', id).select().single())
      : check(await db.from('project_deliverable').insert({ ...row, tenant_id: tid() }).select().single());
  },
  async removeDeliverable(id) { check(await db.from('project_deliverable').delete().eq('tenant_id', tid()).eq('id', id).select('id').single()); },   // lo entregado se borra en cascada
  async setDone(id, period, done) { return check(await db.rpc('set_deliverable_done', { p_deliverable_id: id, p_period: period, p_done: done })); },
  async monthEntries(id, period) { return usage(period, A.periodEnd(period), [id]); },
  async openTasks(id) {
    return check(await db.from('task').select('id, title, status, priority, end_date, assigned_to').eq('tenant_id', tid()).eq('project_id', id).neq('status', 'done').order('end_date').limit(100));
  },
  async finance(p, from) {
    const t = tid();
    const [entries, expenses, rates] = await Promise.all([
      usage(A.periodOf(p.start_on), A.periodEnd(A.periodOf(app().today)), [p.id]),   // todo el historial: «capped» reconoce ingreso acumulado
      db.from('expense').select('*').eq('tenant_id', t).eq('project_id', p.id).gte('date', from).then(check),
      db.from('fx_rate').select('currency, on_date, rate').eq('tenant_id', t).order('on_date').then(check),
    ]);
    return { entries, expenses, rates };
  },
};

// ================================================================ API de la demo (mismas reglas y mensajes)
const light = e => ({ project_id: e.project_id, member_id: e.member_id, date: e.date, minutes: e.minutes, billable: e.billable });
export const demoApi = {
  async list() {
    await delay(260); requirePerm(VIEW, 'No tenés permiso para ver proyectos.');
    const money = demoHas(FEES);
    return {
      projects: table('project').list().sort((a, b) => a.name.localeCompare(b.name)).map(p => (money ? p : stripMoney(p))),
      clients: table('client').list().map(c => ({ id: c.id, name: c.name, currency: c.currency, is_internal: c.is_internal, status: c.status, archived_at: c.archived_at })),
      members: table('member').list(m => m.kind !== 'ai').map(m => ({ id: m.id, name: m.name, active: m.active })),
      fees: money ? table('project_fee').list() : [],
      entries: table('time_entry').rows().map(light),
    };
  },
  async count() {
    const internal = new Set(table('client').rows().filter(c => c.is_internal).map(c => c.id));
    return table('project').rows().filter(p => p.status === 'active' && !p.archived_at && !internal.has(p.client_id)).length;
  },
  checkRefs(row) {
    const c = table('client').get(row.client_id);
    if (!c) fail('El cliente no existe o no tenés acceso.', 'P0002');
    if (c.archived_at) fail('El cliente está archivado: restauralo antes de sumarle proyectos.');
    for (const id of A.projectOwnerIds(row)) if (!table('member').get(id)) fail('La persona responsable no existe.', 'P0002');
  },
  async create(row) {
    await delay(); requirePerm(MANAGE, 'No tenés permiso para crear proyectos.');
    const r = normalizeProject({ status: 'active', archived_at: null, co_owner_id: null, ...row, ...A.normalizeOwners(row.owner_id, row.co_owner_id) }), err = validateProject(r, { internal: !!table('client').get(r.client_id)?.is_internal }); if (err) fail(err);
    this.checkRefs(r);
    const p = table('project').insert(r);
    if (p.kind === 'retainer') table('project_fee').insert({ project_id: p.id, effective_on: A.periodOf(p.start_on), fee_cents: p.fee_cents, reason: 'alta' });   // en la base lo hace un trigger
    return p;
  },
  async update(id, patch, msg = 'No tenés permiso para editar proyectos.') {
    await delay();
    if (!demoHas(MANAGE)) {   // proyectos:edit: solo lo no económico (en la base: RLS module_update + disparador y_project_edit_scope)
      requirePerm(EDIT, msg);
      if (!isEditPatch(patch)) deny('Solo podés cambiar el nombre, los responsables, las fechas y el estado del proyecto. El fee, la moneda, las horas y los ajustes los cambia quien administra proyectos.');
    }
    const cur = table('project').get(id); if (!cur) fail('El proyecto no existe o no tenés acceso.', 'P0002');
    if (patch.kind && patch.kind !== cur.kind) fail('No se puede cambiar el tipo de un proyecto que ya existe. Creá uno nuevo.');
    const r = normalizeProject({ ...cur, ...patch });
    Object.assign(r, A.normalizeOwners(r.owner_id, r.co_owner_id));   // en la base: disparador a_project_owners
    const err = validateProject(r, { skipContract: isStatusPatch(patch), internal: !!table('client').get(r.client_id)?.is_internal, feeOptional: editFeeOptional(cur, patch) }); if (err) fail(err);
    this.checkRefs(r);
    // en la base: b_project_money_edit (moneda, fee o precio piden proyectos:fees; el fee de un mensual corrige el tramo vigente)
    const money = r.currency !== cur.currency || (r.fee_cents ?? null) !== (cur.fee_cents ?? null) || (cur.kind === 'one_off' && (r.hourly_rate_cents ?? null) !== (cur.hourly_rate_cents ?? null));
    if (money && !demoHas(FEES)) fail(r.currency !== cur.currency ? 'No tenés permiso para cambiar la moneda del proyecto.' : 'No tenés permiso para ver ni corregir fees.', '42501');
    if (money && cur.archived_at && r.archived_at) fail('El proyecto está archivado: restauralo para corregir el fee o la moneda.');
    if (cur.kind === 'retainer' && (r.fee_cents ?? null) !== (cur.fee_cents ?? null)) {
      const t = feeTramo(cur, table('project_fee').list(f => f.project_id === id), demoToday());
      if (t) {
        table('project_fee').update(t.fee_id, { fee_cents: r.fee_cents });
        table('project_fee_correction').insert({ project_id: id, fee_id: t.fee_id, field: 'fee_cents', effective_on: t.from, old_cents: t.old_cents, new_cents: r.fee_cents, note: null, member_id: demoMeId(),
          old_currency: cur.currency, new_currency: r.currency });
      } else table('project_fee').insert({ project_id: id, effective_on: A.periodOf(r.start_on), fee_cents: r.fee_cents, reason: 'alta' });
    }
    if (cur.kind === 'one_off') for (const f of ['fee_cents', 'hourly_rate_cents']) if ((r[f] ?? null) !== (cur[f] ?? null))   // en la base: z_project_fee_correction_log
      table('project_fee_correction').insert({ project_id: id, fee_id: null, field: f, effective_on: null, old_cents: cur[f] ?? null, new_cents: r[f] ?? null, note: null, member_id: demoMeId(),
        old_currency: cur.currency, new_currency: r.currency });
    if (r.currency !== cur.currency && (r.fee_cents ?? null) === (cur.fee_cents ?? null) && (r.hourly_rate_cents ?? null) === (cur.hourly_rate_cents ?? null))
      table('project_fee_correction').insert({ project_id: id, fee_id: null, field: 'currency', effective_on: null, old_cents: null, new_cents: null, note: null, member_id: demoMeId(),
        old_currency: cur.currency, new_currency: r.currency });
    return table('project').update(id, r);
  },
  async setArchived(id, archived) { return this.update(id, { archived_at: archived ? new Date().toISOString() : null }, 'No tenés permiso para archivar proyectos.'); },
  async remove(id) {
    await delay(150); requirePerm(MANAGE, 'No tenés permiso para eliminar proyectos.');
    if (!table('project').get(id)) fail('El proyecto no existe o no tenés acceso.', 'P0002');
    if (['time_entry', 'expense', 'invoice_line'].some(t => { try { return table(t).list(x => x.project_id === id).length; } catch { return 0; } })) fail('Tiene datos asociados', '23503');
    table('project_deliverable').list(d => d.project_id === id).forEach(d => { table('deliverable_log').list(l => l.deliverable_id === d.id).forEach(l => table('deliverable_log').remove(l.id)); table('project_deliverable').remove(d.id); });
    ['project_fee', 'task', 'allocation'].forEach(t => { try { table(t).list(x => x.project_id === id).forEach(x => table(t).remove(x.id)); } catch {} });   // en la base: ON DELETE CASCADE
    try { table('content_item').list(x => x.project_id === id).forEach(x => table('content_item').update(x.id, { project_id: null })); } catch {}
    table('project').remove(id);
  },
  async applyAdjustment(id, effective_on, fee_cents, reason) {
    await delay(); requirePerm(MANAGE, 'No tenés permiso para ajustar fees.');
    const p = table('project').get(id); if (!p) fail('El proyecto no existe o no tenés acceso.', 'P0002');
    if (p.kind !== 'retainer') fail('Solo los proyectos mensuales tienen ajustes de fee.');
    if (!(Number.isInteger(fee_cents) && fee_cents > 0)) fail('Escribí el fee nuevo.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effective_on || '')) fail('Elegí desde qué mes vale el ajuste.');
    const eff = A.periodOf(effective_on);
    if (table('project_fee').list(f => f.project_id === id && A.periodOf(f.effective_on) === eff).length)
      fail(`Ya hay un fee desde ${monthName(eff)}: un ajuste empieza en un mes sin fee. Para arreglar un monto mal cargado, usá «Corregir fee».`);
    // todo o nada: se valida antes y después se escribe
    table('project_fee').insert({ project_id: id, effective_on: eff, fee_cents, reason: String(reason || '').trim() || 'ajuste' });
    table('project').update(id, { fee_cents: A.feeFor(p, A.periodOf(demoToday()), table('project_fee').list(f => f.project_id === id)), next_adjust_on: nextAdjustAfter(p, eff) });
  },
  async correctFee(id, fee_cents, fee_id = null, note = '', dry = false) {
    await delay(); requirePerm(MANAGE, 'No tenés permiso para corregir fees.'); requirePerm(FEES, 'No tenés permiso para ver ni corregir fees.');
    const p = table('project').get(id); if (!p) fail('El proyecto no existe o no tenés acceso.', 'P0002');
    if (p.archived_at) fail('El proyecto está archivado: restauralo para corregir el fee.');
    if (!(Number.isInteger(fee_cents) && fee_cents >= 0)) fail('El fee tiene que ser un importe de 0 o más.', '22023');
    const n = String(note || '').trim(); if (n.length > 200) fail('La nota puede tener hasta 200 caracteres.', '22023');
    const inv = new Map(table('invoice').list().map(i => [i.id, i])), live = l => l.project_id === id && inv.get(l.invoice_id) && inv.get(l.invoice_id).status !== 'void';
    const invoices = new Set(table('invoice_line').list(live).map(l => l.invoice_id)).size;
    let r;
    if (p.kind === 'retainer') {
      const t = feeTramo(p, table('project_fee').list(f => f.project_id === id), demoToday(), fee_id);
      if (!t) fail('Ese tramo del fee no es de este proyecto.', 'P0002');
      const next = t.to ? A.addMonths(t.to, 1) : null;
      const billed = new Set(table('invoice_line').list(l => live(l) && l.kind === 'fee' && l.period >= t.from && (!next || l.period < next)).map(l => l.period)).size;
      r = { project_id: id, kind: 'retainer', field: 'fee_cents', ...t, new_cents: fee_cents, billed, invoices, currency: p.currency, dry_run: dry };
    } else {
      const field = p.pricing === 'fixed' ? 'fee_cents' : 'hourly_rate_cents';
      r = { project_id: id, kind: p.kind, field, fee_id: null, from: p.start_on, to: null, old_cents: p[field] ?? null, new_cents: fee_cents,
        billed: invoices, invoices, currency: p.currency, dry_run: dry };
    }
    if (dry) return r;
    if (fee_cents === r.old_cents) fail(r.field === 'hourly_rate_cents' ? 'La tarifa nueva es igual a la actual.' : 'El fee nuevo es igual al actual.');
    if (p.kind === 'retainer') {
      table('project_fee').update(r.fee_id, { fee_cents });
      table('project').update(id, { fee_cents: A.feeFor(p, [A.periodOf(demoToday()), A.periodOf(p.start_on)].sort().pop(), table('project_fee').list(f => f.project_id === id)) });
    } else table('project').update(id, { [r.field]: fee_cents });
    table('project_fee_correction').insert({ project_id: id, fee_id: r.fee_id, field: r.field, effective_on: p.kind === 'retainer' ? r.from : null, old_cents: r.old_cents,
      new_cents: fee_cents, note: n || null, member_id: demoMeId(), old_currency: p.currency, new_currency: p.currency });
    return r;
  },
  async corrections(id) {
    await delay(80); if (!demoHas(FEES)) return [];
    return table('project_fee_correction').list(x => x.project_id === id).sort((a, b) => b.created_at.localeCompare(a.created_at));
  },
  async fees(id) { await delay(120); if (!demoHas(FEES)) return []; return table('project_fee').list(f => f.project_id === id).sort((a, b) => b.effective_on.localeCompare(a.effective_on)); },
  async periods(p, periods, fees) {
    await delay(160);
    const voided = new Set(table('invoice').rows().filter(i => i.status === 'void').map(i => i.id)), billed = {};
    for (const l of table('invoice_line').rows()) if (l.project_id === p.id && l.kind === 'fee' && l.period && !voided.has(l.invoice_id)) billed[l.period] = l.invoice_id;
    const full = table('project').get(p.id) || p, rows = computePeriods(full, periods, table('time_entry').rows().filter(e => e.project_id === p.id).map(light), table('project_fee').list(f => f.project_id === p.id), billed);
    return demoHas(FEES) ? rows : rows.map(r => ({ ...r, fee_cents: null }));   // como retainer_periods sin proyectos:fees
  },
  async deliverables() { await delay(60); return { deliverables: clone(table('project_deliverable').list()), logs: clone(table('deliverable_log').list()) }; },
  async saveDeliverable({ id, ...row }) {
    await delay(); requirePerm(MANAGE, 'No tenés permiso para cambiar los entregables.');
    const r = { ...row, name: String(row.name ?? '').trim() }, err = validateDeliverable(r); if (err) fail(err);
    if (!table('project').get(r.project_id)) fail('El proyecto no existe o no tenés acceso.', 'P0002');
    if (id && !table('project_deliverable').get(id)) fail('El entregable no existe o no tenés acceso.', 'P0002');
    return id ? table('project_deliverable').update(id, r) : table('project_deliverable').insert(r);
  },
  async removeDeliverable(id) {
    await delay(150); requirePerm(MANAGE, 'No tenés permiso para cambiar los entregables.');
    if (!table('project_deliverable').get(id)) fail('El entregable no existe o no tenés acceso.', 'P0002');
    table('deliverable_log').list(l => l.deliverable_id === id).forEach(l => table('deliverable_log').remove(l.id));   // en la base: ON DELETE CASCADE
    table('project_deliverable').remove(id);
  },
  async setDone(id, period, done) {
    await delay(100);
    const d = table('project_deliverable').get(id); if (!d) fail('El entregable no existe o no tenés acceso.', 'P0002');
    if (!(demoHas(MANAGE) || demoHas(EDIT) || A.isProjectOwner(table('project').get(d.project_id), demoMeId()))) deny('No tenés permiso para marcar entregables de este proyecto.');
    if (!period) fail('Elegí el mes.');
    if (!(Number.isInteger(done) && done >= 0 && done <= 99999)) fail('La cantidad entregada tiene que ser un número entre 0 y 99.999.');
    const per = A.periodOf(period), row = table('deliverable_log').list(l => l.deliverable_id === id && l.period === per)[0];
    if (!done) { if (row) table('deliverable_log').remove(row.id); return 0; }
    if (row) table('deliverable_log').update(row.id, { done, updated_at: new Date().toISOString() });
    else table('deliverable_log').insert({ deliverable_id: id, period: per, done, updated_at: new Date().toISOString() });
    return done;
  },
  async monthEntries(id, period) { await delay(120); const end = A.periodEnd(period); return table('time_entry').list(e => e.project_id === id && e.date >= period && e.date <= end).map(light); },
  async openTasks(id) { await delay(120); return table('task').list(t => t.project_id === id && t.status !== 'done').sort((a, b) => (a.end_date || '').localeCompare(b.end_date || '')); },
  async finance(p, from) {
    await delay(160);
    if (!demoHas('finanzas:view')) fail('No tenés permiso para ver la rentabilidad.', '42501');
    return { entries: table('time_entry').list(e => e.project_id === p.id), expenses: table('expense').list(x => x.project_id === p.id && x.date >= from), rates: table('fx_rate').list() };
  },
};
const api = () => (demo ? demoApi : realApi);

// ================================================================ componente
const EMPTY_DET = () => ({ loading: false, error: '', periods: [], fees: [], corrections: [], scope: null, month: [], tasks: [], profit: [], profitTotal: null, missingFx: false, financeError: '' });

function projectsPage() {
  return {
    ...helpers, isMonthly: x => x?.kind === 'retainer', LABELS, CURRENCIES, cfg, pctChange, A_toCents: A.toCents, A_parse: A.parseDuration,
    loaded: false, loading: false, loadError: '',
    projects: [], clients: [], members: [], fees: [], entries: [], deliverables: [], dlogs: [],
    dlForm: { id: null, name: '', quantity: '', error: '', busy: false }, dlBusy: '',
    q: '', seg: 'retainer', fClient: '', fOwner: '', sort: 'risk', showInternal: false, showArchived: false,
    // panel
    mode: 'view', tab: 'datos', draft: draftFrom({}), original: '', formError: '', errField: '', busy: false, showInternalClients: false,
    det: EMPTY_DET(), gen: 0,
    adj: { effective: '', pct: '', fee: '', reason: '', error: '', busy: false },
    fix: { fee_id: null, fee: '', note: '', preview: null, error: '', busy: false },
    title: { on: false, value: '', error: '', busy: false },
    st: { to: '', end_on: '', month: '', error: '', busy: false },
    confirmBox: { title: '', desc: '', label: '', run: null },

    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'projects' && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.projects = []; this.$refs.drawer?.open && this.$refs.drawer.close();
        this.refreshCount(); maybeLoad();
      });
      window.addEventListener('gf:data-changed', e => {
        const t = e.detail?.table;
        if (e.detail?.source === 'projects' || !['project', 'project_fee', 'project_deliverable', 'deliverable_log', 'time_entry', 'task', 'client', 'member', 'invoice', 'invoice_line', 'expense', 'fx_rate'].includes(t)) return;
        if (this.loaded) this.load(true); else this.refreshCount();
        if (this.$refs.drawer?.open && this.current) this.loadDetail();
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'projects' && this.loaded) this.load(true); });   // refresco automático del shell
      this.refreshCount(); maybeLoad();
    },
    /** Crear y editar pide ver los fees (proyectos:manage los incluye, salvo que se le nieguen): sin ellos el panel es de solo lectura. */
    get canManage() { return app().has(MANAGE) && app().has(FEES); },
    /** Edita lo no económico (nombre, responsables, fechas, estado) y marca entregables: proyectos:edit (proyectos:manage lo incluye). */
    get canEdit() { return app().has(EDIT) || app().has(MANAGE); },
    /** Edita sin montos: el formulario muestra solo EDIT_FIELDS y lo demás (fee, moneda, horas, ajustes) queda en solo lectura. */
    get limited() { return this.canEdit && !this.canManage; },
    /** Ve fees, precios, tarifas por hora y ajustes (proyectos:fees). Sin él, ningún monto del proyecto. */
    get canFees() { return app().has(FEES); },
    get canFinance() { return app().has('finanzas:view'); },
    get isMac() { return app().isMac; },
    get today() { return app().today; },
    get cur() { return A.periodOf(this.today); },
    get alertCfg() { return app().settings?.alert_config || {}; },
    /** ¿La agencia carga horas? Sin el módulo Horas el proyecto se mide por fee y entregables (docs/MODULES.md → «Sin horas»). */
    get hoursOn() { return app().hoursOn; },

    async refreshCount() {
      if (app().view !== 'app' || !app().has(VIEW)) { Alpine.store('counts').projects = null; return; }
      try { Alpine.store('counts').projects = (await api().count()) || null; } catch (_) { /* el número del menú es opcional */ }
    },
    async load(quiet = false) {
      this.loaded = true; if (!quiet) this.loading = true; this.loadError = '';
      try {
        const [d, dv] = await Promise.all([api().list(this.today), api().deliverables()]);
        Object.assign(this, { projects: d.projects, clients: d.clients, members: d.members, fees: d.fees, entries: d.entries, deliverables: dv.deliverables, dlogs: dv.logs });
        if (!quiet && !this.projects.some(p => p.kind === 'retainer' && this.isLive(p) && !this.isInternal(p))) this.seg = 'all';
        Alpine.store('counts').projects = this.projects.filter(p => p.status === 'active' && !this.gone(p) && !this.isInternal(p)).length || null;
      } catch (e) { this.loadError = this.msg(e); app().toast('error', 'No se pudieron cargar los proyectos', this.msg(e)); }
      this.loading = false;
    },

    // ---- datos derivados de la lista
    client(id) { return this.clients.find(c => c.id === id) || null; },
    clientName(id) { return this.client(id)?.name || 'Cliente'; },
    memberName(id) { return this.members.find(m => m.id === id)?.name || ''; },
    isInternal(p) { return !!this.client(p.client_id)?.is_internal; },
    isLive(p) { return ['active', 'paused'].includes(p.status) && !p.archived_at; },
    get entriesBy() { return byProject(this.entries); },
    get summaries() {
      const ctx = { today: this.today, fees: this.fees, warnPct: this.alertCfg.burn_warn_pct ?? 80, critPct: this.alertCfg.burn_crit_pct ?? 100,
        adjustNotice: this.alertCfg.adjust_notice_days ?? 15, contractNotice: this.alertCfg.contract_notice_days ?? 30, hours: this.hoursOn }, by = this.entriesBy, out = {};
      // entregables y lo entregado, agrupados por proyecto (así cada tarjeta no recorre todo)
      const dBy = {}, lBy = {}, projOf = {};
      for (const d of this.deliverables) { (dBy[d.project_id] ||= []).push(d); projOf[d.id] = d.project_id; }
      for (const l of this.dlogs) if (projOf[l.deliverable_id]) (lBy[projOf[l.deliverable_id]] ||= []).push(l);
      for (const p of this.projects) out[p.id] = summarize(p, { ...ctx, entries: by[p.id] || [],
        dl: dBy[p.id] ? A.deliverableProgress(p, this.cur, dBy[p.id], lBy[p.id] || [], { today: this.today }) : null });
      return out;
    },
    get cards() {
      const s = this.summaries;
      return this.projects.map(p => ({ ...p, s: s[p.id], clientName: this.clientName(p.client_id), ownerNames: A.projectOwnerIds(p).map(id => this.memberName(id)).filter(Boolean), internal: this.isInternal(p) }));
    },
    /** Fuera de la lista: archivado, o de un cliente archivado (se ven con «Archivados»; vuelven al restaurar el cliente). */
    gone(p) { return !!p.archived_at || !!this.clients.find(c => c.id === p.client_id)?.archived_at; },
    segOf(c) { return this.gone(c) ? 'archived' : ['done', 'cancelled'].includes(c.status) ? 'ended' : c.kind; },
    matchSeg(c, seg) { return seg === 'all' ? !this.gone(c) : this.segOf(c) === seg; },
    segCount(seg) { return this.cards.filter(c => !c.internal && this.matchSeg(c, seg)).length; },
    get archivedCount() { return this.cards.filter(c => this.gone(c)).length; },
    get filtered() {
      const q = this.q.trim().toLowerCase();
      return this.cards.filter(c => (this.showArchived ? this.gone(c) : this.matchSeg(c, this.seg))
        && (!this.fClient || c.client_id === this.fClient) && (!this.fOwner || A.isProjectOwner(c, this.fOwner))
        && (!q || c.name.toLowerCase().includes(q) || c.clientName.toLowerCase().includes(q)));
    },
    sorted(list) {
      const by = { risk: (a, b) => b.s.risk - a.s.risk, client: (a, b) => a.clientName.localeCompare(b.clientName) || a.name.localeCompare(b.name),
        name: (a, b) => a.name.localeCompare(b.name), end: (a, b) => (a.end_on || '9999').localeCompare(b.end_on || '9999') }[this.sort];
      return [...list].sort((a, b) => by(a, b) || a.name.localeCompare(b.name));
    },
    get shown() { return this.sorted(this.filtered.filter(c => !c.internal)); },
    get internalShown() { return this.sorted(this.filtered.filter(c => c.internal)); },
    get internalCount() { return this.cards.filter(c => c.internal && !this.gone(c)).length; },
    get filterClients() { return this.clients.filter(c => !c.is_internal && this.projects.some(p => p.client_id === c.id)); },
    get filterOwners() { return this.members.filter(m => this.projects.some(p => A.isProjectOwner(p, m.id))); },
    get hasFilters() { return !!(this.q || this.fClient || this.fOwner); },
    clearFilters() { this.q = ''; this.fClient = ''; this.fOwner = ''; },
    get emptyText() {
      if (this.hasFilters) return 'Nada coincide con los filtros';
      if (this.showArchived) return 'No hay proyectos archivados';
      return { retainer: 'No hay proyectos mensuales vigentes', one_off: 'No hay proyectos puntuales en curso', ended: 'Todavía no terminó ningún proyecto', all: 'Todavía no hay proyectos' }[this.seg];
    },

    // ---- textos de las tarjetas
    paceText(pace) { return PACE_TEXT[pace] || ''; },
    // ---- entregables
    /** ¿La tarjeta muestra entregables? (los tiene y, si es mensual, corre este mes). */
    showDl(c) { return !!c?.s.dl?.planned && (c.kind !== 'retainer' || c.s.runs); },
    dlTone(c) { return c.s.live ? deliveryTone(c.s.dl?.pace) : 'ok'; },
    dlPaceText(pace) { return DELIVERY_TEXT[pace] || ''; },
    dlCtx(c) { const d = c?.s.dl; if (!d) return ''; return d.done >= d.planned ? (d.done > d.planned ? 'entregaste ' + (d.done - d.planned) + ' de más' : 'todo entregado') : (d.planned - d.done === 1 ? 'falta 1' : 'faltan ' + (d.planned - d.done)); },
    dlElapsed(c) { const d = c?.s.dl; return c?.s.live && d?.elapsed_pct != null ? this.pctText(d.elapsed_pct, 0) + (this.isMonthly(c) ? ' del mes' : ' del plazo') : ''; },
    /** Entregables y horas marcan el mismo avance del período: se dice una sola vez, debajo de la barra de horas. */
    elapsedRepeats(c) { return !!(c.s.available || c.s.used) && (c.kind !== 'retainer' || !!c.s.runs) && this.elapsedText(c) === this.dlElapsed(c); },
    get dlItems() { return this.current?.s.dl?.items || []; },
    get canMark() { const c = this.current; return !!c && !c.archived_at && (this.canEdit || A.isProjectOwner(c, app().me?.id)); },
    /** Lo entregado este mes de un entregable (en los puntuales el total suma todos los meses; se corrige el mes en curso). */
    monthDone(id) { return this.dlogs.find(l => l.deliverable_id === id && l.period === this.cur)?.done || 0; },
    async reloadDeliverables() { const dv = await api().deliverables(); this.deliverables = dv.deliverables; this.dlogs = dv.logs; },
    async stepDone(item, delta) {
      const next = Math.max(0, this.monthDone(item.id) + delta);
      if (this.dlBusy || next === this.monthDone(item.id)) return;
      this.dlBusy = item.id;
      try { await api().setDone(item.id, this.cur, next); await this.reloadDeliverables(); emitChange('deliverable_log', 'projects', { id: item.id }); }
      catch (e) { app().toast('error', 'No se pudo guardar lo entregado', this.missingFeature(e, '20261125000100_deliverables.sql') || this.msg(e)); }
      this.dlBusy = '';
    },
    resetDlForm() { this.dlForm = { id: null, name: '', quantity: '', error: '', busy: false }; },
    editDeliverable(item) { this.dlForm = { id: item.id, name: item.name, quantity: String(item.quantity), error: '', busy: false }; this.$nextTick(() => this.$refs.dlName?.focus()); },
    async saveDeliverable() {
      const c = this.current, f = this.dlForm; if (!c || f.busy) return;
      const q = String(f.quantity).trim(), row = { project_id: c.id, name: String(f.name).trim(), quantity: /^\d+$/.test(q) ? Number(q) : NaN };
      const err = validateDeliverable(row); if (err) { f.error = err; return; }
      f.busy = true; f.error = '';
      try {
        await api().saveDeliverable(f.id ? { id: f.id, ...row } : { ...row, position: this.dlItems.length });
        await this.reloadDeliverables(); emitChange('project_deliverable', 'projects', { id: c.id }); this.resetDlForm();
      } catch (e) { f.error = this.missingFeature(e, '20261125000100_deliverables.sql') || this.msg(e); f.busy = false; }
    },
    askRemoveDeliverable(item) {
      this.confirmBox = { title: '¿Quitar «' + item.name + '»?', desc: 'Se borra el entregable y lo que marcaste como entregado, de todos los meses.', label: 'Quitar entregable',
        run: async () => {
          try { await api().removeDeliverable(item.id); await this.reloadDeliverables(); emitChange('project_deliverable', 'projects', { id: this.current?.id }); if (this.dlForm.id === item.id) this.resetDlForm(); }
          catch (e) { app().toast('error', 'No se pudo quitar el entregable', this.msg(e)); }
        } };
      this.$refs.confirm.showModal();
    },
    /** Entregables de un mes de la pestaña Meses: «9 de 13 entregables» (null si el proyecto no tiene). */
    monthDl(m) {
      const c = this.current; if (!c?.s.dl?.planned) return null;
      const d = A.deliverableProgress(c, m.period, this.deliverables, this.dlogs, { today: this.today });
      return { ...d, text: d.done + ' de ' + d.planned + (d.planned === 1 ? ' entregable' : ' entregables'), tone: m.closed ? (d.pct >= 100 ? 'ok' : 'warn') : deliveryTone(d.pace) };
    },
    priceText(p) {
      if (p.kind === 'retainer') return '';
      if (p.pricing === 'fixed') return this.fmtCentsShort(p.fee_cents, p.currency);
      const rate = this.fmtCentsShort(p.hourly_rate_cents, p.currency) + '/h';
      return p.pricing === 'capped' && p.hours_budget_minutes ? rate + ' · tope ' + this.hoursText(p.hours_budget_minutes, 1) : rate;
    },
    hoursLine(c) {
      const s = c.s; if (!s.available && !s.used) return c.kind === 'retainer' ? 'Sin horas incluidas' : 'Sin presupuesto de horas';
      // resumen de la tarjeta: horas en decimal (docs/STYLE-GUIDE.md §2); h:mm queda en las tablas del panel
      if (!s.available) return this.hoursText(s.used) + ' cargadas';
      const left = s.available - s.used;
      return this.hoursText(s.used) + ' de ' + this.hoursText(s.available) + ' · ' + (left >= 0 ? 'quedan ' + this.hoursText(left) : this.hoursText(-left) + ' de más');
    },
    /** Línea de consumo partida: la cifra («41 h de 36 h») pesa más que el contexto («· 5 h de más · mes al 27 %»). */
    hoursKey(c) {
      const s = c.s; if (!s.available && !s.used) return this.hoursLine(c);
      return s.available ? this.hoursText(s.used) + ' de ' + this.hoursText(s.available) : this.hoursText(s.used) + ' cargadas';
    },
    /** La cifra de consumo en partes, para achicar la unidad (V9): { n: «42,3», u: «h», of: «36 h» o «» }. */
    hoursKeyParts(c) {
      const s = c.s, num = t => String(t).replace(/[\s\u00a0]*h$/, '');
      if (!s.available && !s.used) return { n: this.hoursLine(c), u: '', of: '' };
      if (!s.available) return { n: num(this.hoursText(s.used)), u: 'h', of: '', tail: ' cargadas' };
      return { n: num(this.hoursText(s.used)), u: 'h', of: num(this.hoursText(s.available)), ofu: 'h' };
    },
    hoursCtx(c) {
      const s = c.s; if (!s.available) return '';
      const left = s.available - s.used;
      return (left >= 0 ? 'quedan ' + this.hoursText(left) : this.hoursText(-left) + ' de más');
    },
    /** Explica la marca vertical de la barra (sin ella no se entiende el ritmo): «27 % del mes» / «40 % del plazo». */
    elapsedText(c) {
      const s = c.s; if (!s.live || s.elapsed_pct == null || !s.available) return '';
      return this.elapsedLabel(c);
    },
    elapsedLabel(c) { return this.pctText(c.s.elapsed_pct, 0) + (this.isMonthly(c) ? ' del mes' : ' del plazo'); },
    /** Marca del cliente: siempre dos caracteres («FitBox Gym» → FG, «TechNova» → TE) para que todas pesen igual. */
    markText(name = '') {
      const w = String(name || '?').split(/\s+/).filter(Boolean);
      return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || '?').slice(0, 2)).toUpperCase();
    },
    /** El ritmo solo mide horas. Mismo rótulo en todas las tarjetas; si hay un aviso vencido, el punto verde pasa a neutro para no contradecirlo. */
    cardPaceText(c) { return this.paceText(c.s.pace); },
    paceQuiet(c) { return c.s.pace === 'ok' && this.hints(c).some(h => h.tone === 'danger'); },
    /** Barra superada: lo incluido en rojo apagado y el exceso en rojo pleno (igual que Inicio). */
    burnStyle(c) {
      const b = c.s.burn_pct;
      return 'width:' + c.s.bar_pct + '%' + (Number.isFinite(b) && b > 100 ? ';--inc:' + (10000 / b).toFixed(1) + '%' : '');
    },
    monthTone(m) { return m.closed ? (m.result === 'over' ? 'over' : 'ok') : (m.pace || 'ok'); },
    /** Meses cerrados: lo que usaron (sin ritmo). Mes en curso: cuánto queda. */
    monthLine(m) {
      if (!m.available) return m.closed ? 'Cerrado: sin horas incluidas' : 'Sin horas incluidas';
      if (m.closed) return 'Cerrado: usó ' + this.fmtHours(m.used) + ' de ' + this.fmtHours(m.available) + ' h';
      return 'Consumo ' + this.pctText(Number.isFinite(m.burn_pct) ? m.burn_pct : 0, 0) + (m.remaining < 0 ? ' · pasado por ' + this.fmtHours(-m.remaining) + ' h' : ' · quedan ' + this.fmtHours(m.remaining) + ' h');
    },
    get suggestedNext() { const c = this.current; return c ? nextAdjustAfter(c, A.periodOf(c.next_adjust_on)) : ''; },
    /** «Responsable» o «Responsables» (el principal primero), para la vista de solo lectura. */
    ownersRow(c) { const n = c.ownerNames || []; return [n.length > 1 ? 'Responsables' : 'Responsable', n.length ? this.ownersText(n) : 'Sin asignar']; },
    /** «Ana López» o «Ana López y Juan Pérez». */
    ownersText(names) { return (names || []).join(' y '); },
    /** Nombres de pila de los responsables, para la tarjeta: «Ana · Juan». */
    ownersShort(c) { return (c.ownerNames || []).map(n => n.split(' ')[0]).join(' · '); },
    /** Datos del proyecto como lista (vista de solo lectura). */
    get docRows() {
      const c = this.current; if (!c) return [];
      if (this.isInt) return [['Cliente', c.clientName], ['Estado', this.lbl('projectStatus', c.status)], this.ownersRow(c), ['Inicio', this.fmtLong(c.start_on)], ['Fin', c.end_on ? this.fmtLong(c.end_on) : 'Sin fecha']];
      const r = [['Cliente', c.clientName], ['Tipo', this.lbl('projectKind', c.kind)], ['Estado', this.lbl('projectStatus', c.status)], this.ownersRow(c), ['Moneda', c.currency]];
      const fees = this.canFees;
      if (c.kind === 'retainer') {
        if (fees) r.push(['Fee mensual', this.fmtCents(c.fee_cents, c.currency)]);
        r.push(['Horas incluidas por mes', c.hours_budget_minutes ? this.fmtHours(c.hours_budget_minutes) + ' h' : 'Sin horas incluidas'], ['Horas que no se usan', this.lbl('rollover', c.rollover)]);
        if (fees) r.push(['Ajuste del fee', this.lbl('adjustIndex', c.adjust_index)]);
        if (fees && c.adjust_index !== 'none') r.push(['Ajuste', 'Cada ' + this.plural(c.adjust_every_months, 'mes', 'meses') + ' · próximo ' + this.fmtLong(c.next_adjust_on)]);
      } else {
        if (fees) r.push(['Cómo se cobra', this.lbl('pricing', c.pricing)]);
        if (fees) r.push([c.pricing === 'fixed' ? 'Precio total' : 'Tarifa por hora', this.priceText(c)]);
        if (c.hours_budget_minutes) r.push([c.pricing === 'capped' ? 'Tope de horas' : 'Presupuesto de horas', this.fmtHours(c.hours_budget_minutes) + ' h']);
      }
      r.push(['Inicio', this.fmtLong(c.start_on)], [c.kind === 'retainer' ? 'Fin del contrato' : 'Entrega', c.end_on ? this.fmtLong(c.end_on) : 'Sin fecha']);
      return r;
    },
    daysText(n) { return n === 0 ? 'hoy' : n === 1 ? 'mañana' : n === -1 ? 'ayer' : n > 0 ? 'en ' + n + ' días' : 'hace ' + -n + ' días'; },
    hints(c) {
      const s = c.s, out = [];
      if (c.status === 'paused') out.push({ text: 'En pausa', tone: '', icon: 'pause' });
      if (!s.live) { if (c.end_on) out.push({ text: (c.status === 'cancelled' ? 'Cancelado el ' : 'Terminó el ') + this.fmtShort(c.end_on), tone: '', icon: 'check' }); return out; }
      if (c.kind === 'retainer') {
        const adj = 'Ajuste ' + ({ ipc: 'IPC', usd: 'por dólar', fixed_pct: 'de fee' }[c.adjust_index] || 'de fee');
        if (s.adjustDays != null && this.canFees) out.push({ text: s.adjustDays < 0 ? adj + ' vencido ' + this.daysText(s.adjustDays) : adj + (s.adjustDays > 30 ? ' el ' + this.fmtShort(c.next_adjust_on) : ' ' + this.daysText(s.adjustDays)),
          tone: s.adjustDays < 0 ? 'danger' : s.adjustDue ? 'warn' : '', icon: c.adjust_index === 'usd' ? 'dollar' : 'percent' });
        if (c.end_on) out.push({ text: s.endDays < 0 ? 'Contrato vencido ' + this.daysText(s.endDays) : (s.ending ? 'Contrato por vencer: hasta el ' : 'Contrato hasta el ') + this.fmtShort(c.end_on), tone: s.endDays < 0 ? 'danger' : s.ending ? 'warn' : '', icon: 'calendar' });
        if (!s.runs && c.start_on > this.today) out.push({ text: 'Empieza el ' + this.fmtShort(c.start_on), tone: '', icon: 'calendar' });
        if (this.hoursOn && s.runs && s.rollover_in) out.push({ text: 'Incluye ' + this.hoursText(s.rollover_in) + ' del mes anterior', tone: '', icon: 'clock' });
      } else if (c.end_on) {
        out.push({ text: s.overdue ? 'Entrega vencida ' + this.daysText(s.endDays) : 'Entrega ' + (s.endDays <= 7 ? this.daysText(s.endDays) : 'el ' + this.fmtShort(c.end_on)),
          tone: s.overdue ? 'danger' : s.ending ? 'warn' : '', icon: 'calendar' });
      } else out.push({ text: 'Sin fecha de entrega', tone: '', icon: 'calendar' });
      // lo vencido primero: de un vistazo se ve cuál es el aviso urgente
      const rank = { danger: 0, warn: 1 };
      return out.map((h, i) => [h, i]).sort((a, b) => (rank[a[0].tone] ?? 2) - (rank[b[0].tone] ?? 2) || a[1] - b[1]).map(x => x[0]);
    },
    statusVariant(st) { return st === 'active' ? 'secondary' : 'outline'; },

    // ---- panel: abrir
    get current() { return this.draft.id ? this.cards.find(c => c.id === this.draft.id) || null : null; },
    get dirty() { return JSON.stringify(this.draft) !== this.original; },
    /** Proyecto del cliente interno (horas no facturables de la agencia): sin precio, fee, rollover, ajustes ni rentabilidad. */
    get isInt() { return !!this.client(this.draft.client_id)?.is_internal; },
    get readOnly() { return !this.canEdit || !!this.current?.archived_at; },
    /** Candado del título: «Solo lectura» (no edita nada) o «Montos en solo lectura» (edita sin montos). '' si edita todo. */
    get lockText() { return this.mode === 'create' ? '' : !this.canEdit ? 'Solo lectura' : this.limited ? (this.canFees ? 'Montos: solo lectura' : 'Edición sin montos') : ''; },
    get lockHint() {
      return this.limited ? 'Podés cambiar el nombre, los responsables, las fechas y el estado, y marcar lo entregado. ' + (this.canFees ? 'El fee, la moneda, las horas y los ajustes' : 'La moneda, las horas y lo económico') + ' los cambia quien administra proyectos.' : '';
    },
    /** Datos que quien edita sin montos ve pero no cambia (los de docRows que no son EDIT_FIELDS ni el cliente, que ya está arriba). */
    get lockedRows() { const skip = ['Cliente', 'Estado', 'Responsable', 'Responsables', 'Inicio', 'Fin', 'Fin del contrato', 'Entrega']; return this.docRows.filter(([l]) => !skip.includes(l)); },
    get tabs() {
      const c = this.current; if (!c) return [];
      const horas = this.hoursOn ? [['horas', 'Horas']] : [];
      if (this.isInt) return [['datos', 'Datos'], ...horas, ['tareas', 'Tareas']];
      return [['datos', 'Datos'], ['entregables', 'Entregables'], ...(c.kind === 'retainer' ? [['meses', 'Meses'], ...(this.canFees ? [['ajustes', 'Ajustes de fee']] : [])] : []), ...horas, ['tareas', 'Tareas'],
        ...(this.canFinance ? [['rentabilidad', 'Rentabilidad']] : [])];
    },
    setTab(k, focus = false) { this.tab = k; this.$nextTick(() => { const b = document.getElementById('pj-tab-' + k); b?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); if (focus) b?.focus(); }); },
    tabKey(e) {
      const to = tabFromKey(e.key, this.tabs.map(t => t[0]), this.tab);
      if (to) { e.preventDefault(); this.setTab(to, true); }
    },
    async openProject(id) {
      if (app().page !== 'projects' && !(await app().go('projects'))) return;
      if (!this.loaded || !this.projects.some(p => p.id === id)) await this.load(true);
      const p = this.projects.find(x => x.id === id);
      if (!p) return app().toast('error', 'No se encontró el proyecto', 'Puede que lo hayan archivado o que no tengas acceso.');
      this.mode = 'view'; this.tab = 'datos'; this.setDraft(draftFrom(p)); this.showInternalClients = this.isInternal(p);
      await this.showDrawer();
      this.loadDetail();
    },
    async openCreate({ client_id } = {}) {
      if (!this.canManage) return app().toast('error', 'No tenés permiso para crear proyectos.', 'Pedíselo a quien administra la agencia.');
      if (app().page !== 'projects' && !(await app().go('projects'))) return;
      if (!this.loaded) await this.load(true);
      const cl = client_id ? this.client(client_id) : null;
      this.mode = 'create'; this.tab = 'datos'; this.det = EMPTY_DET(); this.showInternalClients = !!cl?.is_internal;
      const meIsMember = this.members.some(m => m.id === app().me?.id);
      this.setDraft({ ...draftFrom({}), client_id: cl?.id || '', currency: cl?.currency || cfg.CURRENCY || 'ARS', owner_id: meIsMember ? app().me.id : '' });
      await this.showDrawer();
    },
    /** Los diálogos se cierran con una animación (close() espera la transición): si se está cerrando, se espera y se vuelve a abrir. */
    async showDrawer() {
      const d = this.$refs.drawer;
      if (d.dataset.closing) await new Promise(r => { d.addEventListener('close', r, { once: true }); setTimeout(r, 1000); });
      if (!d.open) d.showModal();
      guardDialog(d, () => this.dirty && (this.mode !== 'create' || !!this.draft.kind));
    },
    setDraft(d) { this.draft = d; this.original = JSON.stringify(d); this.formError = ''; this.errField = ''; },
    pickKind(kind) {
      const d = this.draft; d.kind = kind;
      d.start_on = kind === 'retainer' ? this.cur : this.today;
      if (kind === 'one_off') { d.rollover = 'none'; d.adjust_index = 'none'; }
      this.original = JSON.stringify(d);   // elegir el tipo no cuenta como cambio sin guardar
      this.$nextTick(() => (d.client_id ? this.$refs.nameInput : this.$refs.clientSelect)?.focus());
    },
    pickClient() { const c = this.client(this.draft.client_id); if (c && this.mode === 'create') this.draft.currency = c.currency; },
    get clientOptions() {
      return this.clients.filter(c => !c.archived_at && (this.showInternalClients ? true : !c.is_internal || c.id === this.draft.client_id))
        .sort((a, b) => (a.is_internal - b.is_internal) || a.name.localeCompare(b.name));
    },
    get ownerOptions() { return this.members.filter(m => m.active !== false || m.id === this.draft.owner_id); },
    /** El segundo responsable: cualquiera menos el principal (y solo si hay principal). */
    get coOwnerOptions() { return this.members.filter(m => m.id !== this.draft.owner_id && (m.active !== false || m.id === this.draft.co_owner_id)); },
    /** Si se saca al principal, el segundo pasa a principal; si se elige como principal al segundo, el segundo queda vacío (como la base). */
    pickOwner() { Object.assign(this.draft, A.normalizeOwners(this.draft.owner_id || this.draft.co_owner_id, this.draft.owner_id ? this.draft.co_owner_id : '')); this.draft.owner_id ||= ''; this.draft.co_owner_id ||= ''; },
    rolloverHelp(r) {
      const h = this.draft.hours ? A.parseDuration(this.draft.hours) : null, hh = h ? this.hoursText(h) : '20 h';
      return { none: `Si en un mes usan menos de ${hh}, lo que sobra no se acumula.`,
        next_month: `Lo que no se usa de las ${hh} del mes se suma al mes siguiente (solo un mes: no se acumula más).`,
        capped: 'Lo que no se usa pasa al mes siguiente, pero como máximo el tope que indiques.' }[r];
    },
    adjustHelp(a) {
      return { none: 'El fee queda fijo hasta que lo renegocien.', ipc: 'Cada tantos meses se actualiza según la inflación (IPC). En el ajuste cargás el porcentaje del período.',
        usd: 'Cada tantos meses se actualiza según el dólar. En el ajuste cargás el porcentaje o el fee nuevo.', fixed_pct: 'Cada tantos meses sube un porcentaje acordado en el contrato.' }[a];
    },
    pricingHelp(p) {
      return { fixed: 'Precio cerrado. Las horas son solo un presupuesto interno para controlar el consumo.', hourly: 'Se cobra cada hora facturable cargada, a la tarifa indicada.',
        capped: 'Se cobra por hora hasta el tope de horas: lo que pase del tope no se factura.' }[p];
    },
    /** Al editar, moneda, fee, precio y tarifa se cambian en Datos con proyectos:manage y proyectos:fees (lo valida la base). */
    get canMoney() { return this.mode === 'create' || (this.canFix && this.canFees); },
    /** ¿Cambió el monto o la moneda en el borrador? (para las líneas de ayuda debajo de cada campo). */
    get feeChanged() { const o = this.original ? JSON.parse(this.original) : {}; return this.mode !== 'create' && (o.fee !== this.draft.fee || o.rate !== this.draft.rate); },
    get currencyChanged() { return this.mode !== 'create' && !!this.current && this.draft.currency !== this.current.currency; },
    get feeHint() { return this.feeChanged && this.det.scope ? feeEditNote(this.det.scope) : ''; },
    get currencyHint() { return this.currencyChanged ? currencyNote(this.det.scope, this.current.currency) : ''; },
    fieldErr(f) { return this.errField === f; },

    async save() {
      if (this.busy || (this.readOnly && this.mode !== 'create')) return;   // busy: un segundo clic o Ctrl+Enter mantenido no duplica el alta
      if (this.limited && this.mode !== 'create') return this.saveLimited();
      const c0 = this.current, money = this.mode !== 'create' && c0 ? moneyPatch(rowFromDraft(this.draft, { internal: this.isInt, feeOptional: true }).row || {}, c0) : {};
      const { row, error, field } = rowFromDraft(this.draft, { internal: this.isInt, feeOptional: this.mode !== 'create' && editFeeOptional(c0, money) });
      if (error) return this.showError(error, field);
      this.busy = true; this.formError = ''; this.errField = '';
      try {
        if (this.mode === 'create') {
          const p = await api().create(row);
          app().toast('success', 'Proyecto creado', '«' + p.name + '» de ' + this.clientName(p.client_id) + '.');
          emitChange('project', 'projects', { id: p.id }); await this.load(true);
          this.mode = 'view'; this.setDraft(draftFrom(p)); this.tab = 'datos'; this.loadDetail();
        } else {
          const patch = moneyPatch(row, c0), scope = this.det.scope;
          if (!this.canMoney) { delete patch.currency; delete patch.fee_cents; delete patch.hourly_rate_cents; }
          delete patch.kind; delete patch.status;
          // sin la migración 20261222000200 (la vista previa no trae `invoices`), el fee de un mensual va por correct_project_fee, no por el UPDATE
          const viaRpc = c0.kind === 'retainer' && 'fee_cents' in patch && !('invoices' in (scope || {}));
          const fee = patch.fee_cents; if (viaRpc) delete patch.fee_cents;
          let p = await api().update(this.draft.id, patch);
          if (viaRpc) { await api().correctFee(c0.id, fee); p = { ...p, fee_cents: fee }; patch.fee_cents = fee; }
          const k = 'hourly_rate_cents' in patch ? 'hourly_rate_cents' : 'fee_cents' in patch ? 'fee_cents' : null, lines = [];
          if (k) lines.push(this.fmtCents(c0[k], c0.currency) + ' → ' + this.fmtCents(patch[k], p.currency) + (c0.kind === 'retainer' ? ', sin crear un ajuste.' : '.'));
          else if ('currency' in patch) lines.push('Moneda: ' + c0.currency + ' → ' + p.currency + '.');
          if ((k || 'currency' in patch) && Number(scope?.invoices) > 0) lines.push('Lo ya facturado no cambia.');
          app().toast('success', 'Cambios guardados', lines.join(' ') || p.name);
          emitChange('project' + ('fee_cents' in patch ? '_fee' : ''), 'projects', { id: p.id }); await this.load(true); this.setDraft(draftFrom(this.projects.find(x => x.id === p.id) || p)); this.loadDetail();
        }
      } catch (e) { this.showError(this.missingFeature(e, 'projects') || this.msg(e), '', true); }
      this.busy = false;
    },
    /** Guardar con proyectos:edit: solo nombre, responsables y fechas (el estado va por su diálogo). */
    async saveLimited() {
      const { row, error, field } = editRowFromDraft(this.draft, { status: this.current?.status });
      if (error) return this.showError(error, field);
      this.busy = true; this.formError = ''; this.errField = '';
      try {
        const p = await api().update(this.draft.id, row);
        app().toast('success', 'Cambios guardados', p.name);
        emitChange('project', 'projects', { id: p.id }); await this.load(true); this.setDraft(draftFrom(p)); this.loadDetail();
      } catch (e) { this.showError(this.missingFeature(e, '20261223000300_project_edit.sql') || this.msg(e), '', true); }
      this.busy = false;
    },
    /** Error en el campo + resumen en el pie + foco en el primero. `toast`: también aviso (fallas de guardado que no son de un campo). */
    showError(msg, field = '', toast = false) {
      this.formError = msg; this.errField = field;
      if (toast) app().toast('error', 'No se pudo guardar', msg);
      if (this.tab !== 'datos') this.tab = 'datos';
      this.$nextTick(() => focusFirstError(this.$refs.drawer));
      return false;
    },
    seeError() { if (!focusFirstError(this.$refs.drawer)) this.$refs.drawer.querySelector('.drawer-body')?.scrollTo({ top: 0, behavior: 'smooth' }); },
    /** Cierra el panel; con cambios sin guardar pregunta antes. */
    async closeDrawer() { return closeGuarded(this.$refs.drawer); },
    async discard() {
      if (this.mode === 'create') return this.closeDrawer();
      const p = this.projects.find(x => x.id === this.draft.id); if (p) this.setDraft(draftFrom(p));
    },
    get formSummary() {
      if (this.mode === 'create') return '';
      return this.dirty ? 'Hay cambios sin guardar' : 'Sin cambios';
    },
    onDrawerClose() { this.gen++; this.formError = ''; this.adj.error = ''; this.resetDlForm(); this.title = { on: false, value: '', error: '', busy: false }; },

    // ---- nombre en el encabezado, editable en el lugar: el mismo guardado (api().update) y permisos que «Nombre» en Datos
    get canRename() { return this.mode !== 'create' && !!this.current && !this.readOnly; },
    startTitle() {
      if (!this.canRename) return;
      this.title = { on: true, value: this.draft.name || this.current.name, error: '', busy: false };
      this.$nextTick(() => { const i = this.$refs.titleInput; i?.focus(); i?.select(); });
    },
    cancelTitle() { this.title = { on: false, value: '', error: '', busy: false }; this.$nextTick(() => this.$refs.drawer.querySelector('.pj-title-btn')?.focus()); },
    async saveTitle() {
      const t = this.title, c = this.current; if (!t.on || t.busy || !c) return;
      const name = String(t.value ?? '').trim();
      if (name === c.name) { if (this.draft.name !== name) this.draft.name = name; return this.cancelTitle(); }
      const err = name.length < NAME_MIN ? `El nombre necesita al menos ${NAME_MIN} caracteres.` : name.length > NAME_MAX ? `El nombre puede tener hasta ${NAME_MAX} caracteres.` : '';
      if (err) { t.error = err; return this.$nextTick(() => this.$refs.titleInput?.focus()); }
      t.busy = true; t.error = '';
      try {
        const p = await api().update(c.id, { name });
        // sincroniza Datos sin perder otros cambios sin guardar: el nombre pasa a ser el guardado
        const o = JSON.parse(this.original || '{}'); o.name = p.name; this.original = JSON.stringify(o); this.draft.name = p.name;
        emitChange('project', 'projects', { id: p.id }); await this.load(true);
        app().toast('success', 'Nombre guardado', p.name);
        this.cancelTitle();
      } catch (e) { t.busy = false; t.error = this.missingFeature(e, 'projects') || this.msg(e); this.$nextTick(() => this.$refs.titleInput?.focus()); }
    },

    // ---- estado y archivo
    askStatus(to) {
      const c = this.current; if (!c || !this.canEdit) return;
      if (to === 'active' || to === 'paused') return this.setStatus(to);
      // Mensuales: se elige el último mes del servicio (fin = último día de ese mes), porque el mes de la fecha de fin cuenta completo en
      // MRR e ingreso. Por defecto el mes anterior al actual (lo habitual al cerrar un retainer que ya no se presta), nunca antes del inicio.
      const cur = A.periodOf(this.today), startM = c.start_on ? A.periodOf(c.start_on) : cur;
      let month = c.end_on && c.end_on <= this.today ? A.periodOf(c.end_on) : A.addMonths(cur, -1);
      if (month < startM) month = startM;
      this.st = { to, end_on: c.end_on && c.end_on <= this.today ? c.end_on : this.today, month: month.slice(0, 7), error: '', busy: false };
      this.$refs.statusDialog.showModal();
    },
    async setStatus(to, end_on) {
      const c = this.current; if (!c) return;
      const patch = { status: to }; if (end_on) patch.end_on = end_on;
      if (to === 'active' && ['done', 'cancelled'].includes(c.status) && c.end_on && c.end_on <= this.today) patch.end_on = null;
      this.st.busy = true; this.st.error = '';
      try {
        const p = await api().update(c.id, patch);
        this.$refs.statusDialog.open && this.$refs.statusDialog.close();
        app().toast('success', { active: 'Proyecto reactivado', paused: 'Proyecto en pausa', done: 'Proyecto terminado', cancelled: 'Proyecto cancelado' }[to], p.name);
        emitChange('project', 'projects', { id: p.id }); await this.load(true); this.setDraft(draftFrom(p)); this.loadDetail();
      } catch (e) {
        const msg = this.missingFeature(e, 'projects') || this.msg(e);
        if (this.$refs.statusDialog.open) this.st.error = msg;
        this.showError(msg, fieldOf(msg), true);   // en el campo, en el pie y con aviso: nunca solo al fondo del formulario
      }
      this.st.busy = false;
    },
    /** Mes elegido en el diálogo de terminar/cancelar un mensual, como período (YYYY-MM-01), o '' si no hay. */
    get stPeriod() { return /^\d{4}-\d{2}$/.test(this.st.month || '') ? this.st.month + '-01' : ''; },
    get stHint() { const per = this.stPeriod; return per ? 'Cuenta hasta ' + monthName(per) + ' inclusive. Fecha de fin: ' + this.fmtLong(A.periodEnd(per)) + '.' : ''; },
    confirmStatus() {
      if (this.isMonthly(this.current)) {
        const per = this.stPeriod; if (!per) return (this.st.error = 'Elegí el último mes del servicio.');
        if (this.current.start_on && per < A.periodOf(this.current.start_on)) return (this.st.error = 'El último mes no puede ser anterior al inicio.');
        return this.setStatus(this.st.to, A.periodEnd(per));
      }
      if (!this.st.end_on) return (this.st.error = 'Elegí la fecha de fin.'); this.setStatus(this.st.to, this.st.end_on);
    },
    askArchive() {
      const c = this.current; if (!c || this.busy) return;
      if (c.archived_at) return this.toggleArchive();
      this.confirmBox = { title: '¿Archivar «' + c.name + '»?', desc: 'Deja de aparecer en las listas y al cargar horas. Lo encontrás con el filtro «Archivados» y podés restaurarlo cuando quieras.', label: 'Archivar', run: () => this.toggleArchive() };
      this.$refs.confirm.showModal();
    },
    askDelete() {
      const c = this.current; if (!c || this.busy) return;
      this.confirmBox = { title: '¿Eliminar «' + c.name + '»?', desc: 'Se borra para siempre junto con sus tareas, asignaciones y ajustes de fee. No se puede deshacer. Si tiene horas cargadas, gastos o facturas, no se puede eliminar: archivalo.', label: 'Eliminar', run: () => this.doDelete() };
      this.$refs.confirm.showModal();
    },
    async doDelete() {
      const c = this.current; if (!c || this.busy) return; this.busy = true; this.formError = '';
      try {
        await api().remove(c.id);
        app().toast('success', 'Se eliminó «' + c.name + '»', '');
        emitChange('project', 'projects', { id: c.id }); this.$refs.drawer.close?.(); await this.load(true);
      } catch (e) {
        const m = e?.code === '23503' || /foreign key|23503|asociados/i.test(this.msg(e)) ? 'No se puede eliminar: tiene horas, gastos o facturas. Archivalo en su lugar.' : this.msg(e);
        this.showError(m, '', true);
      }
      this.busy = false;
    },
    async confirmRun() { const f = this.confirmBox.run; this.$refs.confirm.close(); if (f) await f(); },
    async toggleArchive() {
      const c = this.current; if (!c) return; this.busy = true; this.formError = '';
      try {
        const p = await api().setArchived(c.id, !c.archived_at);
        app().toast('success', c.archived_at ? 'Se restauró «' + c.name + '»' : 'Se archivó «' + c.name + '»', c.archived_at ? '' : 'Lo encontrás con el filtro «Archivados».');
        emitChange('project', 'projects', { id: p.id }); await this.load(true); this.setDraft(draftFrom(p));
      } catch (e) { this.showError(this.msg(e), '', true); }
      this.busy = false;
    },

    // ---- panel: detalle (meses, ajustes, horas, tareas, rentabilidad)
    async loadDetail() {
      const c = this.current; if (!c) return;
      const g = ++this.gen; this.det = { ...EMPTY_DET(), loading: true };
      const periods = c.kind === 'retainer' ? periodWindow(c, this.today) : [];
      const finFrom = A.addMonths(this.cur, -3);
      try {
        const fees = c.kind === 'retainer' ? await api().fees(c.id) : [];
        const [rows, month, tasks, fin, corrections, scope] = await Promise.all([
          c.kind === 'retainer' ? api().periods(c, periods, fees) : [],
          api().monthEntries(c.id, this.cur), api().openTasks(c.id).catch(() => null),
          this.canFinance ? api().finance(c, finFrom).catch(e => ({ error: this.msg(e) })) : null,
          this.canFees ? api().corrections(c.id).catch(() => []) : [],   // sin la migración 20261221000100, sin registro
          this.canFix && this.canFees ? api().correctFee(c.id, 0, null, '', true).catch(() => null) : null,   // desde cuándo rige y facturas hechas
        ]);
        if (g !== this.gen) return;
        const opts = { today: this.today, warnPct: this.alertCfg.burn_warn_pct ?? 80, critPct: this.alertCfg.burn_crit_pct ?? 100 };
        const det = { ...EMPTY_DET(), fees, corrections: corrections || [], scope, periods: rows.map(r => periodView(c, r, opts)), month, tasks };
        if (fin?.error) det.financeError = fin.error;
        else if (fin) {
          const currency = cfg.REPORT_CURRENCY || 'USD', ctx = { rates: fin.rates, base: cfg.CURRENCY || 'ARS', fees, entries: fin.entries, expenses: fin.expenses };
          const pers = A.periodsBetween(finFrom, this.cur).reverse();
          det.profit = pers.map(per => ({ period: per, ...A.profitability([c], [per], currency, ctx) }));
          det.profitTotal = A.profitability([c], pers, currency, ctx);
          det.missingFx = det.profitTotal.missing_fx;
        }
        this.det = det;
        if (c.kind === 'retainer') this.resetAdj(fees);
      } catch (e) { if (g === this.gen) this.det = { ...EMPTY_DET(), error: this.msg(e) }; }
    },
    get monthRows() { return hoursByMember(this.det.month); },
    get monthTotal() { return A.sum(this.det.month, e => e.minutes); },
    get monthBillable() { return A.sum(this.det.month.filter(e => e.billable !== false), e => e.minutes); },
    monthLabel(per) { const s = this.fmtLong(per).replace(/^1 de /, ''); return s.charAt(0).toUpperCase() + s.slice(1); },
    shortMonth(per) { return this.fmtShort(per, per.slice(0, 4) !== this.today.slice(0, 4)).replace(/^1 /, ''); },
    async goInvoice(row) {
      const c = this.current; if (!c || !row) return;
      if (await app().go('invoices')) this.$nextTick(() => instanceOf('invoices')?.openCreate?.({ client_id: c.client_id, project_id: c.id, period: row.period }));
    },
    async goTime() { const c = this.current; if (!c) return; if (await app().go('time')) this.$nextTick(() => instanceOf('time')?.openLog?.({ project_id: c.id })); },
    async goTasks() { const c = this.current; if (!c) return; if (await app().go('tasks')) this.$nextTick(() => instanceOf('tasks')?.filterBy?.({ project_id: c.id })); },
    /** Crear tareas del proyecto (tareas:manage) y abrir una de la lista: en Tareas, como desde Contenidos. */
    get canTasks() { return app().has('tareas:manage') && app().isEnabled('tasks'); },
    async newTask() { const c = this.current; if (!c || !this.canTasks) return; if (await app().go('tasks')) setTimeout(() => instanceOf('tasks')?.openCreate({ project_id: c.id }), 50); },
    async openTask(id) { if (await app().go('tasks')) setTimeout(() => instanceOf('tasks')?.openTask(id), 50); },
    get canBill() { return app().has('facturacion:manage'); },
    /** El estado de facturación de cada mes (Facturado / Sin facturar) es de quien ve la facturación. */
    get canSeeBilling() { return app().has('facturacion:view'); },
    get canLog() { return app().hasAny('horas:own', 'horas:manage_all'); },
    marginClass(m) { return m == null ? '' : m < 0 ? 'neg' : 'pos'; },

    // ---- ajustes de fee
    get lastFee() { return this.det.fees[0] || null; },
    resetAdj(fees = this.det.fees) {
      const c = this.current; if (!c) return;
      const pct = c.adjust_index === 'fixed_pct' && c.adjust_pct ? String(c.adjust_pct).replace('.', ',') : '';
      const eff = suggestedEffective(c, fees, this.today), base = A.feeFor(c, eff, fees);
      this.adj = { effective: eff.slice(0, 7), pct, fee: pct ? A.centsToInput(suggestFee(base, Number(String(pct).replace(',', '.')))) : '',
        reason: { ipc: 'ajuste IPC', usd: 'ajuste por dólar', fixed_pct: 'ajuste ' + (pct || '') + ' %', none: 'renegociación' }[c.adjust_index] || 'ajuste', error: '', busy: false };
    },
    // ---- corregir el fee (un error de carga, no un aumento): public.correct_project_fee
    /** Corrige quien crea y edita proyectos y ve los fees, con el proyecto sin archivar (no el interno: no tiene fee). Con cambios sin guardar, primero guardar. */
    get canFix() { const c = this.current; return !!c && this.canManage && !c.archived_at && !this.isInt; },
    async openFix(fee_id = null) {
      const c = this.current; if (!c || !this.canFix) return;
      this.fix = { fee_id, fee: '', note: '', preview: null, error: '', busy: true };
      this.$refs.fixDialog.showModal();
      try { const r = await api().correctFee(c.id, 0, fee_id, '', true); this.fix.preview = r; this.fix.fee = A.centsToInput(r.old_cents); }
      catch (e) { this.fix.error = this.missingFeature(e, '20261221000100_fee_correction.sql') || this.msg(e); }
      this.fix.busy = false; this.$nextTick(() => document.getElementById('pj-fix-fee')?.select?.());
    },
    get fixLabel() { const r = this.fix.preview; return r?.field === 'hourly_rate_cents' ? 'Tarifa por hora' : (r?.kind || this.current?.kind) === 'retainer' ? 'Fee mensual' : 'Precio total'; },
    get fixScope() { return correctionScope(this.fix.preview); },
    async confirmFix() {
      const c = this.current, f = this.fix; if (!c || f.busy || !f.preview) return;
      const fee = A.toCents(f.fee);
      if (fee == null || fee < 0) return (f.error = 'Escribí el monto correcto, por ejemplo 1.400.000.');
      if (fee === f.preview.old_cents) return (f.error = 'Es el mismo monto que ya está cargado.');
      if (f.note.trim().length > 200) return (f.error = 'La nota puede tener hasta 200 caracteres.');
      f.busy = true; f.error = '';
      try {
        await api().correctFee(c.id, fee, f.preview.fee_id || null, f.note.trim());
        this.$refs.fixDialog.open && this.$refs.fixDialog.close();
        app().toast('success', 'Fee corregido', this.fmtCents(f.preview.old_cents, c.currency) + ' → ' + this.fmtCents(fee, c.currency) + '. ' + correctionScope(f.preview));
        // como al crear: se recalculan el fee vigente, los meses abiertos y la rentabilidad
        emitChange('project_fee', 'projects', { id: c.id }); await this.load(true); this.setDraft(draftFrom(this.projects.find(p => p.id === c.id))); await this.loadDetail();
      } catch (e) { f.error = this.missingFeature(e, '20261221000100_fee_correction.sql') || this.msg(e); }
      f.busy = false;
    },
    /** Una línea del registro de correcciones: «12/11/2026 · Ana · $ 100.000 → $ 120.000 · desde septiembre de 2026». */
    correctionLine(x) {
      const cur = this.current?.currency, what = x.field === 'hourly_rate_cents' ? 'Tarifa: ' : '';
      return [this.fmtShort(String(x.created_at).slice(0, 10)), this.memberName(x.member_id) || 'Alguien',
        x.field === 'currency' ? 'Moneda: ' + x.old_currency + ' → ' + x.new_currency
          : what + this.fmtCents(x.old_cents, x.old_currency || cur) + ' → ' + this.fmtCents(x.new_cents, x.new_currency || cur), x.effective_on ? 'desde ' + this.monthLabel(A.periodOf(x.effective_on)).toLowerCase() : ''].filter(Boolean).join(' · ');
    },
    get adjBase() { const c = this.current; return c ? A.feeFor(c, (this.adj.effective || this.cur.slice(0, 7)) + '-01', this.det.fees) : 0; },
    adjFromPct() { const n = Number(String(this.adj.pct).replace(',', '.')); this.adj.fee = String(this.adj.pct).trim() && Number.isFinite(n) ? A.centsToInput(suggestFee(this.adjBase, n)) : ''; },
    adjFromFee() { const c = A.toCents(this.adj.fee), p = c != null ? pctChange(this.adjBase, c) : null; this.adj.pct = p == null ? '' : String(Math.round(p * 100) / 100).replace('.', ','); },
    async applyAdj() {
      const c = this.current; if (!c) return;
      const fee = A.toCents(this.adj.fee), eff = /^\d{4}-\d{2}$/.test(this.adj.effective) ? this.adj.effective + '-01' : '';
      if (!eff) return (this.adj.error = 'Elegí desde qué mes vale el ajuste.');
      if (fee == null || fee <= 0) return (this.adj.error = 'Escribí el fee nuevo o el porcentaje de ajuste.');
      if (this.det.fees.some(f => A.periodOf(f.effective_on) === eff)) return (this.adj.error = 'Ya hay un fee desde ' + this.monthLabel(eff).toLowerCase() + ': un ajuste empieza en un mes sin fee. Si el monto se cargó mal, usá «Corregir fee».');
      if (fee === this.adjBase) return (this.adj.error = 'El fee nuevo es igual al vigente.');
      this.adj.busy = true; this.adj.error = '';
      try {
        await api().applyAdjustment(c.id, eff, fee, this.adj.reason.trim() || 'ajuste');
        app().toast('success', 'Ajuste aplicado', this.fmtCents(fee, c.currency) + ' desde ' + this.monthLabel(eff).toLowerCase() + '.');
        emitChange('project_fee', 'projects', { id: c.id }); await this.load(true); this.setDraft(draftFrom(this.projects.find(p => p.id === c.id))); await this.loadDetail();
      } catch (e) { this.adj.error = this.missingFeature(e, 'fee_adjustments') || this.msg(e); }
      this.adj.busy = false;
    },

    // ---- atajos y paleta
    onKey(e) {
      if (app().page !== 'projects') return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.$refs.drawer.open && this.tab === 'datos') { e.preventDefault(); if ((this.dirty || this.mode === 'create') && !this.busy) this.save(); return; }
      if (shortcutBlocked(e)) return;
      if (e.key === '/') { e.preventDefault(); this.$refs.search.focus(); }
      else if (e.key.toLowerCase() === 'c' && this.canManage) { e.preventDefault(); this.openCreate(); }
    },
    search(q) {
      if (!q || !app().has(VIEW)) return [];
      return this.cards.filter(c => !this.gone(c) && (c.name.toLowerCase().includes(q) || c.clientName.toLowerCase().includes(q))).slice(0, 7)
        .map(c => ({ label: c.name, sub: c.clientName + ' · ' + this.lbl('projectKind', c.kind), icon: c.kind === 'retainer' ? 'repeat' : 'briefcase', run: () => this.openProject(c.id) }));
    },
    commands() { return this.canManage ? [{ label: 'Crear proyecto', icon: 'plus', run: () => this.openCreate() }] : []; },
  };
}

register({
  id: 'projects', path: 'proyectos', label: 'Proyectos', icon: 'briefcase', group: 'Clientes', order: 30,
  permission: ['proyectos:view'], template: '/views/projects.html', component: projectsPage,
  badge: () => Alpine.store('counts').projects,
  search: q => instanceOf('projects')?.search(q) || [],
  commands: () => instanceOf('projects')?.commands() || [],
});
