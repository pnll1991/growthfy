// Cálculos de agencia: funciones puras, sin DOM ni red. Las usan los módulos, la demo y los tests (tests/agency.test.mjs).
// La base (agency_metrics, retainer_periods, current_alerts) replica exactamente estas reglas: ver docs/DATA-MODEL.md.
//
// Unidades: dinero en centavos enteros (con su moneda), horas en minutos enteros, fechas 'AAAA-MM-DD', períodos = día 1 del mes.

// ---------------------------------------------------------------- fechas y períodos
const pad = n => String(n).padStart(2, '0');
export const dayNum = d => { const [y, m, day] = String(d).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, day) / 864e5; };
export const fromDayNum = n => new Date(n * 864e5).toISOString().slice(0, 10);
export const addDays = (d, n) => fromDayNum(dayNum(d) + n);
/** Período (día 1 del mes) de una fecha. */
export const periodOf = d => String(d).slice(0, 7) + '-01';
/** Período desplazado n meses. */
export function addMonths(period, n) {
  const [y, m] = period.split('-').map(Number), t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}-01`;
}
/** Último día del mes de un período. */
export const periodEnd = period => addDays(addMonths(period, 1), -1);
export const daysInPeriod = period => dayNum(addMonths(period, 1)) - dayNum(period);
/** Meses entre dos períodos (a ≤ b → ≥ 0). */
export const monthsBetween = (a, b) => { const [y1, m1] = a.split('-').map(Number), [y2, m2] = b.split('-').map(Number); return (y2 - y1) * 12 + (m2 - m1); };
/** Lista de períodos desde `from` hasta `to` inclusive. */
export function periodsBetween(from, to) { const out = []; for (let p = periodOf(from); p <= periodOf(to); p = addMonths(p, 1)) out.push(p); return out; }
/** Fracción del mes transcurrida en `today` (0–1), contando el día de hoy completo. Meses pasados = 1, futuros = 0. */
export function elapsedShare(period, today) {
  if (today < period) return 0;
  if (today > periodEnd(period)) return 1;
  return (dayNum(today) - dayNum(period) + 1) / daysInPeriod(period);
}
/** Días hábiles (lunes a viernes) entre dos fechas inclusive. */
export function workdays(from, to) {
  let n = 0; for (let d = dayNum(from); d <= dayNum(to); d++) { const w = new Date(d * 864e5).getUTCDay(); if (w !== 0 && w !== 6) n++; }
  return n;
}

// ---------------------------------------------------------------- dinero
function expandDecimalNumber(n) {
  const raw = String(n);
  if (!/[eE]/.test(raw)) return raw;
  const neg = raw.startsWith('-') ? '-' : '';
  const unsigned = raw.replace(/^[+-]/, '');
  const [mantissa, expPart] = unsigned.split(/[eE]/);
  const exp = Number(expPart);
  const [intDigits, fracDigits = ''] = mantissa.split('.');
  const digits = intDigits + fracDigits;
  const pointPos = intDigits.length + exp;
  if (pointPos <= 0) return `${neg}0.${'0'.repeat(-pointPos)}${digits}`;
  if (pointPos >= digits.length) return `${neg}${digits}${'0'.repeat(pointPos - digits.length)}`;
  return `${neg}${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
}

function parseNormalizedDecimalToCents(s) {
  const m = s.match(/^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))$/);
  if (!m) return null;
  const neg = m[1] === '-';
  const intPart = m[2] ?? '0';
  const fracPart = m[3] ?? m[4] ?? '';
  const cents2 = fracPart.padEnd(2, '0').slice(0, 2);
  const rest = fracPart.slice(2);
  let total = BigInt(intPart) * 100n + BigInt(cents2);
  if (rest.length > 0) {
    const first = rest[0];
    const hasMore = /[1-9]/.test(rest.slice(1));
    if (!neg) {
      if (first >= '5') total += 1n;
    } else if (first > '5' || (first === '5' && hasMore)) {
      total += 1n;
    }
  }
  const signed = neg ? -total : total;
  const out = Number(signed);
  if (!Number.isSafeInteger(out)) return null;
  return out === 0 ? 0 : out;
}

/** '1.234,56' o '1234.56' o 1234.56 → 123456 centavos (sin error binario IEEE-754 en bordes tipo 1.005). Devuelve null si no es un número. */
export function toCents(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? parseNormalizedDecimalToCents(expandDecimalNumber(v)) : null;
  let s = String(v ?? '').trim().replace(/[^\d,.-]/g, '');
  if (!s) return null;
  // formato es-AR: «1.234,56», y también «9.000» o «1.250.000» (puntos de miles sin decimales)
  if (s.includes(',') || /^-?[1-9]\d{0,2}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  return parseNormalizedDecimalToCents(s);
}
/** Centavos → texto para un campo editable, en el formato que lee toCents: «1.400.000», «1.500,5»; con minDecimals = 2, «9.000,00». */
const inputFmts = new Map();
export function centsToInput(c, minDecimals = 0) {
  if (c == null || c === '') return '';
  if (!inputFmts.has(minDecimals)) inputFmts.set(minDecimals, new Intl.NumberFormat('es-AR', { minimumFractionDigits: minDecimals, maximumFractionDigits: 2 }));
  return inputFmts.get(minDecimals).format((Number(c) || 0) / 100);
}
export const fromCents = c => (Number(c) || 0) / 100;
export const sum = (list, f = x => x) => list.reduce((a, x) => a + (Number(f(x)) || 0), 0);

/**
 * Cotización vigente: unidades de moneda base por 1 unidad de `currency` en `date`.
 * `rates`: [{ currency, on_date, rate }]. La moneda base vale 1. Sin cotización → null.
 */
export function rateOn(rates, currency, date, base) {
  if (!currency || currency === base) return 1;
  let best = null;
  for (const r of rates || []) if (r.currency === currency && r.on_date <= date && (!best || r.on_date > best.on_date)) best = r;
  return best ? Number(best.rate) : null;
}
/**
 * Convierte centavos de `from` a `to` usando la moneda base como puente. Si falta una cotización devuelve null
 * (nunca se mezclan monedas en silencio).
 */
export function convert(cents, from, to, { rates, date, base }) {
  if (from === to) return cents;
  const a = rateOn(rates, from, date, base), b = rateOn(rates, to, date, base);
  if (a == null || b == null || !b) return null;
  return Math.round((cents * a) / b);
}

// ---------------------------------------------------------------- tiempo y costo
export const minutesToHours = m => (Number(m) || 0) / 60;
/** «1:30» / «1,5» / «90m» / «2h» → minutos. null si no se entiende. */
export function parseDuration(v) {
  const s = String(v ?? '').trim().toLowerCase().replace(',', '.');
  if (!s) return null;
  let m;
  if ((m = s.match(/^(\d{1,2}):([0-5]\d)$/))) return Number(m[1]) * 60 + Number(m[2]);
  if ((m = s.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d{1,2})\s*m?)?$/))) return Math.round(Number(m[1]) * 60) + Number(m[2] || 0);
  if ((m = s.match(/^(\d+)\s*m(in)?$/))) return Number(m[1]);
  if ((m = s.match(/^\d+(?:\.\d+)?$/))) return Math.round(Number(s) * 60);
  return null;
}
/** 90 → «1:30». */
export const fmtDuration = min => { const m = Math.round(Number(min) || 0), s = m < 0 ? '-' : '', a = Math.abs(m); return `${s}${Math.floor(a / 60)}:${pad(a % 60)}`; };
/** Costo de entrega de un conjunto de horas (con el snapshot de cada entrada), en centavos de `rate_currency`. */
/** Costo de una entrada (o de una fila agregada de project_usage, que ya trae `labor_cents`). */
export const entryCost = e => (e.labor_cents != null ? Number(e.labor_cents) : Math.round((e.minutes * (Number(e.cost_rate_cents) || 0)) / 60));
export const laborCost = entries => sum(entries, entryCost);

// ---------------------------------------------------------------- retainers
/** Fee vigente de un retainer en un período, según su historial (project_fee). Sin historial → project.fee_cents. */
export function feeFor(project, period, fees = []) {
  let best = null;
  for (const f of fees) if (f.project_id === project.id && f.effective_on <= period && (!best || f.effective_on > best.effective_on)) best = f;
  return best ? Number(best.fee_cents) : Number(project.fee_cents) || 0;
}
/** ¿El retainer corre en ese período? (empezó y no terminó). */
export const retainerRunsIn = (p, period) => periodOf(p.start_on) <= period && (!p.end_on || periodOf(p.end_on) >= period);
/**
 * ¿El retainer cuenta (MRR e ingreso) en ese período? Corre en el mes y además:
 *  active → sí · cancelled / done → sí en los meses que corrió (hasta end_on; sin end_on, nunca) · paused → solo en meses anteriores a `today`
 *  (sin `today`, nunca). Así el historial de MRR incluye a los clientes que se fueron y el churn se ve.
 */
export function retainerCounts(p, period, today) {
  if (p.kind !== 'retainer' || !retainerRunsIn(p, period)) return false;
  if (p.status === 'active') return true;
  if (p.status === 'paused') return !!today && period < periodOf(today);
  return !!p.end_on;   // cancelled / done
}

/**
 * Minutos que pasan al período `period` desde el anterior.
 *  none: 0 · next_month: todo lo que sobró del mes anterior (sin acumular más de un mes) · capped: lo que sobró, con tope rollover_cap_minutes.
 * Lo que sobró = disponibles del mes anterior − usados (nunca negativo). En next_month/capped el rollover que entra no se vuelve a pasar:
 * solo pasa lo no usado de las horas incluidas del mes anterior.
 */
export function rolloverIn(project, period, usedByPeriod) {
  if (!project.rollover || project.rollover === 'none') return 0;
  const prev = addMonths(period, -1);
  if (!retainerRunsIn(project, prev)) return 0;
  const included = Number(project.hours_budget_minutes) || 0;
  const leftover = Math.max(0, included - (usedByPeriod[prev] || 0));
  return project.rollover === 'capped' ? Math.min(leftover, Number(project.rollover_cap_minutes) || 0) : leftover;
}

/**
 * Estado de un retainer en un período.
 * entries: time_entry del proyecto (cualquier fecha); se agrupan por mes.
 * Devuelve { period, fee_cents, included, rollover_in, available, used, remaining, burn_pct, elapsed_pct, pace }.
 * pace: 'ok' | 'warn' | 'over' (ver docs/DATA-MODEL.md → Métricas).
 */
export function retainerPeriod(project, period, entries, { today, fees = [], warnPct = 80, critPct = 100 } = {}) {
  const usedByPeriod = {};
  for (const e of entries) if (e.project_id === project.id) { const k = periodOf(e.date); usedByPeriod[k] = (usedByPeriod[k] || 0) + e.minutes; }
  const included = Number(project.hours_budget_minutes) || 0;
  const rollover_in = rolloverIn(project, period, usedByPeriod);
  const available = included + rollover_in, used = usedByPeriod[period] || 0;
  const burn_pct = available ? (used / available) * 100 : (used ? Infinity : 0);
  const elapsed_pct = elapsedShare(period, today || periodEnd(period)) * 100;
  const pace = burn_pct >= critPct ? 'over' : (burn_pct >= warnPct || (available && burn_pct > elapsed_pct + 15)) ? 'warn' : 'ok';
  return { period, fee_cents: feeFor(project, period, fees), included, rollover_in, available, used, remaining: available - used, burn_pct, elapsed_pct, pace };
}

/** Proyecto puntual: avance de horas contra el presupuesto. */
export function oneOffBudget(project, entries, { warnPct = 80, critPct = 100 } = {}) {
  const used = sum(entries.filter(e => e.project_id === project.id), e => e.minutes);
  const budget = Number(project.hours_budget_minutes) || 0;
  const burn_pct = budget ? (used / budget) * 100 : 0;
  return { used, budget, remaining: budget - used, burn_pct, pace: !budget ? 'ok' : burn_pct >= critPct ? 'over' : burn_pct >= warnPct ? 'warn' : 'ok' };
}

// ---------------------------------------------------------------- entregables
/**
 * Avance de los entregables de un proyecto (docs/DATA-MODEL.md → «Entregables»). Es la medida del proyecto cuando la agencia no carga horas.
 * deliverables: project_deliverable [{ id, project_id, name, quantity, position }] · logs: deliverable_log [{ deliverable_id, period, done }].
 *  Mensual: `quantity` es por mes y se cuenta lo entregado en `period`. Puntual: `quantity` es el total y se suma lo entregado hasta `period`.
 * Devuelve { items: [{ id, name, quantity, done, pct }], planned, done, pct, elapsed_pct, pace }.
 *  pct: lo entregado sobre lo pactado, con tope por entregable (pasarse en uno no tapa lo que falta en otro).
 *  elapsed_pct: % del mes (mensual) o del plazo start_on → end_on (puntual; null sin fecha de fin).
 *  pace: null sin entregables · 'done' todo entregado · 'behind' pct más de `behindGap` puntos por debajo del tiempo transcurrido · 'ok'.
 */
export function deliverableProgress(project, period, deliverables = [], logs = [], { today, behindGap = 25 } = {}) {
  const monthly = project.kind === 'retainer';
  const mine = deliverables.filter(d => d.project_id === project.id).sort((a, b) => (a.position || 0) - (b.position || 0) || String(a.name).localeCompare(String(b.name)));
  const doneOf = new Map();
  for (const l of logs) if (monthly ? l.period === period : l.period <= period) doneOf.set(l.deliverable_id, (doneOf.get(l.deliverable_id) || 0) + (Number(l.done) || 0));
  const items = mine.map(d => { const quantity = Number(d.quantity) || 0, done = doneOf.get(d.id) || 0; return { id: d.id, name: d.name, quantity, done, pct: quantity ? Math.min(100, (done / quantity) * 100) : 0 }; });
  const planned = sum(items, i => i.quantity), done = sum(items, i => i.done), capped = sum(items, i => Math.min(i.done, i.quantity));
  const pct = planned ? (capped / planned) * 100 : 0;
  let elapsed_pct = null;
  if (monthly) elapsed_pct = elapsedShare(period, today || periodEnd(period)) * 100;
  else if (project.end_on && today) { const span = dayNum(project.end_on) - dayNum(project.start_on) + 1; elapsed_pct = Math.max(0, Math.min(100, ((dayNum(today) - dayNum(project.start_on) + 1) / span) * 100)); }
  const pace = !planned ? null : pct >= 100 ? 'done' : (elapsed_pct != null && pct < elapsed_pct - behindGap) ? 'behind' : 'ok';
  return { items, planned, done, pct, elapsed_pct, pace };
}

// ---------------------------------------------------------------- ingresos, costo y margen
/**
 * Ingreso reconocido de un proyecto en un período, en centavos de project.currency.
 *  retainer → fee del período (si corre ese mes y no está cancelado antes).
 *  one_off fixed → precio repartido en partes iguales entre los meses de start_on a end_on (o todo en el mes de inicio si no hay fin).
 *  hourly → minutos facturables del mes × tarifa. capped → como hourly, sin pasar el tope acumulado (tarifa × presupuesto).
 */
export function revenueFor(project, period, entries, fees = [], today) {
  if (project.kind === 'retainer') return retainerCounts(project, period, today) ? feeFor(project, period, fees) : 0;
  const mine = entries.filter(e => e.project_id === project.id && e.billable !== false);
  const rate = Number(project.hourly_rate_cents) || 0;
  if (project.pricing === 'hourly') return Math.round(sum(mine.filter(e => periodOf(e.date) === period), e => e.minutes) * rate / 60);
  if (project.pricing === 'capped') {
    const cap = Math.round((Number(project.hours_budget_minutes) || 0) * rate / 60);
    const upTo = p => Math.min(cap, Math.round(sum(mine.filter(e => periodOf(e.date) <= p), e => e.minutes) * rate / 60));
    return upTo(period) - upTo(addMonths(period, -1));
  }
  const start = periodOf(project.start_on), end = project.end_on ? periodOf(project.end_on) : start;
  if (period < start || period > end) return 0;
  const n = monthsBetween(start, end) + 1, fee = Number(project.fee_cents) || 0, base = Math.floor(fee / n);
  return period === end ? fee - base * (n - 1) : base;   // el último mes se lleva el resto del redondeo
}

/**
 * Rentabilidad de un conjunto de proyectos (p. ej. los de un cliente) en un rango de períodos, en `currency` (moneda de reporte).
 * ctx = { rates, base, fees, entries, expenses }. Las horas se valorizan con su snapshot (rate_currency) y los gastos pass-through no cuentan.
 * Convierte y redondea cada registro antes de sumar. missing_rates detalla cada cotización no disponible.
 */
export function profitability(projects, periods, currency, ctx) {
  const { rates = [], base = 'ARS', fees = [], entries = [], expenses = [], today } = ctx;
  const ids = new Set(projects.map(p => p.id)), clients = new Set(projects.map(p => p.client_id));
  let revenue = 0, labor = 0, exp = 0, minutes = 0, converted = false;
  const missing = new Map();
  const conv = (c, cur, date) => {
    if (cur !== currency) converted = true;
    const v = convert(c, cur, currency, { rates, date, base });
    if (v != null) return v;
    for (const code of [cur, currency]) {
      if (!rateOn(rates, code, date, base)) missing.set(date + code, { currency: code, date });
    }
    return 0;
  };
  const inRange = d => periods.includes(periodOf(d));
  for (const p of projects) for (const per of periods) { const r = revenueFor(p, per, entries, fees, today); if (r) revenue += conv(r, p.currency, periodEnd(per)); }
  for (const e of entries) if (ids.has(e.project_id) && inRange(e.date)) {
    minutes += e.minutes;
    labor += conv(entryCost(e), e.rate_currency || base, e.date);
  }
  for (const x of expenses) {
    if (x.pass_through || !inRange(x.date)) continue;
    if (!(ids.has(x.project_id) || (!ctx.projectOnly && !x.project_id && clients.has(x.client_id)))) continue;
    exp += conv(Number(x.amount_cents) || 0, x.currency, x.date);
  }
  const cost = labor + exp, margin = revenue - cost;
  return { revenue, labor, expenses: exp, cost, margin, margin_pct: revenue ? (margin / revenue) * 100 : null, minutes,
    effective_rate: minutes ? Math.round(revenue * 60 / minutes) : null, converted, missing_fx: missing.size > 0,
    missing_rates: [...missing.keys()].sort().map(k => missing.get(k)) };
}

/** Suma los centavos ya convertidos. Los porcentajes y la tarifa se calculan sobre el total. */
export function profitTotal(rows) {
  const revenue = sum(rows, r => r.revenue), minutes = sum(rows, r => r.minutes);
  const labor = sum(rows, r => r.labor), expenses = sum(rows, r => r.expenses);
  const cost = labor + expenses, margin = revenue - cost;
  return { revenue, minutes, labor, expenses, cost, margin, margin_pct: revenue ? margin / revenue * 100 : null,
    effective_rate: minutes ? Math.round(revenue * 60 / minutes) : null, missing_fx: rows.some(r => r.missing_fx) };
}

/** Las dos fichas reciben meses completos y muestran el mes actual a la fecha. */
export function profitWindow({ currency, months }) {
  const rows = months.map(m => ({ ...m, current: m.in_progress,
    rate_to_date: m.minutes ? Math.round(m.revenue_to_date * 60 / m.minutes) : null })).reverse();
  return { currency, rows, periods: months.map(m => m.period), closed: profitTotal(rows.filter(r => !r.current)),
    missing: months.flatMap(m => m.missing_rates), converted: rows.some(r => r.converted), any: rows.some(r => r.revenue || r.cost || r.missing_fx) };
}

/** Las fechas de cada moneda se ordenan para indicar primero la cotización más antigua que falta. */
export function missingRateText(missing = []) {
  if (!missing.length) return 'Faltan cotizaciones. Los montos afectados no se sumaron.';
  const first = new Map();
  for (const { currency, date } of missing) if (!first.has(currency) || date < first.get(currency)) first.set(currency, date);
  const labels = [...first].map(([code, date]) => code + ' al ' + date.split('-').reverse().join('/'));
  return 'Falta la cotización de ' + labels.join(', ') + '. Los montos afectados no se sumaron.';
}

/** MRR: fee vigente de los retainers que cuentan en `period` (retainerCounts), convertido a `currency`. Devuelve { mrr, count, missing_fx }. */
export function mrr(projects, period, currency, { rates = [], base = 'ARS', fees = [], today } = {}) {
  let total = 0, count = 0, missing_fx = false;
  for (const p of projects) {
    if (!retainerCounts(p, period, today)) continue;
    const v = convert(feeFor(p, period, fees), p.currency, currency, { rates, date: periodEnd(period), base });
    if (v == null) { missing_fx = true; continue; }
    total += v; count++;
  }
  return { mrr: total, count, missing_fx };
}

// ---------------------------------------------------------------- equipo
/**
 * Utilización entre dos fechas: capacidad = weekly_capacity_minutes ÷ 5 × días hábiles.
 * Devuelve por persona { member_id, capacity, logged, billable, utilization_pct, billable_pct } y el total del equipo.
 */
/** Persona con la invitación pendiente: todavía no entró, no cuenta para capacidad ni utilización. (`auth_user_id` null; si el campo no existe se asume que ya entró.) */
export const isPendingMember = m => m.auth_user_id === null;
/** Personas que cuentan para capacidad: activas y con la invitación aceptada. */
export const capacityMembers = members => members.filter(m => m.active !== false && !isPendingMember(m));

export function utilization(members, entries, from, to) {
  const days = workdays(from, to);
  const rows = capacityMembers(members).map(m => {
    const mine = entries.filter(e => e.member_id === m.id && e.date >= from && e.date <= to);
    const capacity = Math.round(((Number(m.weekly_capacity_minutes) || 0) / 5) * days);
    const logged = sum(mine, e => e.minutes), billable = sum(mine.filter(e => e.billable !== false), e => e.minutes);
    return { member_id: m.id, capacity, logged, billable, utilization_pct: capacity ? (logged / capacity) * 100 : 0, billable_pct: capacity ? (billable / capacity) * 100 : 0 };
  });
  const capacity = sum(rows, r => r.capacity), logged = sum(rows, r => r.logged), billable = sum(rows, r => r.billable);
  return { rows, total: { capacity, logged, billable, utilization_pct: capacity ? (logged / capacity) * 100 : 0, billable_pct: capacity ? (billable / capacity) * 100 : 0 } };
}

// ---------------------------------------------------------------- facturas
/** Totales de una factura a partir de sus líneas. */
export function invoiceTotals(lines, taxPct = 0) {
  const subtotal = sum(lines, l => l.amount_cents ?? Math.round(Number(l.quantity) * Number(l.unit_cents)));
  const tax = Math.round(subtotal * (Number(taxPct) || 0) / 100);
  return { subtotal_cents: subtotal, tax_cents: tax, total_cents: subtotal + tax };
}
export const lineAmount = (quantity, unitCents) => Math.round(Number(quantity) * Number(unitCents));
/** Saldo pendiente. */
export const balanceOf = inv => Math.max(0, (Number(inv.total_cents) || 0) - (Number(inv.paid_cents) || 0));
/**
 * Estado que se muestra: draft | issued | overdue | partial | paid | void.
 * overdue = emitida, con saldo y vencida (due_date + gracia < hoy). partial = emitida con algún cobro y sin vencer.
 */
export function invoiceDisplayStatus(inv, today, graceDays = 0) {
  if (inv.status === 'draft' || inv.status === 'void' || inv.status === 'paid') return inv.status;
  if (balanceOf(inv) === 0) return 'paid';
  if (inv.due_date && addDays(inv.due_date, graceDays) < today) return 'overdue';
  return (Number(inv.paid_cents) || 0) > 0 ? 'partial' : 'issued';
}
export const daysOverdue = (inv, today) => (inv.due_date && inv.due_date < today ? dayNum(today) - dayNum(inv.due_date) : 0);

// ---------------------------------------------------------------- clientes
/** CUIT argentino (11 dígitos con verificador válido; acepta guiones y espacios): la regla vive en arca.js, que comparte la Edge Function. */
export { validCuit } from './arca.js';
export const fmtCuit = v => { const s = String(v ?? '').replace(/\D/g, ''); return s.length === 11 ? `${s.slice(0, 2)}-${s.slice(2, 10)}-${s[10]}` : String(v ?? ''); };

/** Churn del mes: clientes que pasaron a churned en el período ÷ clientes activos al inicio. */
export function churn(clients, period) {
  const start = period, end = periodEnd(period);
  const atStart = clients.filter(c => c.started_on && c.started_on < start && (!c.churned_on || c.churned_on >= start));
  const lost = clients.filter(c => c.churned_on && c.churned_on >= start && c.churned_on <= end);
  return { at_start: atStart.length, lost: lost.length, churn_pct: atStart.length ? (lost.length / atStart.length) * 100 : 0 };
}

// ---------------------------------------------------------------- filas agregadas de la base
/**
 * Filas mensuales de project_usage para consumo y horas. Cada fila se parte en una facturable y otra no.
 * Para costos convertidos usar agency_profitability. Esta agregación perdió el día de cada carga.
 */
export function usageToEntries(rows) {
  const out = [];
  for (const r of rows || []) {
    const minutes = Number(r.minutes) || 0, bill = Math.min(minutes, Number(r.billable_minutes) || 0), labor = r.labor_cents == null ? null : Number(r.labor_cents);
    const base = { project_id: r.project_id, task_id: r.task_id ?? null, member_id: r.member_id ?? null, date: String(r.period).slice(0, 10), rate_currency: r.rate_currency };
    const billLabor = labor == null ? null : minutes ? Math.round((labor * bill) / minutes) : 0;
    if (bill > 0) out.push({ ...base, minutes: bill, billable: true, labor_cents: billLabor ?? undefined, cost_rate_cents: labor == null ? 0 : undefined });
    if (minutes - bill > 0) out.push({ ...base, minutes: minutes - bill, billable: false, labor_cents: labor == null ? undefined : labor - billLabor, cost_rate_cents: labor == null ? 0 : undefined });
  }
  return out;
}

// ---------------------------------------------------------------- Fase 2: semanas, capacidad, comercial, KPIs y reportes
/** Lunes de la semana de una fecha. */
export function weekStart(d) { const n = dayNum(d), w = new Date(n * 864e5).getUTCDay(); return fromDayNum(n - ((w + 6) % 7)); }
/** Semanas (lunes) desde `from` (n semanas). */
export const weeksFrom = (from, n) => Array.from({ length: n }, (_, i) => addDays(weekStart(from), i * 7));

/**
 * Planificación vs capacidad por persona y semana. allocations: [{ member_id, project_id, week_start, minutes }].
 * Devuelve Map member_id → Map week_start → { planned, capacity, free, over }.
 */
export function capacityGrid(members, allocations, weeks) {
  const out = new Map();
  for (const m of members) {
    if (m.active === false || isPendingMember(m)) continue;
    const row = new Map();
    for (const w of weeks) {
      const planned = sum(allocations.filter(a => a.member_id === m.id && a.week_start === w), a => a.minutes), capacity = Number(m.weekly_capacity_minutes) || 0;
      row.set(w, { planned, capacity, free: capacity - planned, over: planned > capacity });
    }
    out.set(m.id, row);
  }
  return out;
}

/** Probabilidad por defecto de cada etapa del pipeline. */
export const STAGE_PROBABILITY = { lead: 10, qualified: 25, proposal: 50, negotiation: 75, won: 100, lost: 0 };
/**
 * Un cliente archivado se lleva a sus proyectos: salen de selectores, tableros y cargas igual que un proyecto archivado. Es solo para
 * mostrar (no se guarda): el proyecto recibe el archived_at del cliente y `client_archived: true`. Al restaurar el cliente, vuelven.
 */
export function withClientArchive(projects, clients) {
  const arch = new Map((clients || []).filter(c => c.archived_at).map(c => [c.id, c.archived_at]));
  if (!arch.size || !projects) return projects;
  return projects.map(p => (!p.archived_at && arch.has(p.client_id) ? { ...p, archived_at: arch.get(p.client_id), client_archived: true } : p));
}
/** Ids de los clientes archivados. */
export const archivedClientIds = clients => new Set((clients || []).filter(c => c.archived_at).map(c => c.id));
export const isOpenDeal = d => !d.archived_at && d.stage !== 'won' && d.stage !== 'lost';
/**
 * Resumen del pipeline en `currency` (convierte con rates). Solo deals del rango [from, to] para ganados/perdidos.
 * Devuelve { open_count, open_cents, weighted_cents, won_count, won_cents, lost_count, win_rate_pct, avg_days_to_close, missing_fx }.
 */
export function pipelineStats(deals, currency, { rates = [], base = 'ARS', from = '0000-01-01', to = '9999-12-31', today } = {}) {
  let missing_fx = false;
  const conv = d => { const v = convert(Number(d.value_cents) || 0, d.currency, currency, { rates, date: today || to, base }); if (v == null) { missing_fx = true; return 0; } return v; };
  const weighted = d => Math.round(conv(d) * (Number(d.probability) || 0) / 100);
  const kind = (list, f) => ({ monthly: sum(list.filter(d => d.value_kind !== 'one_off'), f), one_off: sum(list.filter(d => d.value_kind === 'one_off'), f) });
  const open = deals.filter(isOpenDeal);
  const inRange = ts => ts && String(ts).slice(0, 10) >= from && String(ts).slice(0, 10) <= to;
  // Los cerrados cuentan aunque estén archivados (archivar es orden, no cambia que se ganó o se perdió).
  const won = deals.filter(d => d.stage === 'won' && inRange(d.won_at)), lost = deals.filter(d => d.stage === 'lost' && inRange(d.lost_at));
  const closed = [...won, ...lost];
  const days = closed.map(d => dayNum(String(d.won_at || d.lost_at).slice(0, 10)) - dayNum(String(d.created_at).slice(0, 10)));
  const o = kind(open, conv), w = kind(open, weighted), g = kind(won, conv);
  // Nunca se suma lo mensual con lo puntual: son magnitudes distintas (fee por mes vs. precio por única vez).
  return {
    open_count: open.length, open_monthly_cents: o.monthly, open_one_off_cents: o.one_off, weighted_monthly_cents: w.monthly, weighted_one_off_cents: w.one_off,
    won_count: won.length, won_monthly_cents: g.monthly, won_one_off_cents: g.one_off, lost_count: lost.length,
    win_rate_pct: closed.length ? (won.length / closed.length) * 100 : null,
    avg_days_to_close: days.length ? Math.round(sum(days) / days.length) : null, missing_fx,
  };
}

/** Totales de una propuesta: { monthly_cents, one_off_cents } (la base los guarda con un trigger). */
export function proposalTotals(items) {
  const amt = i => i.amount_cents ?? lineAmount(i.quantity ?? 1, i.unit_cents);
  return { monthly_cents: sum(items.filter(i => i.kind === 'retainer'), amt), one_off_cents: sum(items.filter(i => i.kind === 'one_off'), amt) };
}
/** Estado que se muestra de una propuesta: las enviadas o vistas con valid_until pasado son «expired». */
export const proposalDisplayStatus = (p, today) => (['sent', 'viewed'].includes(p.status) && p.valid_until && p.valid_until < today ? 'expired' : p.status);

/** KPIs derivados de un snapshot (o de la suma de varios). null si el divisor es 0 o falta. */
export function kpiDerived(k) {
  const div = (a, b, f = 1) => (a == null || !Number(b) ? null : (Number(a) / Number(b)) * f);
  return { ctr_pct: div(k.clicks, k.impressions, 100), cpc_cents: div(k.spend_cents, k.clicks), cpl_cents: div(k.spend_cents, k.leads),
    cpa_cents: div(k.spend_cents, k.conversions), roas: div(k.revenue_cents, k.spend_cents) };
}
/** Suma snapshots (mismo período o rango) campo por campo, respetando null (todo null → null). */
export function kpiSum(list) {
  const f = k => { const v = list.map(x => x[k]).filter(x => x != null); return v.length ? sum(v) : null; };
  return { spend_cents: f('spend_cents'), impressions: f('impressions'), clicks: f('clicks'), leads: f('leads'), conversions: f('conversions'), revenue_cents: f('revenue_cents'), sessions: f('sessions') };
}

/**
 * MRR por cliente en un período (en `currency`): Map client_id → cents. Solo retainers activos (como `mrr`).
 */
export function mrrByClient(projects, period, currency, ctx = {}) {
  const out = new Map();
  for (const p of projects) {
    if (!retainerCounts(p, period, ctx.today)) continue;
    const v = convert(feeFor(p, period, ctx.fees || []), p.currency, currency, { rates: ctx.rates || [], date: periodEnd(period), base: ctx.base || 'ARS' });
    if (v != null) out.set(p.client_id, (out.get(p.client_id) || 0) + v);
  }
  return out;
}
/** Movimientos de MRR de `period` contra el mes anterior: { new, expansion, contraction, churned } en centavos (positivos). */
export function mrrMovements(projects, period, currency, ctx = {}) {
  const now = mrrByClient(projects, period, currency, ctx), prev = mrrByClient(projects, addMonths(period, -1), currency, ctx);
  const res = { new: 0, expansion: 0, contraction: 0, churned: 0 };
  for (const id of new Set([...now.keys(), ...prev.keys()])) {
    const a = prev.get(id) || 0, b = now.get(id) || 0;
    if (!a && b) res.new += b; else if (a && !b) res.churned += a; else if (b > a) res.expansion += b - a; else if (b < a) res.contraction += a - b;
  }
  return res;
}
/** Realización %: ingreso reconocido ÷ valor estándar de las horas (minutes × bill_rate_cents ÷ 60, convertidas). */
export function realization(revenueCents, entries, currency, { rates = [], base = 'ARS' } = {}) {
  let standard = 0;
  for (const e of entries) { const v = convert(Math.round(e.minutes * (Number(e.bill_rate_cents) || 0) / 60), e.rate_currency || base, currency, { rates, date: e.date, base }); if (v != null) standard += v; }
  return standard ? (revenueCents / standard) * 100 : null;
}
/** Sobreservicio de un retainer en un período: minutos usados por encima de los disponibles (0 si no se pasó). */
export const overservice = (project, period, entries, opts) => { const r = retainerPeriod(project, period, entries, opts); return Math.max(0, r.used - r.available); };

// ---------------------------------------------------------------- mes en curso: margen «a la fecha»
/**
 * Rentabilidad de un mes con el ingreso del mes en curso prorrateado a la fecha (docs/DATA-MODEL.md → «Mes en curso»).
 * Un mes cerrado (o futuro) devuelve lo mismo que `profitability`. En el mes en curso el ingreso de los proyectos de precio fijo (retainers y
 * puntuales fijos) se multiplica por la fracción de mes transcurrida (`elapsedShare`); lo que se cobra por hora ya es real y no se prorratea.
 * Devuelve { ...profitability, in_progress, elapsed_pct, revenue_to_date, margin_to_date, margin_to_date_pct }.
 */
export function profitabilityToDate(projects, period, currency, ctx = {}) {
  const today = ctx.today, base = profitability(projects, [period], currency, ctx);
  const in_progress = !!today && periodOf(today) === period, share = in_progress ? elapsedShare(period, today) : 1;
  if (!in_progress) return { ...base, in_progress, elapsed_pct: 100, revenue_to_date: base.revenue, margin_to_date: base.margin, margin_to_date_pct: base.margin_pct };
  let hourly = 0;
  for (const p of projects.filter(x => x.kind === 'one_off' && (x.pricing === 'hourly' || x.pricing === 'capped'))) {
    const r = profitability([p], [period], currency, ctx); hourly += r.revenue;
  }
  const revenue_to_date = Math.round((base.revenue - hourly) * share) + hourly, margin_to_date = revenue_to_date - base.cost;
  return { ...base, in_progress, elapsed_pct: share * 100, revenue_to_date, margin_to_date, margin_to_date_pct: revenue_to_date ? (margin_to_date / revenue_to_date) * 100 : null };
}

// ---------------------------------------------------------------- responsables de un proyecto (20261222000100_project_owners)
/** Hasta dos por proyecto: owner_id es el principal y co_owner_id el segundo (opcional). Ids sin vacíos ni repetidos, el principal primero. */
export const projectOwnerIds = p => [p?.owner_id, p?.co_owner_id].filter((id, i, a) => id && a.indexOf(id) === i);
/** ¿Esa persona es responsable (principal o segunda) del proyecto? */
export const isProjectOwner = (p, memberId) => !!memberId && projectOwnerIds(p).includes(memberId);
/** Lo mismo que hace la base (disparador a_project_owners): sin principal el segundo pasa a principal; la misma persona dos veces queda una. */
export function normalizeOwners(owner_id, co_owner_id) {
  const [o = null, co = null] = [owner_id, co_owner_id].filter((id, i, a) => id && a.indexOf(id) === i);
  return { owner_id: o, co_owner_id: co };
}

// ---------------------------------------------------------------- montos de los proyectos (20261218000100_no_money)
/** Columnas de project que se pueden leer (todas menos los montos: fee_cents y hourly_rate_cents, ver project_money). */
export const PROJECT_COLS = 'id, tenant_id, client_id, name, kind, status, currency, pricing, hours_budget_minutes, rollover, rollover_cap_minutes, adjust_index, '
  + 'adjust_every_months, adjust_pct, next_adjust_on, start_on, end_on, owner_id, co_owner_id, archived_at, created_at';
/** Suma los montos (filas de project_money) a los proyectos; sin ellos, fee_cents y hourly_rate_cents quedan en null. */
export function withMoney(projects, money = null) {
  const by = new Map((money || []).map(m => [m.id, m]));
  return projects.map(p => ({ ...p, fee_cents: by.get(p.id)?.fee_cents ?? null, hourly_rate_cents: by.get(p.id)?.hourly_rate_cents ?? null }));
}
/** Lo mismo que hace la base sin proyectos:fees: el proyecto sin montos. */
export const stripMoney = p => ({ ...p, fee_cents: null, hourly_rate_cents: null });
