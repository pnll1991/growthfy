// Módulo Reportes (docs/RESEARCH.md → «Métricas clave»; docs/DATA-MODEL.md → «Reportes: forma de agency_reports»).
//  * Ingresos y MRR, Clientes, Equipo (finanzas:view) y Comercial (finanzas:view + crm:view): en producción vienen de la RPC
//    agency_reports(p_from, p_to); en la demo se arma exactamente la misma forma con buildAgencyReports (función pura de abajo).
//  * KPIs de performance (reportes:view, 20261218000400_reports_perm; cargar con clientes:manage): kpi_snapshot por cliente, mes y canal (carga manual en Fase 2).
//
// Las funciones puras de arriba no tocan window ni Alpine: tests/reports.test.mjs las importa en Node.
import { app, emitChange, cfg, demo, db, check, helpers, register, instanceOf, modules, LABELS, CURRENCIES, guardDialog, closeGuarded, focusFirstError, tid, shortcutBlocked, downloadFile, tabFromKey } from '../core.js';
import { demoDb, table, requirePerm, delay, clone, fail, demoToday } from '../demo/db.js';
import * as A from '../data/agency.js';
import * as viz from '../charts.js';
import { esc, toCsv, cap } from '../data/text.js';

// ================================================================ cálculos puros (sin DOM)
/** Porcentaje con un decimal; null si no hay base (∞, NaN o null). */
const r1 = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const dayOf = ts => (ts ? String(ts).slice(0, 10) : '');
export const KPI_CHANNELS = Object.keys(LABELS.kpiChannel);
export const MAX_RANGE_MONTHS = 36;

/**
 * Rango de meses de un preset: '6m' (últimos 6, incluido el actual), '12m', 'ytd' (desde enero) o 'custom' ({ from, to } en 'AAAA-MM' o períodos).
 * Devuelve { from, to } como períodos (día 1). El personalizado se ordena, no pasa del mes actual y tiene como máximo 36 meses.
 */
export function rangeFor(preset, today, custom = {}) {
  const cur = A.periodOf(today);
  if (preset === '12m') return { from: A.addMonths(cur, -11), to: cur };
  if (preset === 'ytd') return { from: cur.slice(0, 4) + '-01-01', to: cur };
  if (preset === 'custom') {
    const ok = v => /^\d{4}-\d{2}/.test(String(v || ''));
    let from = ok(custom.from) ? A.periodOf(custom.from) : A.addMonths(cur, -5), to = ok(custom.to) ? A.periodOf(custom.to) : cur;
    if (from > to) [from, to] = [to, from];
    if (to > cur) to = cur;
    if (from > to) from = to;
    if (A.monthsBetween(from, to) >= MAX_RANGE_MONTHS) from = A.addMonths(to, -(MAX_RANGE_MONTHS - 1));
    return { from, to };
  }
  return { from: A.addMonths(cur, -5), to: cur };
}

/**
 * La misma forma que agency_reports(p_from, p_to) (docs/DATA-MODEL.md → «Reportes»), a partir de una base como la de la demo.
 * Montos en centavos de `currency` (moneda de reporte), minutos enteros, porcentajes 0–100 con un decimal (null si no hay base). Sin clientes internos.
 *
 *  * months: por mes, ingreso/costo/margen (profitability), MRR y sus movimientos (mrr, mrrMovements), churn, horas en proyectos de clientes
 *    y realización (ingreso ÷ valor estándar de esas horas). Σ movimientos = MRR(m) − MRR(m−1) exacto: los dos lados convierten cada mes
 *    con la cotización del cierre de ese mes, así que la variación del tipo de cambio de un retainer en ARS aparece como expansión/contracción.
 *  * clients: ingreso, margen y sobreservicio del rango; LTV = Σ margen desde started_on hasta hoy; months_active = meses desde started_on hasta
 *    churned_on (u hoy); avg_mrr = Σ MRR de esos meses ÷ months_active.
 *  * members: horas de todo (incluidas las internas), costo, valor estándar de las horas facturables y `realized_cents` (campo extra, pedido en
 *    el reporte para el contrato): el ingreso de cada proyecto y mes repartido entre quienes cargaron horas facturables según su valor estándar
 *    (realización por persona = realized ÷ billable_value).
 *    El mes en curso trae además `in_progress`, `revenue_to_date_cents`, `margin_to_date_cents` y `margin_to_date_pct` (A.profitabilityToDate: el fee fijo se
 *    prorratea por la fracción de mes transcurrida). En un mes cerrado valen lo mismo que revenue/margin.
 *  * pipeline: pipelineStats con ganados/perdidos cerrados dentro del rango (los archivados cuentan). Mensual y puntual SEPARADOS:
 *    open_/weighted_/won_ × monthly_cents|one_off_cents.
 */
export function buildAgencyReports(data, from, to, { today, base = 'ARS', currency = 'USD' } = {}) {
  from = A.periodOf(from); to = A.periodOf(to); if (from > to) [from, to] = [to, from];
  const periods = A.periodsBetween(from, to), inRange = new Set(periods), nowPeriod = A.periodOf(today);
  const rates = data.fx_rate || [], fees = data.project_fee || [], entries = data.time_entry || [], expenses = data.expense || [];
  const allClients = data.clients || [], internal = new Set(allClients.filter(c => c.is_internal).map(c => c.id));
  const clients = allClients.filter(c => !internal.has(c.id));
  const projects = (data.projects || []).filter(p => !internal.has(p.client_id));
  const projectIds = new Set(projects.map(p => p.id));
  const clientEntries = entries.filter(e => projectIds.has(e.project_id));
  const entriesOf = new Map(); for (const e of clientEntries) { if (!entriesOf.has(e.project_id)) entriesOf.set(e.project_id, []); entriesOf.get(e.project_id).push(e); }
  const ctx = { rates, base, fees, entries: clientEntries, expenses, today };
  const mctx = { rates, base, fees, today };
  let missing_fx = false;
  const flag = r => { if (r?.missing_fx) missing_fx = true; return r; };
  const conv = (cents, cur, date) => { const v = A.convert(cents, cur || base, currency, { rates, date, base }); if (v == null) { missing_fx = true; return 0; } return v; };
  const standardOf = e => conv(Math.round(e.minutes * (Number(e.bill_rate_cents) || 0) / 60), e.rate_currency, e.date);

  // ---- por mes
  const months = periods.map(period => {
    const pr = flag(A.profitabilityToDate(projects, period, currency, ctx));
    const now = flag(A.mrr(projects, period, currency, mctx)); flag(A.mrr(projects, A.addMonths(period, -1), currency, mctx));
    const mv = A.mrrMovements(projects, period, currency, mctx);
    const ch = A.churn(clients, period);
    const mine = clientEntries.filter(e => A.periodOf(e.date) === period);
    for (const cur of new Set(mine.map(e => e.rate_currency || base))) if (A.convert(100, cur, currency, { rates, date: A.periodEnd(period), base }) == null) missing_fx = true;
    return {
      period, missing_rates: pr.missing_rates, revenue_cents: pr.revenue, cost_cents: pr.cost, margin_cents: pr.margin, margin_pct: r1(pr.margin_pct),
      in_progress: !!pr.in_progress, revenue_to_date_cents: pr.revenue_to_date, margin_to_date_cents: pr.margin_to_date, margin_to_date_pct: r1(pr.margin_to_date_pct),
      mrr_cents: now.mrr, mrr_new_cents: mv.new, mrr_expansion_cents: mv.expansion, mrr_contraction_cents: mv.contraction, mrr_churned_cents: mv.churned,
      clients_start: ch.at_start, clients_lost: ch.lost, churn_pct: ch.at_start ? r1(ch.churn_pct) : null,
      logged_minutes: A.sum(mine, e => e.minutes), billable_minutes: A.sum(mine.filter(e => e.billable !== false), e => e.minutes),
      realization_pct: r1(A.realization(pr.revenue, mine, currency, { rates, base })),
    };
  });

  // ---- por cliente
  const oosTasks = new Set((data.task || []).filter(t => t.out_of_scope).map(t => t.id));
  const clientRows = [];
  for (const c of clients) {
    const mine = projects.filter(p => p.client_id === c.id);
    const start = c.started_on ? A.periodOf(c.started_on) : null;
    if (start && start > to) continue;                              // todavía no era cliente
    if (c.churned_on && c.churned_on < from) continue;              // se fue antes del rango
    if (!start && !mine.length) continue;
    const endLife = A.periodOf(c.churned_on && c.churned_on < today ? c.churned_on : today);
    const life = start && start <= endLife ? A.periodsBetween(start, endLife) : [];
    const pr = flag(A.profitability(mine, periods, currency, ctx));
    const live = inRange.has(nowPeriod) ? A.profitabilityToDate(mine, nowPeriod, currency, ctx) : null;
    const deferred = live ? live.revenue - live.revenue_to_date : 0;
    const ltv = life.length ? flag(A.profitability(mine, life, currency, ctx)).margin : 0;
    const mrrSum = A.sum(life, p => A.mrrByClient(mine, p, currency, mctx).get(c.id) || 0);
    let over = 0;
    for (const p of mine.filter(x => x.kind === 'retainer')) for (const per of periods) {
      if (per > nowPeriod || !A.retainerRunsIn(p, per)) continue;
      over += A.overservice(p, per, entriesOf.get(p.id) || [], { today, fees });
    }
    const ids = new Set(mine.map(p => p.id));
    over += A.sum(clientEntries.filter(e => ids.has(e.project_id) && e.task_id && oosTasks.has(e.task_id) && inRange.has(A.periodOf(e.date))), e => e.minutes);
    clientRows.push({ client_id: c.id, name: c.name, status: c.status, started_on: c.started_on || null, months_active: life.length,
      revenue_cents: pr.revenue, margin_cents: pr.margin, margin_pct: r1(pr.margin_pct), ltv_cents: ltv,
      revenue_to_date_cents: pr.revenue - deferred, margin_to_date_cents: pr.margin - deferred,
      avg_mrr_cents: life.length ? Math.round(mrrSum / life.length) : 0, overservice_minutes: over });
  }
  clientRows.sort((a, b) => b.revenue_cents - a.revenue_cents || a.name.localeCompare(b.name, 'es'));

  // ---- por persona (todas las horas, también las internas)
  const rangeEntries = entries.filter(e => inRange.has(A.periodOf(e.date)));
  const realized = new Map();
  const byProjMonth = new Map();
  for (const e of rangeEntries) {
    if (!projectIds.has(e.project_id) || e.billable === false) continue;   // misma base que billable_value_cents
    const k = e.project_id + '|' + A.periodOf(e.date);
    if (!byProjMonth.has(k)) byProjMonth.set(k, new Map());
    const g = byProjMonth.get(k); g.set(e.member_id, (g.get(e.member_id) || 0) + standardOf(e));
  }
  const projById = new Map(projects.map(p => [p.id, p]));
  for (const [k, g] of byProjMonth) {
    const [pid, per] = k.split('|'), p = projById.get(pid), S = A.sum([...g.values()]);
    if (!S) continue;
    const rev = A.revenueFor(p, per, entriesOf.get(pid) || [], fees, today); if (!rev) continue;
    const R = conv(rev, p.currency, A.periodEnd(per));
    for (const [mid, s] of g) realized.set(mid, (realized.get(mid) || 0) + (R * s) / S);
  }
  const members = (data.members || []).map(m => {
    const mine = rangeEntries.filter(e => e.member_id === m.id); if (!mine.length) return null;
    const bill = mine.filter(e => e.billable !== false);
    return { member_id: m.id, name: m.name, logged_minutes: A.sum(mine, e => e.minutes), billable_minutes: A.sum(bill, e => e.minutes),
      cost_cents: A.sum(mine, e => conv(A.entryCost(e), e.rate_currency, e.date)), billable_value_cents: A.sum(bill, standardOf),
      realized_cents: Math.round(realized.get(m.id) || 0) };
  }).filter(Boolean).sort((a, b) => b.logged_minutes - a.logged_minutes || a.name.localeCompare(b.name, 'es'));

  // ---- comercial
  const ps = A.pipelineStats(data.deal || [], currency, { rates, base, from, to: A.periodEnd(to), today });
  if (ps.missing_fx) missing_fx = true;
  const pipeline = { open_count: ps.open_count, open_monthly_cents: ps.open_monthly_cents, open_one_off_cents: ps.open_one_off_cents,
    weighted_monthly_cents: ps.weighted_monthly_cents, weighted_one_off_cents: ps.weighted_one_off_cents, won_count: ps.won_count,
    won_monthly_cents: ps.won_monthly_cents, won_one_off_cents: ps.won_one_off_cents, lost_count: ps.lost_count, win_rate_pct: r1(ps.win_rate_pct),
    avg_days_to_close: ps.avg_days_to_close };

  return { currency, missing_fx, months, clients: clientRows, members, pipeline };
}

/** Motivo de pérdida normalizado a una clave de LABELS.lostReason («competencia: eligió X» → competencia). */
export function lostReasonKey(reason) {
  const s = String(reason || '').trim().toLowerCase(); if (!s) return 'otro';
  return Object.keys(LABELS.lostReason).sort((a, b) => b.length - a.length).find(k => s === k || s.startsWith(k)) || 'otro';
}

/**
 * Comercial por mes, motivo y origen (deals cerrados o creados en el rango), en `currency`.
 * Mensual y puntual nunca se suman: cada monto viene en dos campos (`_monthly_cents` y `_one_off_cents`, según `deal.value_kind`).
 * Devuelve { months: [{ period, won_count, won_monthly_cents, won_one_off_cents, lost_count, lost_monthly_cents, lost_one_off_cents }],
 *            reasons: [{ reason, count, monthly_cents, one_off_cents }],
 *            sources: [{ source, count, won_count, lost_count, won_monthly_cents, won_one_off_cents, win_rate_pct }], missing_fx }.
 */
export function dealBreakdowns(deals, from, to, currency, { rates = [], base = 'ARS', today } = {}) {
  const periods = A.periodsBetween(from, to), end = A.periodEnd(A.periodOf(to)), start = A.periodOf(from);
  let missing_fx = false;
  const conv = d => { const v = A.convert(Number(d.value_cents) || 0, d.currency, currency, { rates, date: today || end, base }); if (v == null) { missing_fx = true; return 0; } return v; };
  const inR = ts => { const d = dayOf(ts); return !!d && d >= start && d <= end; };
  const months = periods.map(period => ({ period, won_count: 0, won_monthly_cents: 0, won_one_off_cents: 0, lost_count: 0, lost_monthly_cents: 0, lost_one_off_cents: 0 }));
  const kind = d => (d.value_kind === 'one_off' ? 'one_off' : 'monthly');
  const mi = new Map(months.map(m => [m.period, m]));
  const reasons = new Map(), sources = new Map();
  for (const d of deals || []) {
    const won = d.stage === 'won' && inR(d.won_at), lost = d.stage === 'lost' && inR(d.lost_at);
    if (won) { const m = mi.get(A.periodOf(dayOf(d.won_at))); m.won_count++; m[`won_${kind(d)}_cents`] += conv(d); }
    if (lost) {
      const m = mi.get(A.periodOf(dayOf(d.lost_at))); m.lost_count++; m[`lost_${kind(d)}_cents`] += conv(d);
      const k = lostReasonKey(d.lost_reason), r = reasons.get(k) || { reason: k, count: 0, monthly_cents: 0, one_off_cents: 0 }; r.count++; r[kind(d) + '_cents'] += conv(d); reasons.set(k, r);
    }
    if (inR(d.created_at) || won || lost) {
      const k = d.source || 'other', s = sources.get(k) || { source: k, count: 0, won_count: 0, lost_count: 0, won_monthly_cents: 0, won_one_off_cents: 0, win_rate_pct: null };
      s.count++; if (won) { s.won_count++; s[`won_${kind(d)}_cents`] += conv(d); } if (lost) s.lost_count++;
      sources.set(k, s);
    }
  }
  for (const s of sources.values()) s.win_rate_pct = s.won_count + s.lost_count ? r1((s.won_count / (s.won_count + s.lost_count)) * 100) : null;
  return { months, reasons: [...reasons.values()].sort((a, b) => b.count - a.count || (b.monthly_cents + b.one_off_cents) - (a.monthly_cents + a.one_off_cents)),
    sources: [...sources.values()].sort((a, b) => b.count - a.count || b.won_count - a.won_count), missing_fx };
}

/**
 * Filas para un total que mezcla canales. Las conversiones y ventas del canal `web` (Google Analytics) son de todo el sitio e incluyen las que
 * ya cuenta cada canal: sumarlas las contaría dos veces y falsearía el CPA y el ROAS. Si hay otros canales, del sitio solo suman las sesiones.
 */
export const forTotal = rows => (rows.some(r => r.channel !== 'web') ? rows.map(r => (r.channel === 'web' ? { ...r, conversions: null, revenue_cents: null } : r)) : rows);

/**
 * KPIs de un cliente agrupados por mes (más reciente primero). Cada fila trae sus derivados (A.kpiDerived) en su moneda;
 * el total del mes (A.kpiSum) convierte la plata a `currency` (si falta una cotización, missing_fx y ese monto no se suma).
 * Devuelve { periods: [{ period, rows, total }], total, series: [{ period, ...total }] (ascendente), channels, missing_fx, mixed }.
 */
export function kpiReport(snaps, { currency, rates = [], base = 'ARS', from = '0000-01-01', to = '9999-12-01', channel = '' } = {}) {
  let missing_fx = false;
  const order = new Map(KPI_CHANNELS.map((c, i) => [c, i]));
  const all = (snaps || []).filter(k => k.period >= from && k.period <= to);
  const channels = KPI_CHANNELS.filter(c => all.some(k => k.channel === c));
  const list = all.filter(k => !channel || k.channel === channel);
  const mixed = new Set(list.map(k => k.currency)).size > 1 || list.some(k => k.currency !== currency);
  const money = (v, k) => {
    if (v == null) return null;
    if (k.currency === currency) return Number(v);
    const c = A.convert(Number(v), k.currency, currency, { rates, date: A.periodEnd(k.period), base });
    if (c == null) { missing_fx = true; return null; } return c;
  };
  const toCur = k => ({ ...k, spend_cents: money(k.spend_cents, k), revenue_cents: money(k.revenue_cents, k), currency });
  const totalOf = rows => { const s = A.kpiSum(forTotal(rows).map(toCur)); return { ...s, ...A.kpiDerived(s), currency }; };
  const byPeriod = new Map();
  for (const k of list) { if (!byPeriod.has(k.period)) byPeriod.set(k.period, []); byPeriod.get(k.period).push(k); }
  const periods = [...byPeriod.keys()].sort().reverse().map(period => {
    const rows = byPeriod.get(period).sort((a, b) => (order.get(a.channel) ?? 99) - (order.get(b.channel) ?? 99)).map(k => ({ ...k, ...A.kpiDerived(k) }));
    return { period, rows, total: totalOf(rows) };
  });
  const series = [...periods].reverse().map(p => ({ period: p.period, ...p.total }));
  return { periods, total: totalOf(list), series, channels, missing_fx, mixed };
}

/** Entero no negativo desde un input («12.500» o «12500»). '' → null. Devuelve NaN si no es válido. */
export function parseCount(v) {
  let s = String(v ?? '').trim(); if (!s) return null;
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  return /^\d+$/.test(s) ? Number(s) : NaN;
}
const COUNT_FIELDS = [['impressions', 'las impresiones'], ['clicks', 'los clics'], ['sessions', 'las sesiones'], ['leads', 'los leads'], ['conversions', 'las conversiones']];
const MONEY_FIELDS = [['spend', 'spend_cents', 'la inversión', 'La inversión no puede ser negativa.'], ['revenue', 'revenue_cents', 'las ventas atribuidas', 'Las ventas atribuidas no pueden ser negativas.']];
/**
 * Errores de un formulario de KPIs por campo: { client_id, month, channel, currency, spend, revenue, impressions, clicks, sessions, leads, conversions }
 * (solo los campos con error, en el orden en que se muestran). draft: { id?, client_id, month ('AAAA-MM'), channel, currency, spend, impressions, clicks, sessions, leads,
 * conversions, revenue, notes }. Además de formato y signo: clics ≤ impresiones y conversiones ≤ clics (si se cargaron los dos).
 */
export function kpiDraftErrors(d) {
  const e = {};
  if (!d.client_id) e.client_id = 'Elegí el cliente.';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(d.month || ''))) e.month = 'Elegí el mes.';
  if (!KPI_CHANNELS.includes(d.channel)) e.channel = 'Elegí el canal.';
  if (!/^[A-Z]{3}$/.test(String(d.currency || ''))) e.currency = 'Elegí la moneda.';
  const vals = {};
  for (const [k, col, name, negMsg] of MONEY_FIELDS) {
    const raw = String(d[k] ?? '').trim();
    if (!raw) { vals[col] = null; continue; }
    const c = A.toCents(raw);
    if (c == null) e[k] = `Revisá ${name}: tiene que ser un importe (por ejemplo 1.250,50).`;
    else if (c < 0) e[k] = negMsg;
    vals[col] = c;
  }
  for (const [k, name] of COUNT_FIELDS) {
    const n = parseCount(d[k]);
    if (Number.isNaN(n)) e[k] = `Revisá ${name}: tiene que ser un número entero, sin decimales ni signo.`;
    vals[k] = n;
  }
  if (!Object.keys(e).length && ['spend_cents', 'revenue_cents', 'impressions', 'clicks', 'sessions', 'leads', 'conversions'].every(k => vals[k] == null))
    e.spend = 'Cargá al menos un dato: inversión, impresiones, clics, sesiones, leads, conversiones o ventas.';
  if (vals.clicks != null && vals.impressions != null && !Number.isNaN(vals.clicks) && !Number.isNaN(vals.impressions) && vals.clicks > vals.impressions && !e.clicks)
    e.clicks = `Hay más clics (${vals.clicks.toLocaleString('es-AR')}) que impresiones (${vals.impressions.toLocaleString('es-AR')}): revisá los dos números.`;
  if (vals.conversions != null && vals.clicks != null && !Number.isNaN(vals.conversions) && !Number.isNaN(vals.clicks) && vals.conversions > vals.clicks && !e.conversions)
    e.conversions = `Hay más conversiones (${vals.conversions.toLocaleString('es-AR')}) que clics (${vals.clicks.toLocaleString('es-AR')}): revisá los dos números.`;
  const notes = String(d.notes ?? '').trim();
  if (notes.length > 500) e.notes = 'La nota es demasiado larga (máximo 500 caracteres).';
  return e;
}
/** Formulario → fila de kpi_snapshot. Devuelve { row } o { error, field } (texto y campo del primer problema). */
export function parseKpiDraft(d) {
  const errs = kpiDraftErrors(d), field = Object.keys(errs)[0];
  if (field) return { error: errs[field], field };
  const row = { client_id: d.client_id, period: d.month + '-01', channel: d.channel, currency: d.currency };
  for (const [k, col] of MONEY_FIELDS) { const raw = String(d[k] ?? '').trim(); row[col] = raw ? A.toCents(raw) : null; }
  for (const [k] of COUNT_FIELDS) row[k] = parseCount(d[k]);
  row.notes = String(d.notes ?? '').trim() || null;
  return { row };
}
/** Las mismas reglas que la base para una fila ya armada (la demo las aplica antes de guardar). null = válida. */
export function kpiRowError(r) {
  if (!r || !r.client_id || !/^\d{4}-\d{2}-01$/.test(String(r.period || ''))) return 'Elegí el cliente y el mes.';
  if (!KPI_CHANNELS.includes(r.channel)) return 'Canal desconocido.';
  for (const k of ['spend_cents', 'revenue_cents', 'impressions', 'clicks', 'sessions', 'leads', 'conversions'])
    if (r[k] != null && (!Number.isInteger(r[k]) || r[k] < 0)) return 'Los valores tienen que ser números enteros no negativos.';
  return null;
}

/** Conectores que escriben KPIs solos (kpi_snapshot.source). Lo que no está acá (o no tiene source) es carga manual. */
export const KPI_SOURCES = { search_console: 'Search Console', ga4: 'Google Analytics', google_ads: 'Google Ads', meta_ads: 'Meta Ads' };
/** Origen de una fila sincronizada: { source, label, synced_at } o null si se cargó a mano. */
export function kpiOrigin(k) {
  const label = k ? KPI_SOURCES[k.source] : null;
  return label ? { source: k.source, label, synced_at: k.synced_at || null } : null;
}
/** Columnas opcionales de la tabla de KPIs que tienen algún dato en esas filas (con sus derivados); las vacías se ocultan. */
export function kpiColumns(rows) {
  const has = f => (rows || []).some(r => r[f] != null);
  return { impressions: has('impressions'), clicks: has('clicks'), ctr: has('ctr_pct'), cpc: has('cpc_cents'), sessions: has('sessions'), leads: has('leads'), cpl: has('cpl_cents'),
    conversions: has('conversions'), cpa: has('cpa_cents'), revenue: has('revenue_cents'), roas: has('roas') };
}
/** Resumen del total de un mes: «$ 500 mil invertidos · 12.000 sesiones · 80 leads · 12 conversiones · ROAS 3,20×» (solo lo que tiene dato). `f`: { money, num, roas }. */
export function kpiTotalText(t, f) {
  return [t.spend_cents != null ? f.money(t.spend_cents) + ' invertidos' : '', t.sessions != null ? f.num(t.sessions) + ' sesiones' : '', t.leads != null ? f.num(t.leads) + ' leads' : '',
    t.conversions != null ? f.num(t.conversions) + ' conversiones' : '', t.roas != null ? 'ROAS ' + f.roas(t.roas) : ''].filter(Boolean).join('\u00a0· ');
}
/** La base todavía no tiene una columna que se pidió (42703) o que se quiso escribir (PGRST204): falta aplicar una migración. */
export const isMissingColumn = e => ['42703', 'PGRST204'].includes(e?.code);
/** CSV de KPIs: { header, rows } a partir de las filas del reporte (con sus derivados). `channelLabel`: texto del canal. */
export function kpiCsv(rows, { channelLabel = c => c } = {}) {
  const header = ['Mes', 'Canal', 'Moneda', 'Inversión', 'Impresiones', 'Clics', 'Sesiones', 'Leads', 'Conversiones', 'Ventas atribuidas', 'CTR %', 'CPC', 'CPL', 'CPA', 'ROAS', 'Nota'];
  return { header, rows: (rows || []).map(k => [k.period.slice(0, 7), channelLabel(k.channel), k.currency, csvMoney(k.spend_cents), k.impressions ?? '', k.clicks ?? '', k.sessions ?? '', k.leads ?? '',
    k.conversions ?? '', csvMoney(k.revenue_cents), csvNum(k.ctr_pct, 2), csvMoney(k.cpc_cents), csvMoney(k.cpl_cents), csvMoney(k.cpa_cents), csvNum(k.roas, 2), k.notes || '']) };
}

/** Centavos → «1234,56» (sin separador de miles: planillas). */
export const csvMoney = c => (c == null ? '' : (Math.round(Number(c)) / 100).toFixed(2).replace('.', ','));
export const csvNum = (v, d = 1) => (v == null || !Number.isFinite(Number(v)) ? '' : String(Math.round(Number(v) * 10 ** d) / 10 ** d).replace('.', ','));
export const csvHours = m => csvNum((Number(m) || 0) / 60, 2);

/** Ordena filas por una clave (null siempre al final). dir 1 asc, -1 desc. */
export function sortBy(rows, key, dir = -1) {
  return [...rows].sort((a, b) => {
    const x = a[key], y = b[key];
    if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
    return (typeof x === 'string' ? x.localeCompare(y, 'es') : x - y) * dir;
  });
}

/**
 * Pestañas que se ofrecen según permisos y módulos (en orden). Sin el módulo Horas no hay «Equipo»: todo lo que muestra
 * (horas cargadas, facturable de lo cargado, realización) sale de las horas.
 */
export function reportTabIds({ fin = false, sales = false, kpi = false, hours = true } = {}) {
  return [fin && 'revenue', fin && 'clients', fin && hours && 'team', fin && sales && 'sales', kpi && 'kpis'].filter(Boolean);
}
/** CSV de «Rentabilidad por cliente»: { header, rows }. Sin el módulo Horas no lleva la columna de sobreservicio. `statusLabel`: texto del estado del cliente. */
export function clientsCsv(rows, currency, { hours = true, statusLabel = s => s } = {}) {
  const header = ['Cliente', 'Estado', 'Desde', 'Meses activo', `Ingresos (${currency})`, 'Margen', 'Margen %', 'LTV', 'MRR promedio', ...(hours ? ['Sobreservicio (h)'] : [])];
  return { header, rows: (rows || []).map(r => [r.name, statusLabel(r.status), r.started_on || '', r.months_active, csvMoney(r.revenue_cents), csvMoney(r.margin_cents), csvNum(r.margin_pct),
    csvMoney(r.ltv_cents), csvMoney(r.avg_mrr_cents), ...(hours ? [csvHours(r.overservice_minutes)] : [])]) };
}

// ================================================================ datos
const reportCurrency = () => cfg.REPORT_CURRENCY || demoDb.settings.report_currency || 'USD';
const KPI_COLS_BASE = 'id, client_id, period, channel, spend_cents, currency, impressions, clicks, leads, conversions, revenue_cents, notes, created_at';
const KPI_COLS = KPI_COLS_BASE + ', sessions, source, synced_at';
/** Columnas que se piden: las completas hasta que la base diga que le faltan (migraciones de Search Console / GA4 sin aplicar); desde ahí, las de antes. */
let kpiCols = KPI_COLS;
/** Corre una consulta de kpi_snapshot con las columnas vigentes; si la base no tiene las nuevas, reintenta con las de antes (Reportes sigue andando como hasta ahora). */
async function kpiQuery(run) {
  try { return check(await run(kpiCols)); }
  catch (e) { if (kpiCols === KPI_COLS_BASE || !isMissingColumn(e)) throw e; kpiCols = KPI_COLS_BASE; return check(await run(kpiCols)); }
}
const noSessionsMsg = 'Todavía no se pueden guardar sesiones: falta actualizar la base de datos (migración de Google Analytics). Borrá ese dato o avisale a quien administra Growthfy.';
const dupMsg = 'Ya hay KPIs de ese canal para ese mes. Editá ese registro en lugar de crear otro.';

const realApi = {
  async reports(from, to) { return check(await db.rpc('agency_reports', { p_from: from, p_to: to })); },
  async deals() {
    return check(await db.from('deal').select('id, stage, source, value_cents, currency, value_kind, probability, lost_reason, won_at, lost_at, created_at, archived_at')
      .eq('tenant_id', tid()).limit(5000)) || [];
  },
  async rates() { return check(await db.from('fx_rate').select('currency, on_date, rate').eq('tenant_id', tid()).order('on_date')) || []; },
  async kpiClients() {
    return check(await db.from('client').select('id, name, currency, status, is_internal, archived_at').eq('tenant_id', tid()).eq('is_internal', false).is('archived_at', null).order('name')) || [];
  },
  async kpis(clientId) { return (await kpiQuery(cols => db.from('kpi_snapshot').select(cols).eq('tenant_id', tid()).eq('client_id', clientId).order('period', { ascending: false }))) || []; },
  // El origen no se manda: el trigger de la base deja `source = 'manual'` y `synced_at = null` en todo lo que escribe una persona.
  async saveKpi(row) {
    const { id, ...rest } = row;
    const write = async (cols) => {
      const body = { ...rest };
      if (cols === KPI_COLS_BASE) { if (body.sessions != null) { const x = new Error(noSessionsMsg); x.code = 'PGRST204'; throw x; } delete body.sessions; }   // base sin la columna
      if (id) return db.from('kpi_snapshot').update(body).eq('id', id).eq('tenant_id', tid()).select(cols).single();
      return db.from('kpi_snapshot').upsert({ ...body, tenant_id: tid() }, { onConflict: 'client_id,period,channel' }).select(cols).single();
    };
    try { return await kpiQuery(write); }
    catch (e) { if (e?.code === '23505') { const x = new Error(dupMsg); x.code = '23505'; throw x; } throw e; }
  },
  async deleteKpi(id) { check(await db.from('kpi_snapshot').delete().eq('id', id).eq('tenant_id', tid())); },
};

const demoApi = {
  async reports(from, to) {
    await delay(); requirePerm('finanzas:view', 'No tenés permiso para ver los reportes financieros.');
    const s = demoDb.settings;
    return clone(buildAgencyReports(demoDb, from, to, { today: demoToday(), base: s.currency, currency: reportCurrency() }));
  },
  async deals() { await delay(120); requirePerm('crm:view', 'No tenés permiso para ver las oportunidades.'); return table('deal').list(); },
  async rates() { await delay(60); return table('fx_rate').list(); },
  async kpiClients() {
    await delay(120); requirePerm('clientes:view', 'No tenés permiso para ver los clientes.');
    return table('client').list(c => !c.is_internal && !c.archived_at).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  },
  async kpis(clientId) {
    await delay(); requirePerm('reportes:view', 'No tenés permiso para ver los KPIs.');
    return table('kpi_snapshot').list(k => k.client_id === clientId).sort((a, b) => b.period.localeCompare(a.period));
  },
  async saveKpi(row) {
    await delay(); requirePerm('clientes:manage', 'No tenés permiso para cargar KPIs.');
    const err = kpiRowError(row); if (err) fail(err);
    const cl = table('client').get(row.client_id); if (!cl || cl.is_internal) fail('No existe o no tenés acceso.', 'P0002');
    const { id, ...rest } = row, t = table('kpi_snapshot');
    const same = t.find(k => k.client_id === rest.client_id && k.period === rest.period && k.channel === rest.channel);
    const manual = { ...rest, source: 'manual', synced_at: null };   // como el trigger de la base: lo que guarda una persona es manual y la sincronización ya no lo toca
    if (id) { if (same && same.id !== id) fail(dupMsg, '23505'); return t.update(id, manual); }
    return same ? t.update(same.id, manual) : t.insert(rest);   // upsert por (client_id, period, channel)
  },
  async deleteKpi(id) { await delay(); requirePerm('clientes:manage', 'No tenés permiso para borrar KPIs.'); table('kpi_snapshot').remove(id); },
};
const api = () => (demo ? demoApi : realApi);

// ================================================================ vista
const fmtMonth = (period, opts) => { try { return new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { timeZone: 'UTC', ...opts }).format(A.dayNum(period) * 864e5).replace(/\./g, ''); } catch (_) { return period.slice(0, 7); } };
const C = { mrr: 'var(--viz-c1)', new: 'var(--viz-c3)', exp: 'var(--viz-c1)', con: 'var(--viz-c5)', churn: 'var(--viz-c8)', rev: 'var(--viz-c1)', cost: 'var(--viz-c2)',
  margin: 'var(--viz-ink)', pct: 'var(--viz-c3)', won: 'var(--viz-c3)', lost: 'var(--viz-c8)', leads: 'var(--viz-c7)', conv: 'var(--viz-c3)', spend: 'var(--viz-c1)', roas: 'var(--viz-c2)' };
const TABS = [
  { id: 'revenue', label: 'Ingresos y MRR', icon: 'trending-up' }, { id: 'clients', label: 'Clientes', icon: 'building' },
  { id: 'team', label: 'Equipo', icon: 'users' }, { id: 'sales', label: 'Comercial', icon: 'funnel' }, { id: 'kpis', label: 'KPIs de performance', icon: 'target' },
];
const PRESETS = [{ id: '6m', label: '6 meses' }, { id: '12m', label: '12 meses' }, { id: 'ytd', label: 'Este año' }, { id: 'custom', label: 'Personalizado' }];
const HINTS = {
  movements: 'Por cliente, contra el mes anterior: nuevo (no tenía MRR), expansión (subió), contracción (bajó sin llegar a 0) y churned (pasó a 0).',
  realization: 'Ingreso reconocido ÷ valor estándar de las horas (horas × tarifa de referencia). Menos de 100 % = se trabajó más de lo que se cobró.',
  ltv: 'Margen acumulado del cliente desde que empezó (histórico, no proyectado).',
  overservice: 'Horas cargadas por encima de las disponibles del proyecto mensual en cada mes, más las horas de tareas marcadas fuera de alcance.',
};

/** Columnas apiladas divergentes (los movimientos de MRR suman hacia arriba y restan hacia abajo), con línea opcional. Mismo estilo que js/charts.js. */
function stackColumns(el, spec) {
  el._spec = spec; el.classList.add('viz');
  if (!el._ro) { el._ro = new ResizeObserver(() => { const w = Math.round(el.clientWidth); if (w && w !== el._w) { el._w = w; drawStackCols(el, el._spec); } }); el._ro.observe(el); }
  el._w = Math.round(el.clientWidth) || 640;
  drawStackCols(el, spec);
  if (viz.dataChanged(el, spec)) viz.enterChart(el);   // entrada como en js/charts.js: solo con datos nuevos
}
function drawStackCols(el, spec) {
  const NS = 'http://www.w3.org/2000/svg', W = el._w, H = spec.height || 260, compact = W < 560, m = { t: 16, r: compact ? 8 : 16, b: 30, l: compact ? 56 : 72 };   // mismo margen que viz.columns: el par «MRR por mes» queda con la grilla a la misma altura
  const node = (tag, attrs, parent) => { const x = document.createElementNS(NS, tag); for (const k in attrs) if (attrs[k] != null) x.setAttribute(k, (k === 'width' || k === 'height') && typeof attrs[k] === 'number' ? Math.max(0, attrs[k]) : attrs[k]); parent?.appendChild(x); return x; };
  el.replaceChildren(); el.style.position = 'relative';
  const n = spec.cats.length; if (!n) { el.innerHTML = '<p class="viz-empty">Sin datos para graficar.</p>'; return; }
  const up = spec.cats.map((_, i) => A.sum(spec.pos, s => Math.max(0, s.values[i] || 0))), down = spec.cats.map((_, i) => A.sum(spec.neg, s => Math.max(0, s.values[i] || 0)));
  const lv = (spec.line?.values || []).filter(Number.isFinite);
  const yt = viz.niceTicks(Math.min(0, ...down.map(v => -v), ...lv), Math.max(0, ...up, ...lv), 5), t0 = yt[0], t1 = yt[yt.length - 1];
  const Y = v => m.t + ((t1 - v) / (t1 - t0 || 1)) * (H - m.t - m.b), band = (W - m.l - m.r) / n, bw = Math.max(2, Math.min(44, band * 0.62));
  const legend = [...spec.pos, ...spec.neg, ...(spec.line ? [{ ...spec.line, line: true }] : [])];
  el.insertAdjacentHTML('beforeend', viz.legendHtml(legend));
  const s = node('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': spec.title }); el.appendChild(s);
  const hl = node('rect', { y: m.t, height: H - m.t - m.b, width: band, class: 'viz-col-hl', visibility: 'hidden' }, s);
  for (const v of yt) {
    const y = Y(v); node('line', { x1: m.l, x2: W - m.r, y1: y, y2: y, class: v === 0 ? 'viz-zero' : 'viz-grid' }, s);
    const t = node('text', { x: m.l - 8, y: y + 4, class: 'viz-axis', 'text-anchor': 'end' }, s); t.textContent = spec.fmt(v);
  }
  const every = Math.max(1, Math.ceil(n / Math.floor((W - m.l - m.r) / (spec.labelWidth || 44))));
  spec.cats.forEach((c, i) => {
    const x = m.l + i * band + (band - bw) / 2;
    const stack = (series, sign) => {
      let acc = 0;
      for (const sr of series) {
        const v = Math.max(0, sr.values[i] || 0); if (!v) continue;
        const a = Y(sign * acc), b = Y(sign * (acc + v)); acc += v;
        const y = Math.min(a, b), h = Math.max(2, Math.abs(b - a) - 1);   // alto mínimo 2 px: un movimiento chico no desaparece
        viz.bar(node('rect', { x, y: sign > 0 ? y : y + 1, width: bw, height: h, rx: Math.min(2, h / 2), style: `fill:${sr.color}` }, s), i, 'y', 0, Y(0));
      }
    };
    stack(spec.pos, 1); stack(spec.neg, -1);
    if (i % every === 0) { const t = node('text', { x: m.l + i * band + band / 2, y: H - m.b + 18, class: 'viz-axis', 'text-anchor': 'middle' }, s); t.textContent = c; }
  });
  if (spec.line) {
    const pts = spec.line.values.map((v, i) => [m.l + i * band + band / 2, Y(v || 0)]);
    node('path', { d: 'M' + pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join('L'), class: 'viz-line', style: `stroke:${spec.line.color};stroke-width:1.5px` }, s);
    pts.forEach(p => node('circle', { cx: p[0], cy: p[1], r: 3, class: 'viz-pt' }, s));   // relleno y trazo: ui/modules/reports.css (.rp .viz-pt)
  }
  let tip = el.querySelector(':scope > .viz-tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'viz-tip'; tip.setAttribute('role', 'status'); el.appendChild(tip); }
  tip.hidden = true;
  const hit = node('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, class: 'viz-hit' }, s);
  const move = ev => {
    const r = s.getBoundingClientRect(), px = (ev.clientX - r.left) * (W / r.width), i = Math.max(0, Math.min(n - 1, Math.floor((px - m.l) / band)));
    hl.setAttribute('x', m.l + i * band); hl.setAttribute('visibility', 'visible');
    tip.innerHTML = spec.tip(i); tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight, cx = (m.l + i * band + band / 2) * (r.width / W);
    let left = cx + 14; if (left + w > el.clientWidth - 4) left = cx - w - 14;
    tip.style.left = Math.max(4, left) + 'px'; tip.style.top = Math.max(4, Math.min(el.clientHeight - h - 4, ev.clientY - r.top - h / 2)) + 'px';
  };
  hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { tip.hidden = true; hl.setAttribute('visibility', 'hidden'); });
}

/**
 * Marca las columnas de los meses en curso con trama rayada y borde punteado (provisorias, no comparables con las de meses cerrados).
 * Se vuelve a aplicar sola cuando el gráfico se redibuja (cambio de tamaño). `idxs`: posiciones de esos meses en el eje.
 */
function hatchMonths(el, idxs, n) {
  el._hatch = { idxs, n };
  if (!el._hatchObs) { el._hatchObs = new MutationObserver(() => applyHatch(el)); el._hatchObs.observe(el, { childList: true }); }
  applyHatch(el);
}
function applyHatch(el) {
  const h = el._hatch, s = el.querySelector(':scope > svg'); if (!h || !s || s.dataset.hatched || !h.idxs.length) return;
  s.dataset.hatched = '1';
  const NS = 'http://www.w3.org/2000/svg', W = el._w || el.clientWidth, compact = W < 560, ml = compact ? 56 : 72, mr = compact ? 8 : 16, band = (W - ml - mr) / h.n;
  const defs = document.createElementNS(NS, 'defs'); s.prepend(defs);
  const made = new Map(), uid = Math.random().toString(36).slice(2, 7);
  for (const p of s.querySelectorAll('path, rect[style]')) {   // path: viz.columns · rect: stackColumns
    if (p.classList.contains('viz-line')) continue;
    const x = p.tagName === 'rect' ? parseFloat(p.getAttribute('x')) : parseFloat(String(p.getAttribute('d')).slice(1)), i = Math.floor((x - ml) / band);
    if (!h.idxs.includes(i)) continue;
    const color = p.style.fill; if (!color) continue;
    if (!made.has(color)) {
      const id = `rp-hatch-${uid}-${made.size}`; made.set(color, id);
      const pat = document.createElementNS(NS, 'pattern'); pat.setAttribute('id', id); pat.setAttribute('width', 6); pat.setAttribute('height', 6);
      pat.setAttribute('patternUnits', 'userSpaceOnUse'); pat.setAttribute('patternTransform', 'rotate(45)');
      pat.innerHTML = `<rect class="rp-hatch-bg" width="6" height="6" fill-opacity=".14" style="fill:${color}"/><rect width="2.4" height="6" fill-opacity=".75" style="fill:${color}"/>`;   // fondo más denso en oscuro: ui/modules/reports.css
      defs.appendChild(pat);
    }
    p.style.fill = `url(#${made.get(color)})`; p.style.stroke = color; p.style.strokeWidth = '1px'; p.style.strokeDasharray = '3 2';
  }
}

function emptyDraft(clientId, currency, today) {
  return { id: null, client_id: clientId, month: A.addMonths(A.periodOf(today), -1).slice(0, 7), channel: 'meta', currency: currency || cfg.CURRENCY || 'ARS',
    spend: '', impressions: '', clicks: '', sessions: '', leads: '', conversions: '', revenue: '', notes: '' };
}

function reportsPage() {
  return {
    ...helpers, LABELS, CURRENCIES, KPI_CHANNELS, PRESETS, hints: HINTS,
    loaded: false, gen: 0, dealGen: 0, kpiGen: 0,
    tab: (() => { try { return localStorage.getItem('gf.reports.tab') || 'revenue'; } catch (_) { return 'revenue'; } })(),
    preset: '6m', custom: { from: '', to: '' },
    rep: { loading: false, error: '', data: null },
    deals: { loading: false, error: '', rows: [] },
    kpi: { clients: [], client_id: '', rows: [], rates: [], loading: false, clientsLoading: false, error: '', channel: '' },
    sortC: { key: 'revenue_cents', dir: -1 }, sortM: { key: 'logged_minutes', dir: -1 },
    draft: null, snap: '', tried: false, busy: false, formError: '', toDelete: null,

    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'reports' && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => { this.loaded = false; this.rep.data = null; this.deals.rows = []; this.kpi.clients = []; this.kpi.rows = []; this.kpi.client_id = ''; maybeLoad(); });
      let t = null;
      const FIN = ['time_entry', 'project', 'project_fee', 'expense', 'client', 'fx_rate', 'deal', 'task', 'member'];
      window.addEventListener('gf:data-changed', e => {
        const tb = e.detail?.table;
        clearTimeout(t);
        t = setTimeout(() => {
          if (app().view !== 'app' || app().page !== 'reports') { this.loaded = false; return; }
          if (tb === 'kpi_snapshot') return this.loadKpis(true);
          if (!tb || FIN.includes(tb)) { this.loadReports(true); this.loadDeals(true); if (tb === 'client') this.loadKpiClients(true); }
        }, 400);
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'reports' && this.loaded) { this.loadReports(true); this.loadDeals(true); } });   // refresco automático del shell
      maybeLoad();
    },

    // ---- permisos, pestañas y rango
    can(p) { return app().has(p); },
    get canFin() { return this.can('finanzas:view'); },
    get canSales() { return this.canFin && this.can('crm:view'); },
    get canKpi() { return this.can('reportes:view'); },
    get canKpiManage() { return this.can('clientes:manage'); },
    /** Módulo Horas encendido. Apagado: no se ofrece «Equipo» ni el sobreservicio, y los textos de costo no hablan de horas. */
    get hoursOn() { void app().settings; return app().hoursOn; },   // lee settings para que la vista se entere cuando se prende o apaga el módulo
    get tabs() {
      const ids = reportTabIds({ fin: this.canFin, sales: this.canSales, kpi: this.canKpi, hours: this.hoursOn });
      return TABS.filter(t => ids.includes(t.id));
    },
    get activeTab() { const t = this.tabs; return t.some(x => x.id === this.tab) ? this.tab : t[0]?.id || ''; },
    setTab(id) {
      this.tab = id; try { localStorage.setItem('gf.reports.tab', id); } catch (_) {}
      if (id === 'kpis' && !this.kpi.clients.length && !this.kpi.clientsLoading) this.loadKpiClients();
    },
    onTabKey(e, i) {
      const ids = this.tabs.map(t => t.id), to = tabFromKey(e.key, ids, ids[i]); if (!to) return;
      e.preventDefault(); this.setTab(to);
      this.$nextTick(() => document.getElementById('rp-tab-' + to)?.focus());
    },
    get today() { return app().today; },
    get range() { return rangeFor(this.preset, this.today, this.custom); },
    get maxMonth() { return A.periodOf(this.today).slice(0, 7); },
    get rangeLabel() {
      const { from, to } = this.range, f = p => fmtMonth(p, { month: 'short', year: 'numeric' });
      return from === to ? cap(fmtMonth(from, { month: 'long', year: 'numeric' })) : cap(f(from)) + ' – ' + f(to);
    },
    setPreset(id) {
      if (id === 'custom' && !this.custom.from) { const r = this.range; this.custom = { from: r.from.slice(0, 7), to: r.to.slice(0, 7) }; }
      this.preset = id; this.reloadRange();
    },
    setCustom(k, v) { if (!/^\d{4}-\d{2}$/.test(v || '')) return; this.custom = { ...this.custom, [k]: v }; this.reloadRange(); },
    reloadRange() { this.loadReports(); },   // las oportunidades se traen todas: el rango se aplica en dealBreakdowns

    // ---- carga
    async load() {
      this.loaded = true;
      await Promise.all([this.loadReports(), this.loadDeals(), this.canKpi ? this.loadKpiClients() : null]);
    },
    async loadReports(soft = false) {
      if (!this.canFin) { this.rep.data = null; return; }
      const g = ++this.gen, { from, to } = this.range;
      Object.assign(this.rep, { loading: true, error: soft ? this.rep.error : '' });
      try {
        const d = await api().reports(from, to); if (g !== this.gen) return;
        this.rep.data = { ...d, _key: from + to }; this.rep.error = '';
      } catch (e) { if (g !== this.gen) return; this.rep.error = this.missingFeature(e, 'agency_reports') || this.msg(e); if (!soft) this.rep.data = null; }
      this.rep.loading = false;
    },
    async loadDeals(soft = false) {
      if (!this.canSales) { this.deals.rows = []; return; }
      const g = ++this.dealGen;
      Object.assign(this.deals, { loading: !soft || !this.deals.rows.length, error: '' });
      try {
        const [rows, rates] = await Promise.all([api().deals(), this.kpi.rates.length ? this.kpi.rates : api().rates()]); if (g !== this.dealGen) return;
        this.deals.rows = rows; this.kpi.rates = rates;
      } catch (e) { if (g === this.dealGen) this.deals.error = this.msg(e); }
      if (g === this.dealGen) this.deals.loading = false;
    },
    async loadKpiClients(soft = false) {
      if (!this.canKpi) return;
      this.kpi.clientsLoading = !soft;
      try {
        const [list, rates] = await Promise.all([api().kpiClients(), this.kpi.rates.length ? this.kpi.rates : api().rates()]);
        this.kpi.clients = list; this.kpi.rates = rates;
        if (!this.kpi.client_id || !list.some(c => c.id === this.kpi.client_id)) {
          const withData = demo ? list.find(c => demoDb.kpi_snapshot.some(k => k.client_id === c.id)) : null;
          this.kpi.client_id = (withData || list.find(c => c.status === 'active') || list[0])?.id || '';
        }
        await this.loadKpis(soft);
      } catch (e) { this.kpi.error = this.msg(e); }
      this.kpi.clientsLoading = false;
    },
    async loadKpis(soft = false) {
      const id = this.kpi.client_id; if (!id) { this.kpi.rows = []; return; }
      const g = ++this.kpiGen;
      Object.assign(this.kpi, { loading: !soft, error: '' });
      try { const rows = await api().kpis(id); if (g !== this.kpiGen) return; this.kpi.rows = rows; }
      catch (e) { if (g === this.kpiGen) { this.kpi.error = this.msg(e); this.kpi.rows = []; } }
      if (g === this.kpiGen) this.kpi.loading = false;
    },
    setKpiClient(id) { if (id === this.kpi.client_id) return; this.kpi.client_id = id; this.kpi.channel = ''; this.kpi.rows = []; this.loadKpis(); },
    retry() { this.load(); },

    // ---- formato
    get d() { return this.rep.data; },
    get missingRateText() { return A.missingRateText(this.months.flatMap(m => m.missing_rates || [])); },
    get cur() { return this.d?.currency || reportCurrency(); },
    get months() { return this.d?.months || []; },
    money(c, cur = this.cur) { return c == null ? '—' : this.fmtCentsShort(c, cur); },
    signed(c, cur = this.cur) { return c == null ? '—' : (c > 0 ? '+' : c < 0 ? '−' : '') + this.fmtCentsShort(Math.abs(c), cur); },
    /** Signo de una variación, aparte de la cifra (figParts lo deja junto a la moneda, en .cur): «+», «−» o nada. */
    sign(c) { return c > 0 ? '+' : c < 0 ? '−' : ''; },
    signed0(c) { return c != null && c < 0 ? this.signed(c) : this.money(c); },
    /** Realización fuera de lo razonable (< 20 % o > 200 %): casi siempre pocas horas facturables o tarifa de referencia desactualizada. Se muestra «revisar». */
    realOut(v) { return v != null && (v > 200 || v < 20); },
    realTip(v) { return 'Realización de ' + this.pctText(v, 0) + ': fuera de lo esperado (entre 20 % y 200 %). Revisá las horas facturables y la tarifa de referencia de la persona.'; },
    /** Mes anterior al primero del rango: el MRR «desde» es el de su cierre. */
    get prevPeriod() { return this.months.length ? A.addMonths(this.months[0].period, -1) : null; },
    /** Columnas del reporte de KPIs que tienen algún dato en el rango (las vacías se ocultan). */
    get kCols() { return kpiColumns(this.kr.periods.flatMap(p => p.rows)); },
    get kColspan() { return 2 + Object.values(this.kCols).filter(Boolean).length + (this.canKpiManage ? 1 : 0); },
    pctOr(v, max = 1) { return v == null ? '—' : this.pctText(v, max); },
    hrs(min) { return this.hoursText(min, 0); },
    hrs1(min) { return this.hoursText(min, min && Math.abs(min) < 600 ? 1 : 0); },
    mLabel(p) { return cap(fmtMonth(p, { month: 'short', year: '2-digit' })); },
    /** «noviembre 2026» en minúscula, para frases. */
    mName(p) { return fmtMonth(p, { month: 'long', year: 'numeric' }).replace(' de ', ' '); },
    mLong(p) { return cap(fmtMonth(p, { month: 'long', year: 'numeric' })); },
    /** «mayo» / «Mayo»: el mes solo, para pies cortos. */
    mMonth(p) { return fmtMonth(p, { month: 'long' }); },
    mMonthCap(p) { return cap(this.mMonth(p)); },
    /** «Nov 2026»: la columna Mes de la tabla, para que las 10 columnas entren a 1280. */
    mMed(p) { return cap(fmtMonth(p, { month: 'short', year: 'numeric' })); },
    cats(list, year = true) { return list.map((x, i) => fmtMonth(x.period, { month: 'short' }) + (year && x.period.endsWith('-01-01') && i > 0 ? ' ' + x.period.slice(2, 4) : '')); },
    /** Monto de eje: «US$ 8k», «US$ 0», «−US$ 1,2k» (la «k» pegada: la etiqueta no le gana en ancho a los meses). La moneda sale de fmtCentsShort (mismo espacio que en KPIs y tablas) y el signo es «−» pegado. */
    compact(v, cur = this.cur) {
      const [pre, , post] = this.figParts(this.fmtCentsShort(Math.abs(v), cur));
      let n; try { n = new Intl.NumberFormat(cfg.LOCALE || 'es-AR', { notation: 'compact', maximumFractionDigits: 1 }).format(Math.abs(v) / 100).replace(/\s*k$/i, 'k').replace(/\s+(\D+)$/, '\u00a0$1'); }
      catch (_) { return this.signed0(v); }
      return (v < 0 ? '−' : '') + pre + n + post;
    },
    tipRow(color, label, value) { return `<div><i style="background:${color}"></i>${esc(label)} <b>${esc(value)}</b></div>`; },
    curveX() { return { type: 'date', fmtMonth: (y, mo) => fmtMonth(`${y}-${String(mo + 1).padStart(2, '0')}-01`, { month: 'short' }) }; },

    // ---- Ingresos y MRR
    get totals() {
      const ms = this.months; if (!ms.length) return null;
      // El mes en curso entra «a la fecha» (el fee fijo prorrateado): con el mes entero parecería que el margen mejoró 20 puntos.
      const t = k => A.sum(ms, x => x[k]), cost = t('cost_cents');
      const revenue = A.sum(ms, x => (x.in_progress ? x.revenue_to_date_cents : x.revenue_cents)), revToDate = revenue, margin = A.sum(ms, x => (x.in_progress ? x.margin_to_date_cents : x.margin_cents));
      const first = ms[0], last = ms[ms.length - 1];
      const net = t('mrr_new_cents') + t('mrr_expansion_cents') - t('mrr_contraction_cents') - t('mrr_churned_cents');
      return { revenue, cost, margin, margin_pct: revToDate ? (margin / revToDate) * 100 : null, live: ms.some(x => x.in_progress), mrr_end: last.mrr_cents, mrr_start: first.mrr_cents - (first.mrr_new_cents + first.mrr_expansion_cents - first.mrr_contraction_cents - first.mrr_churned_cents),
        new: t('mrr_new_cents'), exp: t('mrr_expansion_cents'), con: t('mrr_contraction_cents'), churn: t('mrr_churned_cents'), net,
        logged: t('logged_minutes'), billable: t('billable_minutes'), lost: t('clients_lost') };
    },
    /** El mes en curso del rango (si lo hay): sus cifras son parciales. */
    get liveMonth() { return this.months.find(m => m.in_progress) || null; },
    /** Etiquetas del eje: el mes en curso lleva «*» (la nota de arriba del gráfico dice «* en curso»; «nov (en curso)» no entra en el eje). */
    catsLive(list) { return this.cats(list).map((c, i) => (list[i].in_progress ? c + '*' : c)); },
    get hasArsFx() { return this.cur !== (cfg.CURRENCY || 'ARS') && this.months.some(m => m.mrr_contraction_cents > 0); },
    drawMrr(el) {
      const s = this.months, cur = this.cur;
      viz.columns(el, {
        title: 'MRR por mes', height: 240, labelWidth: 40, legend: false, cats: this.catsLive(s),
        series: [{ name: 'MRR', color: C.mrr, values: s.map(x => x.mrr_cents) }], y: { fmt: v => this.compact(v, cur) },
        tip: i => { const x = s[i]; return `<strong>${esc(this.mLong(x.period))}${x.in_progress ? ' · en curso' : ''}</strong>${this.tipRow(C.mrr, 'MRR', this.money(x.mrr_cents))}`; },
      });
      hatchMonths(el, s.map((x, i) => (x.in_progress ? i : -1)).filter(i => i >= 0), s.length);
    },
    drawMovements(el) {
      const s = this.months;
      stackColumns(el, {
        title: 'Movimientos de MRR por mes', height: 240, labelWidth: 30, cats: this.catsLive(s), fmt: v => this.compact(v),
        pos: [{ name: 'Nuevo', color: C.new, values: s.map(x => x.mrr_new_cents) }, { name: 'Expansión', color: C.exp, values: s.map(x => x.mrr_expansion_cents) }],
        neg: [{ name: 'Contracción', color: C.con, values: s.map(x => x.mrr_contraction_cents) }, { name: 'Churned', color: C.churn, values: s.map(x => x.mrr_churned_cents) }],
        line: { name: 'Neto', color: C.margin, values: s.map(x => x.mrr_new_cents + x.mrr_expansion_cents - x.mrr_contraction_cents - x.mrr_churned_cents) },
        tip: i => {
          const x = s[i], net = x.mrr_new_cents + x.mrr_expansion_cents - x.mrr_contraction_cents - x.mrr_churned_cents;
          return `<strong>${esc(this.mLong(x.period))}</strong>${this.tipRow(C.new, 'Nuevo', this.signed(x.mrr_new_cents))}${this.tipRow(C.exp, 'Expansión', this.signed(x.mrr_expansion_cents))}`
            + `${this.tipRow(C.con, 'Contracción', this.signed(-x.mrr_contraction_cents))}${this.tipRow(C.churn, 'Churned', this.signed(-x.mrr_churned_cents))}<div class="sep">Neto <b>${esc(this.signed(net))}</b></div>`;
        },
      });
      hatchMonths(el, s.map((x, i) => (x.in_progress ? i : -1)).filter(i => i >= 0), s.length);
    },
    drawRevenue(el) {
      const s = this.months, cur = this.cur, rev = x => (x.in_progress ? x.revenue_to_date_cents : x.revenue_cents), mar = x => (x.in_progress ? x.margin_to_date_cents : x.margin_cents);
      viz.columns(el, {
        title: 'Ingresos y costo por mes', height: 240, labelWidth: 40, cats: this.catsLive(s), y: { fmt: v => this.compact(v, cur) },
        series: [{ name: 'Ingresos', color: C.rev, values: s.map(rev) }, { name: 'Costo', color: C.cost, values: s.map(x => x.cost_cents) }],
        line: { name: 'Margen', color: C.margin, values: s.map(mar) },
        tip: i => {
          const x = s[i], live = x.in_progress;
          return `<strong>${esc(this.mLong(x.period))}${live ? ' · en curso, a la fecha' : ''}</strong>${this.tipRow(C.rev, live ? 'Ingresos a la fecha' : 'Ingresos', this.money(rev(x)))}${this.tipRow(C.cost, 'Costo', this.money(x.cost_cents))}`
            + `<div class="sep">Margen${live ? ' a la fecha' : ''} <b>${esc(this.signed(mar(x)))}</b></div><div class="muted">Margen ${esc(this.pctOr(live ? x.margin_to_date_pct : x.margin_pct))}${live ? ' a la fecha' : ''}</div>`
            + (live ? `<div class="muted">Mes completo: ingresos ${esc(this.money(x.revenue_cents))}</div>` : '');
        },
      });
      hatchMonths(el, s.map((x, i) => (x.in_progress ? i : -1)).filter(i => i >= 0), s.length);
    },
    /** Margen % de los meses cerrados. El en curso no se grafica junto a ellos (no es comparable): se informa aparte, «a la fecha». */
    drawMarginPct(el) {
      const s = this.months.filter(x => x.margin_pct != null && !x.in_progress);
      // viz.columns con solo la línea: cada punto al centro de su mes y con marcador, y los mismos márgenes que «Ingresos, costo y margen» (ejes X a la misma altura)
      viz.columns(el, {
        title: 'Margen % por mes (meses cerrados)', height: 240, labelWidth: 40, legend: false, cats: this.cats(s), series: [], y: { fmt: v => this.num(v, 0) + '\u00a0%' },
        line: { name: 'Margen %', color: C.pct, values: s.map(x => x.margin_pct) },
        tip: i => { const x = s[i]; return `<strong>${esc(this.mLong(x.period))}</strong>${this.tipRow(C.pct, 'Margen', this.pctOr(x.margin_pct))}`; },
      });
    },

    // ---- Clientes
    get clientRows() {
      const rows = (this.d?.clients || []).map(r => {
        if (r.revenue_to_date_cents == null) return r;
        const revenue_cents = r.revenue_to_date_cents, margin_cents = r.margin_to_date_cents;
        return { ...r, revenue_cents, margin_cents, margin_pct: revenue_cents ? r1(margin_cents / revenue_cents * 100) : null };
      });
      const hours = this.hoursOn, maxOver = hours ? Math.max(0, ...rows.map(r => r.overservice_minutes || 0)) : 0;
      const key = !hours && this.sortC.key === 'overservice_minutes' ? 'revenue_cents' : this.sortC.key;   // sin Horas no hay sobreservicio por el que ordenar
      return sortBy(rows, key, this.sortC.dir).map(r => ({ ...r, topOver: maxOver > 0 && r.overservice_minutes === maxOver }));
    },
    get clientStats() {
      const rows = this.d?.clients || [], withLife = rows.filter(r => r.months_active > 0);
      const lost = A.sum(this.months, m => m.clients_lost), starts = this.months.filter(m => m.clients_start);
      return { count: rows.length, lost, churnAvg: starts.length ? A.sum(starts, m => m.churn_pct || 0) / starts.length : null,
        ltvAvg: withLife.length ? Math.round(A.sum(withLife, r => r.ltv_cents) / withLife.length) : null, over: A.sum(rows, r => r.overservice_minutes),
        top: rows.reduce((a, r) => (r.overservice_minutes > (a?.overservice_minutes || 0) ? r : a), null) };
    },
    sort(which, key) {
      const s = which === 'c' ? this.sortC : this.sortM;
      if (s.key === key) s.dir = -s.dir; else { s.key = key; s.dir = key === 'name' ? 1 : -1; }
    },
    setSort(which, v) { const [key, dir] = v.split(':'); Object.assign(which === 'c' ? this.sortC : this.sortM, { key, dir: Number(dir) }); },
    sortValue(which) { const s = which === 'c' ? this.sortC : this.sortM; return s.key + ':' + s.dir; },
    ariaSort(which, key) { const s = which === 'c' ? this.sortC : this.sortM; return s.key === key ? (s.dir > 0 ? 'ascending' : 'descending') : 'none'; },
    sortIcon(which, key) { const s = which === 'c' ? this.sortC : this.sortM; return s.key === key ? (s.dir > 0 ? '↑' : '↓') : ''; },
    canOpenModule(id) { const m = modules.find(x => x.id === id); return !!m && !m.soon && app().isEnabled(id) && (!m.permission || app().hasAny(...[].concat(m.permission))); },
    async openClient(id) { if (!this.canOpenModule('clients')) return; if (await app().go('clients')) instanceOf('clients')?.openClient?.(id); },
    statusVariant(s) { return s === 'churned' ? 'destructive' : s === 'active' ? 'secondary' : 'outline'; },
    drawChurn(el) {
      const s = this.months;
      viz.columns(el, {
        title: 'Clientes perdidos y churn por mes', height: 200, labelWidth: 40, cats: this.cats(s), y: { fmt: v => this.num(v, 0), integer: true },
        series: [{ name: 'Clientes perdidos', color: C.churn, values: s.map(x => x.clients_lost) }],
        tip: i => { const x = s[i]; return `<strong>${esc(this.mLong(x.period))}</strong>${this.tipRow(C.churn, 'Perdidos', String(x.clients_lost))}<div>Activos al inicio <b>${x.clients_start}</b></div><div class="sep">Churn <b>${esc(this.pctOr(x.churn_pct))}</b></div>`; },
      });
    },

    // ---- Equipo
    get memberRows() {
      const rows = (this.d?.members || []).map(r => ({ ...r, billable_pct: r.logged_minutes ? (r.billable_minutes / r.logged_minutes) * 100 : null,
        realization_pct: r.realized_cents != null && r.billable_value_cents ? (r.realized_cents / r.billable_value_cents) * 100 : null }));
      return sortBy(rows, this.sortM.key, this.sortM.dir);
    },
    get teamStats() {
      const rows = this.d?.members || [], logged = A.sum(rows, r => r.logged_minutes), billable = A.sum(rows, r => r.billable_minutes);
      // realización del período: Σ ingreso ÷ Σ valor estándar (cada mes: ingreso ÷ realización)
      let rev = 0, std = 0; for (const m of this.realMonths) if (m.realization_pct) { rev += m.revenue_cents; std += m.revenue_cents / (m.realization_pct / 100); }
      return { logged, billable, billable_pct: logged ? (billable / logged) * 100 : null, cost: A.sum(rows, r => r.cost_cents), value: A.sum(rows, r => r.billable_value_cents),
        realization: std ? (rev / std) * 100 : null };
    },
    /** Meses cerrados (el en curso infla la realización: el fee entero ya cuenta y las horas se siguen cargando), salvo que el rango sea solo este mes. */
    get realMonths() { const cur = A.periodOf(this.today), closed = this.months.filter(m => m.period < cur); return closed.length ? closed : this.months; },
    get realSkipsCurrent() { return this.realMonths.length < this.months.length; },
    drawRealization(el) {
      const s = this.realMonths.filter(x => x.realization_pct != null);
      viz.curve(el, {
        title: 'Realización por mes', height: 220, x: this.curveX(), y: { fmt: v => this.num(v, 0) + ' %' }, legend: false,
        series: [{ name: 'Realización', color: C.pct, points: s.map(x => [A.dayNum(x.period), x.realization_pct]) }, { name: '100 %', color: 'var(--viz-std)', dash: true, width: 1, points: s.map(x => [A.dayNum(x.period), 100]) }],
        tip: xv => { const x = s.find(m => A.dayNum(m.period) === xv); return x ? `<strong>${esc(this.mLong(x.period))}</strong>${this.tipRow(C.pct, 'Realización', this.pctOr(x.realization_pct))}<div>Horas en clientes <b>${esc(this.hrs(x.logged_minutes))}</b></div><div>Facturables <b>${esc(this.hrs(x.billable_minutes))}</b></div>` : ''; },
      });
    },

    // ---- Comercial
    get dealData() { const r = this.range; return dealBreakdowns(this.deals.rows, r.from, r.to, this.cur, { rates: this.kpi.rates, base: cfg.CURRENCY || 'ARS', today: this.today }); },
    get pipe() { return this.d?.pipeline || null; },
    /** Mensual y puntual, siempre dos cifras: «US$ 1.500/mes + US$ 900 por única vez». */
    kindMoney(monthly, oneOff) {
      const parts = [monthly ? this.money(monthly) + '/mes' : '', oneOff ? this.money(oneOff) + ' por única vez' : ''].filter(Boolean);
      return parts.length ? parts.join(' + ') : '—';
    },
    /** El período de los cierres (ganadas, perdidas y win rate), escrito al lado del número. */
    get closedRangeLabel() { return this.rangeLabel.toLowerCase().replace('–', 'a'); },
    drawWonLost(el) {
      const s = this.dealData.months;
      viz.columns(el, {
        title: 'Oportunidades ganadas y perdidas por mes', height: 220, labelWidth: 40, cats: this.cats(s), y: { fmt: v => this.num(v, 0), integer: true },
        series: [{ name: 'Ganadas', color: C.won, values: s.map(x => x.won_count) }, { name: 'Perdidas', color: C.lost, values: s.map(x => x.lost_count) }],
        tip: i => { const x = s[i]; return `<strong>${esc(this.mLong(x.period))}</strong>${this.tipRow(C.won, 'Ganadas', x.won_count + ' · ' + this.kindMoney(x.won_monthly_cents, x.won_one_off_cents))}${this.tipRow(C.lost, 'Perdidas', x.lost_count + ' · ' + this.kindMoney(x.lost_monthly_cents, x.lost_one_off_cents))}`; },
      });
    },
    drawReasons(el) {
      const rows = this.dealData.reasons;
      viz.hbars(el, { title: 'Motivos de pérdida', integer: true, pos: C.lost, neg: C.lost, fmt: v => (Number.isInteger(v) ? this.num(v, 0) : ''), rowH: 28,
        rows: rows.map(r => ({ label: this.lbl('lostReason', r.reason), value: r.count, r })),
        tip: x => `<strong>${esc(this.lbl('lostReason', x.r.reason))}</strong><div>Oportunidades <b>${x.r.count}</b></div><div>Valor <b>${esc(this.kindMoney(x.r.monthly_cents, x.r.one_off_cents))}</b></div>` });
    },
    drawSources(el) {
      const rows = this.dealData.sources;
      viz.hbars(el, { title: 'Origen de las oportunidades', integer: true, pos: C.mrr, neg: C.mrr, fmt: v => (Number.isInteger(v) ? this.num(v, 0) : ''), rowH: 28,
        rows: rows.map(r => ({ label: this.lbl('dealSource', r.source), value: r.count, r })),
        tip: x => `<strong>${esc(this.lbl('dealSource', x.r.source))}</strong><div>Oportunidades <b>${x.r.count}</b></div><div>Ganadas <b>${x.r.won_count} · ${esc(this.kindMoney(x.r.won_monthly_cents, x.r.won_one_off_cents))}</b></div><div>Perdidas <b>${x.r.lost_count}</b></div><div class="sep">Win rate <b>${esc(this.pctOr(x.r.win_rate_pct, 0))}</b></div>` });
    },

    // ---- KPIs de performance
    get kpiClient() { return this.kpi.clients.find(c => c.id === this.kpi.client_id) || null; },
    get kpiCur() { return this.kpiClient?.currency || cfg.CURRENCY || 'ARS'; },
    get kr() { const r = this.range; return kpiReport(this.kpi.rows, { currency: this.kpiCur, rates: this.kpi.rates, base: cfg.CURRENCY || 'ARS', from: r.from, to: r.to, channel: this.kpi.channel }); },
    kMoney(c, cur) { return c == null ? '—' : this.fmtCentsShort(c, cur || this.kpiCur); },
    kMoney2(c, cur) { return c == null ? '—' : this.fmtCents(Math.round(c), cur || this.kpiCur); },
    kNum(v) { return v == null ? '—' : this.num(v, 0); },
    kRoas(v) { return v == null ? '—' : this.num(v, 2) + '×'; },
    kTotalText(t) { return kpiTotalText(t, { money: c => this.kMoney(c), num: v => this.kNum(v), roas: v => this.kRoas(v) }); },
    /** Origen de una fila sincronizada (null si es manual) y su texto para title/aria: «Sincronizado desde Google Analytics · 12 nov · 10:30». */
    kOrigin(k) { return kpiOrigin(k); },
    kOriginTip(k) { const o = kpiOrigin(k); return o ? 'Sincronizado desde ' + o.label + (o.synced_at ? '. Última sincronización: ' + this.when(o.synced_at) : '') : ''; },
    drawKpiSpend(el) {
      const s = this.kr.series, cur = this.kpiCur;
      viz.columns(el, {
        title: 'Inversión por mes', height: 210, labelWidth: 34, cats: this.cats(s, false), y: { fmt: v => this.compact(v, cur) },
        series: [{ name: 'Inversión', color: C.spend, values: s.map(x => x.spend_cents || 0) }], line: s.some(x => x.revenue_cents) ? { name: 'Ventas atribuidas', color: C.roas, values: s.map(x => x.revenue_cents || 0) } : undefined,
        tip: i => { const x = s[i]; return `<strong>${esc(this.mLong(x.period))}</strong>${this.tipRow(C.spend, 'Inversión', this.kMoney(x.spend_cents, cur))}${x.revenue_cents != null ? this.tipRow(C.roas, 'Ventas', this.kMoney(x.revenue_cents, cur)) : ''}<div class="sep">ROAS <b>${esc(this.kRoas(x.roas))}</b></div>`; },
      });
    },
    drawKpiResults(el) {
      const s = this.kr.series, cur = this.kpiCur;
      viz.columns(el, {
        title: 'Leads y conversiones por mes', height: 210, labelWidth: 34, cats: this.cats(s, false), y: { fmt: v => this.num(v, 0), integer: true },
        series: [{ name: 'Leads', color: C.leads, values: s.map(x => x.leads || 0) }, { name: 'Conversiones', color: C.conv, values: s.map(x => x.conversions || 0) }],
        tip: i => { const x = s[i]; return `<strong>${esc(this.mLong(x.period))}</strong>${this.tipRow(C.leads, 'Leads', this.kNum(x.leads))}${this.tipRow(C.conv, 'Conversiones', this.kNum(x.conversions))}<div class="sep">CPL <b>${esc(this.kMoney2(x.cpl_cents, cur))}</b></div><div>CPA <b>${esc(this.kMoney2(x.cpa_cents, cur))}</b></div>`; },
      });
    },
    drawKpiRoas(el) {
      const s = this.kr.series.filter(x => x.roas != null);
      viz.curve(el, {
        title: 'ROAS por mes', height: 210, x: this.curveX(), y: { fmt: v => this.num(v, 1) + '×' }, legend: false,
        series: [{ name: 'ROAS', color: C.roas, points: s.map(x => [A.dayNum(x.period), x.roas]) }],
        tip: xv => { const x = s.find(m => A.dayNum(m.period) === xv); return x ? `<strong>${esc(this.mLong(x.period))}</strong>${this.tipRow(C.roas, 'ROAS', this.kRoas(x.roas))}` : ''; },
      });
    },
    get hasRoas() { return this.kr.series.some(x => x.roas != null); },
    get hasResults() { return this.kr.series.some(x => x.leads || x.conversions); },

    // ---- alta, edición y borrado de KPIs
    openKpis({ client_id } = {}) {
      if (!this.canKpi) return;
      if (app().page !== 'reports') { app().go('reports').then(ok => ok && this.openKpis({ client_id })); return; }
      this.setTab('kpis');
      if (client_id && client_id !== this.kpi.client_id) { this.kpi.client_id = client_id; this.kpi.channel = ''; this.kpi.rows = []; }
      if (!this.loaded) this.load(); else if (!this.kpi.clients.length) this.loadKpiClients(); else this.loadKpis();
    },
    /** Abre Comercial (lo usa «Ver en Reportes» de Oportunidades). */
    openSales() { if (this.canSales) this.setTab('sales'); },
    openKpiCreate() {
      if (!this.canKpiManage || !this.kpi.client_id) return;
      this.setTab('kpis');
      const d = emptyDraft(this.kpi.client_id, this.kpiCur, this.today), used = new Set(this.kpi.rows.filter(k => k.period === d.month + '-01').map(k => k.channel));
      const mine = KPI_CHANNELS.filter(c => this.kpi.rows.some(k => k.channel === c));
      d.channel = [...mine, ...KPI_CHANNELS].find(c => !used.has(c)) || d.channel;   // un canal que todavía no tenga datos ese mes
      this.draft = d; this.openKpiDrawer();
      this.$nextTick(() => requestAnimationFrame(() => document.getElementById('rp-k-month')?.focus()));
    },
    openKpiEdit(k) {
      this.draft = { id: k.id, client_id: k.client_id, month: k.period.slice(0, 7), channel: k.channel, currency: k.currency, spend: A.centsToInput(k.spend_cents),
        impressions: k.impressions ?? '', clicks: k.clicks ?? '', sessions: k.sessions ?? '', leads: k.leads ?? '', conversions: k.conversions ?? '', revenue: A.centsToInput(k.revenue_cents), notes: k.notes || '' };
      this.openKpiDrawer();
    },
    openKpiDrawer() {
      this.formError = ''; this.tried = false; this.snap = JSON.stringify(this.draft);
      this.$nextTick(() => { const dlg = this.$refs.kpiDrawer; guardDialog(dlg, () => this.kpiDirty); dlg?.showModal(); });
    },
    get kpiDirty() { return !!this.draft && JSON.stringify(this.draft) !== this.snap; },
    async closeKpiDrawer() { return closeGuarded(this.$refs.kpiDrawer); },
    /** Errores por campo del formulario de KPIs (una vez que se intentó guardar; después se recalculan mientras se escribe). */
    get kpiErrs() { return this.tried && this.draft ? kpiDraftErrors(this.draft) : {}; },
    get kpiErrCount() { return Object.keys(this.kpiErrs).length; },
    get kpiErrSummary() { const v = Object.values(this.kpiErrs); return v[0] + (v.length > 1 ? ` (y ${v.length - 1} más para revisar)` : ''); },
    showKpiError() { focusFirstError(this.$refs.kpiDrawer); },
    get draftExisting() {
      const d = this.draft; if (!d) return null;
      return this.kpi.rows.find(k => k.period === d.month + '-01' && k.channel === d.channel && k.id !== d.id) || null;
    },
    /** Origen de la fila que se está editando (o de la que se va a reemplazar) si vino de una conexión: al guardar pasa a manual. */
    get draftOrigin() {
      const d = this.draft; if (!d) return null;
      return kpiOrigin(d.id ? this.kpi.rows.find(k => k.id === d.id) : this.draftExisting);
    },
    get draftPreview() {
      const p = this.draft ? parseKpiDraft(this.draft) : null;
      return p?.row ? A.kpiDerived(p.row) : null;
    },
    async saveKpi() {
      if (this.busy || !this.draft) return;
      this.tried = true; this.formError = '';
      if (this.draft.id && this.draftExisting) { this.formError = dupMsg; return; }
      const p = parseKpiDraft(this.draft); if (p.error) { this.$nextTick(() => this.showKpiError()); return; }
      const replacing = !this.draft.id && this.draftExisting;
      this.busy = true;
      try {
        await api().saveKpi({ ...p.row, id: this.draft.id || undefined });
        this.snap = JSON.stringify(this.draft); this.$refs.kpiDrawer?.close();
        app().toast('success', this.draft?.id ? 'KPIs actualizados' : replacing ? 'KPIs reemplazados' : 'KPIs cargados',
          this.lbl('kpiChannel', p.row.channel) + ' · ' + this.mLong(p.row.period) + (replacing ? ': ya había datos de ese mes y canal, se actualizaron.' : ''));
        emitChange('kpi_snapshot');
        await this.loadKpis(true);
      } catch (e) { this.formError = this.msg(e); app().toast('error', 'No se pudieron guardar los KPIs', this.formError); }
      this.busy = false;
    },
    askDelete(k) { this.toDelete = k; this.$nextTick(() => this.$refs.kpiConfirm?.showModal()); },
    async confirmDelete() {
      const k = this.toDelete; if (!k || this.busy) return;
      this.busy = true;
      try {
        await api().deleteKpi(k.id);
        this.$refs.kpiConfirm?.close(); this.snap = JSON.stringify(this.draft); this.$refs.kpiDrawer?.close();
        app().toast('success', 'KPIs eliminados', this.lbl('kpiChannel', k.channel) + ' · ' + this.mLong(k.period));
        emitChange('kpi_snapshot');
        await this.loadKpis(true);
      } catch (e) { app().toast('error', 'No se pudo eliminar', this.msg(e)); }
      this.busy = false; this.toDelete = null;
    },

    // ---- CSV
    download(name, header, rows) {
      if (!rows.length) return app().toast('info', 'No hay datos para exportar', 'Cambiá el rango.');
      const r = this.range; downloadFile(`${name}_${r.from.slice(0, 7)}_${r.to.slice(0, 7)}.csv`, toCsv(header, rows));
      app().toast('success', 'CSV descargado', this.plural(rows.length, 'fila', 'filas'));
    },
    csvRevenue() {
      const c = this.cur;
      // Contracción y churned salen con signo negativo (como en pantalla). El mes en curso va «a la fecha» y marcado.
      this.download('reporte_ingresos', ['Mes', `MRR (${c})`, 'MRR nuevo', 'Expansión', 'Contracción', 'Churned', `Ingresos (${c})`, 'Costo', 'Margen', 'Margen %', 'En curso (a la fecha)'],
        this.months.map(m => [m.period.slice(0, 7), csvMoney(m.mrr_cents), csvMoney(m.mrr_new_cents), csvMoney(m.mrr_expansion_cents), csvMoney(-m.mrr_contraction_cents), csvMoney(-m.mrr_churned_cents),
          csvMoney(m.in_progress ? m.revenue_to_date_cents : m.revenue_cents), csvMoney(m.cost_cents), csvMoney(m.in_progress ? m.margin_to_date_cents : m.margin_cents),
          csvNum(m.in_progress ? m.margin_to_date_pct : m.margin_pct), m.in_progress ? 'sí' : '']));
    },
    csvClients() {
      const t = clientsCsv(this.clientRows, this.cur, { hours: this.hoursOn, statusLabel: s => this.lbl('clientStatus', s) });
      this.download('reporte_clientes', t.header, t.rows);
    },
    csvTeam() {
      if (!this.hoursOn) return;
      const c = this.cur;
      this.download('reporte_equipo', ['Persona', 'Horas cargadas', 'Horas facturables', '% facturable', `Costo (${c})`, 'Valor facturable', 'Ingreso realizado', 'Realización %'],
        this.memberRows.map(r => [r.name, csvHours(r.logged_minutes), csvHours(r.billable_minutes), csvNum(r.billable_pct), csvMoney(r.cost_cents), csvMoney(r.billable_value_cents),
          csvMoney(r.realized_cents), csvNum(r.realization_pct)]));
    },
    csvSales() {
      const c = this.cur, dd = this.dealData;
      this.download('reporte_comercial', ['Tipo', 'Mes / categoría', 'Cantidad', `Valor mensual (${c}/mes)`, `Valor puntual (${c})`, 'Perdidas', 'Win rate %'], [
        ...dd.months.flatMap(m => [['Ganadas', m.period.slice(0, 7), m.won_count, csvMoney(m.won_monthly_cents), csvMoney(m.won_one_off_cents), '', ''],
          ['Perdidas', m.period.slice(0, 7), m.lost_count, csvMoney(m.lost_monthly_cents), csvMoney(m.lost_one_off_cents), '', '']]),
        ...dd.reasons.map(r => ['Motivo de pérdida', this.lbl('lostReason', r.reason), r.count, csvMoney(r.monthly_cents), csvMoney(r.one_off_cents), '', '']),
        ...dd.sources.map(s => ['Origen', this.lbl('dealSource', s.source), s.count, csvMoney(s.won_monthly_cents), csvMoney(s.won_one_off_cents), s.lost_count, csvNum(s.win_rate_pct)]),
      ]);
    },
    csvKpis() {
      const name = (this.kpiClient?.name || 'cliente').toLowerCase().normalize('NFD').replace(/[^\w]+/g, '_');
      const t = kpiCsv(this.kr.periods.flatMap(p => p.rows), { channelLabel: c => this.lbl('kpiChannel', c) });
      this.download('kpis_' + name, t.header, t.rows);
    },

    // ---- teclado y paleta
    onKey(e) {
      if (app().page !== 'reports' || shortcutBlocked(e)) return;
      if (e.key === 'c' && this.activeTab === 'kpis' && this.canKpiManage) { e.preventDefault(); this.openKpiCreate(); }
    },
    submitShortcut(e) { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); this.saveKpi(); } },
    commands() {
      if (!this.canOpenModule('reports')) return [];
      const out = [{ label: 'Ver reportes', icon: 'bar-chart', run: () => { app().go('reports'); } }];
      if (this.canKpiManage) out.push({ label: 'Cargar KPIs de performance', icon: 'target', run: () => { this.openKpis(); setTimeout(() => this.openKpiCreate(), 400); } });
      return out;
    },
  };
}

register({
  id: 'reports', component: reportsPage,
  commands: () => instanceOf('reports')?.commands?.() || [],
});
