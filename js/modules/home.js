// Módulo Inicio: lo que la agencia necesita ver al entrar (docs/RESEARCH.md → «Métricas clave»).
//  * Finanzas (finanzas:view): MRR, ingreso, margen, cobranzas, utilización y churn del mes + gráficos. En producción vienen de
//    la RPC agency_metrics(p_month); en la demo se arma exactamente la misma forma con buildAgencyMetrics (función pura de abajo).
//  * Retainers del mes (proyectos:view), Mi día (todos) y Cobranzas (facturacion:view).
//
// Las funciones puras de arriba no tocan window ni Alpine: tests/home.test.mjs las importa en Node.
import { app, cfg, demo, db, check, helpers, register, instanceOf, modules, store, tid } from '../core.js';
import { demoDb, table, delay, clone, requirePerm, demoMeId, demoToday, fail } from '../demo/db.js';
import * as A from '../data/agency.js';
import * as viz from '../charts.js';
import { sampleInfo, loadSampleData, removeSampleData } from '../sample-data.js';
import { esc } from '../data/text.js';

// ================================================================ cálculos puros (sin DOM)
/** Porcentaje con un decimal; null si no hay base (∞, NaN o null). */
const r1 = v => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const RISK = { over: 2, warn: 1, ok: 0 };
/** Más riesgosos primero: ritmo (over > warn > ok) y, dentro del mismo ritmo, cuánto se adelanta el consumo al mes transcurrido. */
export const byRisk = (a, b) => (RISK[b.pace] ?? 0) - (RISK[a.pace] ?? 0)
  || ((b.burn_pct ?? 999) - (b.elapsed_pct ?? 0)) - ((a.burn_pct ?? 999) - (a.elapsed_pct ?? 0));

/**
 * Retainers activos en `month` (sin clientes internos), con su consumo, más riesgosos primero.
 * data: { clients, projects, project_fee, time_entry } (los nombres de js/demo/seed.js).
 */
export function buildRetainers(data, month, { today, config = {} } = {}) {
  const clients = new Map((data.clients || []).map(c => [c.id, c]));
  const entries = data.time_entry || [], fees = data.project_fee || [];
  const warnPct = config.burn_warn_pct ?? 80, critPct = config.burn_crit_pct ?? 100;
  return (data.projects || [])
    .filter(p => p.kind === 'retainer' && p.status === 'active' && !p.archived_at && !clients.get(p.client_id)?.is_internal && !clients.get(p.client_id)?.archived_at && A.retainerRunsIn(p, month))
    .map(p => {
      const r = A.retainerPeriod(p, month, entries, { today, fees, warnPct, critPct });
      return { project_id: p.id, client_id: p.client_id, name: p.name, client_name: clients.get(p.client_id)?.name || '', owner_id: p.owner_id ?? null, co_owner_id: p.co_owner_id ?? null,
        period: month, fee_cents: r.fee_cents, currency: p.currency, included: r.included, rollover_in: r.rollover_in, available: r.available, used: r.used,
        burn_pct: r1(r.burn_pct), elapsed_pct: r1(r.elapsed_pct), pace: r.pace };
    })
    .sort(byRisk);
}

/** Ritmo de los entregables (A.deliverableProgress.pace) → texto de la fila. Sin entregables: «Sin entregables definidos». */
export const DELIVERY_TEXT = { done: 'Completo', ok: 'Al día', behind: 'Atrasado' };
const DELIVERY_RANK = { behind: 0, ok: 1, done: 2 };
/** Atrasados primero (el que más lejos está del mes transcurrido arriba), después al día, completos y, al final, los que no tienen entregables. */
export const byDelivery = (a, b) => (DELIVERY_RANK[a.dl?.pace] ?? 3) - (DELIVERY_RANK[b.dl?.pace] ?? 3)
  || ((b.dl?.elapsed_pct ?? 0) - (b.dl?.pct ?? 0)) - ((a.dl?.elapsed_pct ?? 0) - (a.dl?.pct ?? 0))
  || String(a.client_name).localeCompare(String(b.client_name)) || String(a.name).localeCompare(String(b.name));
/**
 * Las filas de buildRetainers con el avance de entregables del mes (`dl`: { planned, done, pct, elapsed_pct, pace }; null si el proyecto no tiene entregables),
 * atrasados primero. Es lo que muestra Inicio cuando la agencia no carga horas. deliverables / logs: filas de project_deliverable y deliverable_log.
 */
export function withDeliveries(rows, month, deliverables = [], logs = [], { today } = {}) {
  const dBy = new Map(), projOf = new Map(), lBy = new Map();
  for (const d of deliverables || []) { if (!dBy.has(d.project_id)) dBy.set(d.project_id, []); dBy.get(d.project_id).push(d); projOf.set(d.id, d.project_id); }
  for (const l of logs || []) { const pid = projOf.get(l.deliverable_id); if (pid == null) continue; if (!lBy.has(pid)) lBy.set(pid, []); lBy.get(pid).push(l); }
  return (rows || []).map(r => {
    const mine = dBy.get(r.project_id);
    const p = mine ? A.deliverableProgress({ id: r.project_id, kind: 'retainer' }, month, mine, lBy.get(r.project_id) || [], { today }) : null;
    return { ...r, dl: p?.planned ? { planned: p.planned, done: p.done, pct: r1(p.pct), elapsed_pct: r1(p.elapsed_pct), pace: p.pace } : null };
  }).sort(byDelivery);
}

/** Ventana de la utilización: el mes completo si `month` ya pasó; si no, los últimos 30 días hasta hoy. */
export function utilizationWindow(month, today) {
  return month < A.periodOf(today) ? { from: month, to: A.periodEnd(month) } : { from: A.addDays(today, -29), to: today };
}

/** Fecha de corte de las cuentas por cobrar de un mes: hoy si es el actual (o futuro); el último día del mes si ya pasó. */
export function asOfFor(month, today) { return A.periodOf(month) < A.periodOf(today) ? A.periodEnd(month) : today; }

/**
 * Saldos de las facturas a una fecha (`asOf`): facturas no anuladas ni borrador emitidas hasta `asOf`, con su total menos los cobros fechados hasta `asOf`.
 * `overdue` = vencía antes de `asOf` y seguía con saldo. Si `asOf` es hoy o después, se usa el saldo actual de la factura (`paid_cents`).
 * Devuelve [{ invoice, balance, overdue }] solo con las que tienen saldo.
 */
export function invoiceBalancesAsOf(invoices, payments, asOf, today) {
  const paid = new Map();
  for (const p of payments || []) if (p.date <= asOf) paid.set(p.invoice_id, (paid.get(p.invoice_id) || 0) + (Number(p.amount_cents) || 0));
  const out = [];
  for (const inv of invoices || []) {
    if (!['issued', 'paid', 'partial'].includes(inv.status) || !inv.issue_date || inv.issue_date > asOf) continue;
    const balance = asOf >= today ? A.balanceOf(inv) : Math.max(0, (Number(inv.total_cents) || 0) - (paid.get(inv.id) || 0));
    if (balance > 0) out.push({ invoice: inv, balance, overdue: !!inv.due_date && inv.due_date < asOf });
  }
  return out;
}

/**
 * La misma forma que agency_metrics(p_month) (docs/DATA-MODEL.md → «Forma de agency_metrics»), a partir de una base como la de la demo.
 * Montos en centavos de `currency` (moneda de reporte), minutos enteros, porcentajes 0–100 con un decimal (null si no hay base).
 * Los clientes internos (y sus proyectos) quedan fuera de ingresos, margen, MRR y churn; sus horas sí cuentan para la utilización.
 */
export function buildAgencyMetrics(data, month, { today, base = 'ARS', currency = 'USD', config = {} } = {}) {
  month = A.periodOf(month);
  const rates = data.fx_rate || [], fees = data.project_fee || [], entries = data.time_entry || [], expenses = data.expense || [];
  const allClients = data.clients || [];
  const internal = new Set(allClients.filter(c => c.is_internal).map(c => c.id));
  const clients = allClients.filter(c => !internal.has(c.id));
  const projects = (data.projects || []).filter(p => !internal.has(p.client_id));
  const ctx = { rates, base, fees, entries, expenses, today };
  let missing_fx = false;
  const conv = (cents, from, date) => { const v = A.convert(cents, from, currency, { rates, date, base }); if (v == null) { missing_fx = true; return 0; } return v; };

  // MRR del mes, del anterior y de los 12 meses que terminan en `month`
  const mrrOf = period => { const m = A.mrr(projects, period, currency, { rates, base, fees, today }); if (m.missing_fx) missing_fx = true; return m; };
  const now = mrrOf(month), prev = mrrOf(A.addMonths(month, -1));
  const mrr_series = [];
  for (let i = 11; i >= 0; i--) { const period = A.addMonths(month, -i); mrr_series.push({ period, mrr_cents: i === 0 ? now.mrr : mrrOf(period).mrr }); }
  const countedRetainers = projects.filter(p => p.kind === 'retainer' && p.status === 'active' && A.retainerRunsIn(p, month));

  // rentabilidad del mes: total y por cliente
  const total = A.profitabilityToDate(projects, month, currency, ctx);
  if (total.missing_fx) missing_fx = true;
  const byClient = [];
  for (const c of clients) {
    const mine = projects.filter(p => p.client_id === c.id);
    if (!mine.length) continue;
    const pr = A.profitabilityToDate(mine, month, currency, ctx);
    if (!pr.revenue && !pr.cost && !pr.minutes) continue;
    byClient.push({ client_id: c.id, name: c.name, revenue_cents: pr.revenue, cost_cents: pr.cost, margin_cents: pr.margin, margin_pct: r1(pr.margin_pct), minutes: pr.minutes,
      revenue_to_date_cents: pr.revenue_to_date, margin_to_date_cents: pr.margin_to_date, margin_to_date_pct: r1(pr.margin_to_date_pct) });
  }
  byClient.sort((a, b) => b.revenue_cents - a.revenue_cents || a.name.localeCompare(b.name));

  // cobranzas: saldo a la fecha de corte `as_of` (hoy en el mes actual; fin de mes en un mes pasado); cobros con fecha en el mes
  const as_of = asOfFor(month, today);
  let receivable = 0, overdue = 0, collected = 0;
  for (const b of invoiceBalancesAsOf((data.invoice || []).filter(i => !internal.has(i.client_id)), data.payment, as_of, today)) {
    const v = conv(b.balance, b.invoice.currency, as_of);
    receivable += v;
    if (b.overdue) overdue += v;
  }
  const end = A.periodEnd(month);
  const invoiceById = new Map((data.invoice || []).map(i => [i.id, i]));
  for (const p of data.payment || []) {
    if (p.date < month || p.date > end || internal.has(invoiceById.get(p.invoice_id)?.client_id)) continue;
    collected += conv(Number(p.amount_cents) || 0, p.currency, p.date);
  }

  // equipo (incluye las horas internas)
  const win = utilizationWindow(month, today);
  const members = data.members || [];
  const u = A.utilization(members, entries, win.from, win.to);
  const nameOf = new Map(members.map(m => [m.id, m.name]));
  const team = u.rows.filter(r => r.capacity || r.logged).map(r => ({ member_id: r.member_id, name: nameOf.get(r.member_id) || '', capacity: r.capacity, logged: r.logged,
    billable: r.billable, utilization_pct: r1(r.utilization_pct), billable_pct: r1(r.billable_pct) }))
    .sort((a, b) => (b.utilization_pct ?? 0) - (a.utilization_pct ?? 0) || a.name.localeCompare(b.name));

  const ch = A.churn(clients, month);
  return {
    month, currency, missing_fx, as_of,
    mrr_cents: now.mrr, mrr_prev_cents: prev.mrr, active_retainers: now.count, active_clients: clients.filter(c => c.status === 'active').length,   // como agency_metrics: clientes con estado «activo»
    revenue_cents: total.revenue, cost_cents: total.cost, margin_cents: total.margin, margin_pct: r1(total.margin_pct),
    in_progress: total.in_progress, elapsed_pct: r1(total.elapsed_pct), revenue_to_date_cents: total.revenue_to_date, margin_to_date_cents: total.margin_to_date,
    margin_to_date_pct: r1(total.margin_to_date_pct),
    receivable_cents: receivable, overdue_cents: overdue, collected_cents: collected,
    utilization_pct: u.total.capacity ? r1(u.total.utilization_pct) : null, billable_pct: u.total.capacity ? r1(u.total.billable_pct) : null,
    churn_pct: ch.at_start ? r1(ch.churn_pct) : null,
    mrr_series, clients: byClient, retainers: buildRetainers({ ...data, projects }, month, { today, config }), team,
  };
}

/** Lunes y domingo de la semana de `today`. */
export function weekOf(today) {
  const dow = new Date(A.dayNum(today) * 864e5).getUTCDay(), from = A.addDays(today, -((dow + 6) % 7));
  return { from, to: A.addDays(from, 6) };
}
/** Mis tareas abiertas: vencidas, para hoy y para el resto de la semana (las sin fecha o de más adelante no entran). */
export function groupMyTasks(tasks, today) {
  const { to } = weekOf(today), out = { overdue: [], today: [], week: [] };
  for (const t of tasks) {
    if (t.status === 'done' || !t.end_date) continue;
    if (t.end_date < today) out.overdue.push(t); else if (t.end_date === today) out.today.push(t); else if (t.end_date <= to) out.week.push(t);
  }
  const pr = { urgent: 0, high: 1, normal: 2, low: 3 };
  for (const k in out) out[k].sort((a, b) => a.end_date.localeCompare(b.end_date) || (pr[a.priority] ?? 2) - (pr[b.priority] ?? 2));
  return out;
}
/** Minutos que «tocaría» llevar cargados hoy: capacidad semanal ÷ 5 × días hábiles de la semana hasta hoy. */
export function expectedByToday(weeklyCapacity, today) {
  const { from } = weekOf(today);
  return Math.round(Math.min(5, A.workdays(from, today)) * (Number(weeklyCapacity) || 0) / 5);
}

/**
 * Primeros pasos de una agencia nueva. `counts` = cuántas cosas hay cargadas ({ clients, projects, members, entries, invoices }, sin contar los datos de ejemplo);
 * `can(perm)` = permisos de la persona. Solo aparecen los pasos que esa persona puede hacer. Cada uno sabe si ya está hecho, a qué pantalla lleva y qué método abre
 * (docs/MODULES.md → «Comunicación entre módulos»).
 * Pasos opcionales (no cuentan para el progreso): «Probá con datos de ejemplo» (`opts.sample`: false = no se ofrece, 'loaded' = ya están) e
 * «Importá tus datos desde una planilla» (`opts.hasImport`: existe el módulo 'import'; solo mientras no haya clientes).
 * `opts.hours: false` (módulo Horas apagado): no aparece «Cargá tus primeras horas» y los textos no hablan de horas.
 */
export function setupSteps(counts = {}, can = () => true, opts = {}) {
  const hours = opts.hours !== false;
  const extra = [
    { key: 'sample', optional: true, perm: 'agencia:manage', module: 'home', method: '', icon: 'package', title: 'Probá con datos de ejemplo',
      hint: hours ? 'Cargamos 3 clientes con proyectos, tareas, horas y una factura en borrador. Los borrás con un clic.' : 'Cargamos 3 clientes con proyectos, tareas y una factura en borrador. Los borrás con un clic.', cta: 'Cargar datos de ejemplo',
      done: opts.sample === 'loaded', show: !!opts.sample },
    { key: 'import', optional: true, perm: 'clientes:manage', module: 'import', method: 'openImport', icon: 'download', title: 'Importá tus datos desde una planilla',
      hint: (hours ? 'Clientes, proyectos, horas y facturas' : 'Clientes, proyectos y facturas') + ' desde un CSV. Lo más rápido si ya los tenés en una planilla.', cta: 'Importar', done: false,
      show: !!opts.hasImport && !(counts.clients > 0) },
  ].filter(x => x.show && can(x.perm)).map(({ show, ...x }) => x);
  const all = [
    { key: 'clients', perm: 'clientes:manage', module: 'clients', method: 'openCreate', icon: 'building', title: 'Cargá tu primer cliente', hint: 'Con sus datos fiscales y contactos. Al crearlo se arma su checklist de onboarding.', cta: 'Nuevo cliente', done: (counts.clients || 0) > 0 },
    { key: 'projects', perm: 'proyectos:manage', module: 'projects', method: 'openCreate', icon: 'briefcase', title: 'Creá su primer proyecto', hint: hours ? 'Mensual (fee y horas incluidas) o puntual. Es lo que después te dice cuánto consume y cuánto rinde.' : 'Mensual (fee y entregables) o puntual. Es lo que después te dice cómo viene la entrega y cuánto rinde.', cta: 'Crear proyecto', done: (counts.projects || 0) > 0 },
    { key: 'team', perm: 'equipo:manage', module: 'team', method: 'openInvite', icon: 'users', title: 'Invitá a tu equipo', hint: 'Cada persona entra con su rol y solo ve lo que le corresponde.', cta: 'Invitar', done: (counts.members || 0) > 1 },
    { key: 'time', perm: 'horas:own', module: 'time', method: 'openLog', icon: 'timer', title: 'Cargá tus primeras horas', hint: 'Con el cronómetro o a mano («1:30»). Sin horas no hay rentabilidad.', cta: 'Cargar horas', done: (counts.entries || 0) > 0 },
    { key: 'invoices', perm: 'facturacion:manage', module: 'invoices', method: 'openCreate', icon: 'receipt', title: 'Armá tu primera factura', hint: 'Queda como borrador: no se emite hasta que lo confirmes.', cta: 'Nueva factura', done: (counts.invoices || 0) > 0 },
  ].filter(x => can(x.perm) && (hours || x.key !== 'time'));
  const done = all.filter(x => x.done).length;
  const steps = extra.find(x => x.key === 'sample') ? [extra.find(x => x.key === 'sample'), ...all] : [...all];
  const imp = extra.find(x => x.key === 'import'); if (imp) steps.splice(steps.findIndex(x => x.key === 'clients') + 1 || steps.length, 0, imp);
  return { steps, done, total: all.length, pct: all.length ? Math.round(done / all.length * 100) : 0, complete: all.length > 0 && done === all.length,
    next: all.find(x => !x.done)?.key || '' };
}

// ================================================================ datos
const alertConfig = () => ({ ...(app().settings?.alert_config || {}) });

const realApi = {
  async metrics(month) { return check(await db.rpc('agency_metrics', { p_month: month })); },
  /**
   * Sin finanzas:view no hay agency_metrics: los retainers se arman con project_usage (horas agregadas de todo el equipo, una sola llamada)
   * desde el mes anterior (para el rollover) + A.usageToEntries + la misma buildRetainers que usa la demo.
   */
  async retainers(month, { meId, all }) {
    let q = db.from('project').select('id, name, kind, status, client_id, owner_id, co_owner_id, currency, hours_budget_minutes, rollover, rollover_cap_minutes, start_on, end_on, archived_at, client:client_id(name, is_internal, archived_at)')
      .eq('tenant_id', tid()).eq('kind', 'retainer').eq('status', 'active').is('archived_at', null);
    if (!all) q = q.or(`owner_id.eq.${meId},co_owner_id.eq.${meId}`);   // responsable principal o segundo
    const projects = (check(await q) || []).filter(p => !p.client?.is_internal && !p.client?.archived_at && A.retainerRunsIn(p, month));
    if (!projects.length) return [];
    const ids = projects.map(p => p.id);
    const [usage, fees] = await Promise.all([
      db.rpc('project_usage', { p_from: A.addMonths(month, -1), p_to: A.periodEnd(month), p_project_ids: ids }),
      // el fee no se muestra acá (sin finanzas:view) y sin proyectos:fees ni se puede leer: project.fee_cents no se pide (20261218000100_no_money)
      app().has('proyectos:fees') ? db.from('project_fee').select('project_id, effective_on, fee_cents').eq('tenant_id', tid()).in('project_id', ids) : { data: [], error: null },
    ]);
    const clients = projects.map(p => ({ id: p.client_id, name: p.client?.name || '', is_internal: false }));
    return buildRetainers({ projects, clients, project_fee: check(fees) || [], time_entry: A.usageToEntries(check(usage)) }, month, { today: app().today, config: alertConfig() });
  },
  async myDay(meId, today) {
    const { from, to } = weekOf(today);
    const [tasks, entries, mem] = await Promise.all([
      db.from('task').select('id, title, status, priority, end_date, project_id, client_id, project:project_id(name), client:client_id(name)')
        .eq('tenant_id', tid()).eq('assigned_to', meId).neq('status', 'done').lte('end_date', to).order('end_date').limit(60),
      db.from('time_entry').select('minutes, billable, date').eq('tenant_id', tid()).eq('member_id', meId).gte('date', from).lte('date', to),
      db.from('member_public').select('weekly_capacity_minutes').eq('id', meId).maybeSingle(),
    ]);
    return { tasks: (check(tasks) || []).map(t => ({ ...t, project_name: t.project?.name || '', client_name: t.client?.name || '' })),
      entries: check(entries) || [], capacity: Number(check(mem)?.weekly_capacity_minutes) || 0 };
  },
  /** Cuántas cosas hay cargadas, solo conteos (sin traer filas). Lo que la persona no puede ver no se cuenta: setupSteps no le muestra ese paso. */
  async setupCounts(meId, sample) {
    const n = async (q) => { const { count, error } = await q; if (error) throw error; return count || 0; };
    const t = tid(), head = { count: 'exact', head: true };
    // los datos de ejemplo no cuentan como hechos (si no, cargarlos completaría la guía)
    const real = (q, table) => { const ids = sample?.ids(table) || []; return ids.length ? q.not('id', 'in', '(' + ids.join(',') + ')') : q; };
    const [clients, projects, members, entries, invoices] = await Promise.all([
      n(real(db.from('client').select('id', head).eq('tenant_id', t).eq('is_internal', false), 'client')),
      n(real(db.from('project').select('id, client!inner(is_internal)', head).eq('tenant_id', t).eq('client.is_internal', false), 'project')),
      n(db.from('member_public').select('id', head).eq('tenant_id', t).eq('active', true).eq('kind', 'human')),
      n(real(db.from('time_entry').select('id', head).eq('tenant_id', t).eq('member_id', meId), 'time_entry')),
      n(real(db.from('invoice').select('id', head).eq('tenant_id', t), 'invoice')),
    ]);
    return { clients, projects, members, entries, invoices };
  },
  /** Entregables pactados y lo entregado (sin Horas, la medida de los proyectos). Si la migración no está o no hay permiso, listas vacías. */
  async deliverables(month) {
    try {
      const [deliverables, logs] = await Promise.all([
        db.from('project_deliverable').select('id, project_id, name, quantity, position').eq('tenant_id', tid()),
        db.from('deliverable_log').select('id, deliverable_id, period, done').eq('tenant_id', tid()).eq('period', month),
      ]);
      return { deliverables: check(deliverables) || [], logs: check(logs) || [] };
    } catch (_) { return { deliverables: [], logs: [] }; }
  },
  /** Preferencias de interfaz de la persona (member_ui_pref, solo la propia fila). */
  async prefs(meId) { return check(await db.from('member_ui_pref').select('prefs').eq('member_id', meId).maybeSingle())?.prefs || {}; },
  async setPref(key, value) { return check(await db.rpc('set_ui_pref', { p_key: key, p_value: value })); },
  async overdueInvoices(today) {
    const list = check(await db.from('invoice').select('id, number, client_id, status, due_date, issue_date, currency, total_cents, paid_cents, client:client_id(name)')
      .eq('tenant_id', tid()).eq('status', 'issued').lt('due_date', today).order('due_date').limit(50)) || [];
    return list.map(i => ({ ...i, client_name: i.client?.name || '' }));
  },
};

const demoApi = {
  async metrics(month) {
    await delay(); requirePerm('finanzas:view', 'No tenés permiso para ver las métricas de la agencia.');
    const s = demoDb.settings;
    return clone(buildAgencyMetrics(demoDb, month, { today: demoToday(), base: s.currency, currency: cfg.REPORT_CURRENCY || s.report_currency, config: s.alert_config }));
  },
  async retainers(month, { meId, all }) {
    await delay(); requirePerm('proyectos:view', 'No tenés permiso para ver los proyectos.');
    return clone(buildRetainers(demoDb, month, { today: demoToday(), config: demoDb.settings.alert_config }).filter(r => all || A.isProjectOwner(r, meId)));
  },
  async myDay(meId, today) {
    await delay(160);
    const { from, to } = weekOf(today);
    const projects = new Map(demoDb.projects.map(p => [p.id, p])), clients = new Map(demoDb.clients.map(c => [c.id, c]));
    const tasks = demoDb.task.filter(t => t.assigned_to === meId && t.status !== 'done' && t.end_date && t.end_date <= to)
      .map(t => ({ ...t, project_name: projects.get(t.project_id)?.name || '', client_name: clients.get(t.client_id ?? projects.get(t.project_id)?.client_id)?.name || '' }));
    const entries = demoDb.time_entry.filter(e => e.member_id === meId && e.date >= from && e.date <= to);
    return clone({ tasks, entries, capacity: Number(demoDb.members.find(m => m.id === meId)?.weekly_capacity_minutes) || 0 });
  },
  async setupCounts(meId, sample) {
    await delay(60);
    const internal = new Set(demoDb.clients.filter(c => c.is_internal).map(c => c.id)), real = t => x => !sample?.has(t, x.id);
    return { clients: demoDb.clients.filter(c => !c.is_internal).filter(real('client')).length, projects: demoDb.projects.filter(p => !internal.has(p.client_id)).filter(real('project')).length,
      members: demoDb.members.filter(m => m.active !== false && m.kind !== 'ai').length, entries: demoDb.time_entry.filter(e => e.member_id === meId).filter(real('time_entry')).length,
      invoices: demoDb.invoice.filter(real('invoice')).length };
  },
  async deliverables(month) {
    await delay(60);
    try { return clone({ deliverables: table('project_deliverable').list(), logs: table('deliverable_log').list(l => l.period === month) }); }
    catch (_) { return { deliverables: [], logs: [] }; }
  },
  async prefs(meId) { await delay(40); return clone((demoDb.member_ui_pref ||= {})[meId] || {}); },
  async setPref(key, value) {
    await delay(60);
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(key)) fail('La preferencia no es válida.', '22023');
    const all = (demoDb.member_ui_pref ||= {}), mine = (all[demoMeId()] ||= {});
    if (value == null) delete mine[key]; else mine[key] = clone(value);
    return clone(mine);
  },
  async overdueInvoices(today) {
    await delay(); requirePerm('facturacion:view', 'No tenés permiso para ver las facturas.');
    const clients = new Map(demoDb.clients.map(c => [c.id, c]));
    return clone(demoDb.invoice.filter(i => i.status === 'issued' && i.due_date && i.due_date < today)
      .sort((a, b) => a.due_date.localeCompare(b.due_date)).map(i => ({ ...i, client_name: clients.get(i.client_id)?.name || '' })));
  },
};
const api = () => (demo ? demoApi : realApi);

// ================================================================ vista
const GUIDE_PREF = 'home.setup_hidden';
const C = { mrr: 'var(--viz-c1)', pos: 'var(--viz-pos)', neg: 'var(--viz-neg)' };
/** Escala del gráfico «Margen por cliente»: un −213 % no aplasta a los demás (js/charts.js → hbars `clip`). */
const MARGIN_CLIP = [-100, 100];
const fmtMonth = (period, opts) => { try { return new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { timeZone: 'UTC', ...opts }).format(A.dayNum(period) * 864e5).replace(/\./g, ''); } catch (_) { return period.slice(0, 7); } };

/** Qué significa cada KPI (se muestra en el «?» de cada uno). */
const HINTS = {
  mrr: 'Suma de los fees mensuales de los proyectos mensuales activos, convertida a la moneda de reporte. Es lo que la agencia factura todos los meses.',
  revenue: 'Ingreso reconocido del mes: fees de proyectos mensuales, la parte del mes de los proyectos puntuales y las horas de los proyectos por hora. La pauta pagada por cuenta del cliente no cuenta.',
  margin: 'Ingreso menos el costo de entrega (horas × costo por hora + gastos que no se pagan por cuenta del cliente). En el mes en curso es «a la fecha»: el ingreso fijo se prorratea por los días transcurridos, porque el costo se va acumulando día a día. En un mes cerrado es el mes completo.',
  receivable: 'Saldo de las facturas emitidas que todavía no se cobraron. «Vencido» es la parte con fecha de vencimiento pasada. En un mes pasado es el saldo a fin de ese mes.',
  utilization: 'Horas facturables ÷ capacidad del equipo. Cuenta solo a las personas activas que ya aceptaron la invitación. En la lista de abajo, cada persona se marca igual que en Equipo: verde de 60 % a 100 %, naranja por debajo y rojo por encima.',
  churn: 'Clientes que pasaron a «Perdido» en el mes ÷ clientes activos al inicio del mes.',
};
/** Los mismos textos para una agencia que no carga horas (`hours: false`): ingreso y margen se explican sin horas y no hay utilización. */
export function kpiHints(hours = true) {
  if (hours) return HINTS;
  const { utilization, ...rest } = HINTS;
  return { ...rest,
    revenue: 'Ingreso reconocido del mes: fees de proyectos mensuales y la parte del mes de los proyectos puntuales. La pauta pagada por cuenta del cliente no cuenta.',
    margin: 'Ingreso menos gastos (los que no se pagan por cuenta del cliente). En el mes en curso es «a la fecha»: el ingreso fijo se prorratea por los días transcurridos. En un mes cerrado es el mes completo.' };
}

/** Rayado de la última columna de un gráfico de columnas (mes en curso). */
function hatchLastColumn(el) {
  if (!el._inProgress) return;
  const svg = el.querySelector('svg'), bars = svg ? [...svg.querySelectorAll('path[style*="fill"]')] : []; if (!bars.length) return;
  const NS = 'http://www.w3.org/2000/svg', last = bars[bars.length - 1], color = last.style.fill || 'currentColor';
  let defs = svg.querySelector('defs'); if (!defs) { defs = document.createElementNS(NS, 'defs'); svg.prepend(defs); }
  const pat = document.createElementNS(NS, 'pattern');
  pat.setAttribute('id', 'home-hatch'); pat.setAttribute('width', '6'); pat.setAttribute('height', '6'); pat.setAttribute('patternUnits', 'userSpaceOnUse'); pat.setAttribute('patternTransform', 'rotate(45)');
  pat.innerHTML = `<rect width="6" height="6" style="fill:${color};fill-opacity:.22"/><rect width="2.5" height="6" style="fill:${color}"/>`;
  defs.appendChild(pat);
  last.style.fill = 'url(#home-hatch)'; last.style.stroke = color; last.style.strokeWidth = '1'; last.style.strokeDasharray = '3 2';
}

function homePage() {
  return {
    ...helpers,
    loaded: false, gen: 0, dayGen: 0, dlGen: 0, month: '',
    fin: { loading: false, error: '', data: null },
    ret: { loading: false, error: '', rows: [] },
    dl: { deliverables: [], logs: [], month: '' },
    day: { loading: false, error: '', groups: { overdue: [], today: [], week: [] }, logged: 0, billable: 0, capacity: 0, expected: 0 },
    coll: { loading: false, error: '', rows: [], count: 0 },
    counts: null, guideHidden: false, sample: null, sampleBusy: false, sampleAsk: { error: '', keep: false },

    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'home' && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => { this.loaded = false; this.month = ''; maybeLoad(); });
      let t = null;
      window.addEventListener('gf:data-changed', () => {
        clearTimeout(t);
        t = setTimeout(() => { if (app().view === 'app' && app().page === 'home') this.load(true); else this.loaded = false; }, 400);
      });
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'home' && this.loaded) this.load(true); });   // refresco automático del shell
      maybeLoad();
    },

    // ---- permisos y navegación
    can(p) { return app().has(p); },
    /** ¿La agencia carga horas? Con el módulo Horas apagado no se muestra utilización ni consumo: los proyectos mensuales van por entregables. */
    get hoursOn() { void app().settings; return app().hoursOn !== false; },   // `settings` es reactivo: al guardar los módulos la vista se entera
    get hints() { return kpiHints(this.hoursOn); },
    get canFin() { return this.can('finanzas:view'); },
    /** Ve todos los retainers (no solo los propios): quien administra proyectos o ve las finanzas. */
    get seesAll() { return this.can('proyectos:manage') || this.can('finanzas:view'); },
    get canRet() { return this.can('proyectos:view'); },
    get canColl() { return this.can('facturacion:view'); },
    /** ¿Puede abrir ese módulo? (encendido en la agencia y con permiso). */
    canOpen(id) { const m = modules.find(x => x.id === id); return !!m && !m.soon && app().isEnabled(id) && (!m.permission || app().hasAny(...[].concat(m.permission))); },
    /** Va a otro módulo y, si se pide, llama a uno de sus métodos públicos (docs/MODULES.md → «Comunicación entre módulos»). */
    async openIn(id, method, ...args) {
      if (!this.canOpen(id)) return;
      if (!(await app().go(id))) return;
      if (method) setTimeout(() => instanceOf(id)?.[method]?.(...args), 50);
    },
    /** La utilización real se detalla en Horas → Equipo (mismo cálculo y, en el mes en curso, el mismo período: últimos 30 días); si no, en Equipo. */
    get utilTarget() { return this.isCurrentMonth && app().canSeeUtilization ? 'time' : this.canOpen('team') ? 'team' : this.canOpen('time') ? 'time' : null; },
    openUtil() { return this.utilTarget === 'time' && app().canSeeUtilization ? app().openUtilization('last30') : this.openIn(this.utilTarget); },

    // ---- cabecera
    get firstName() { return (app().me?.name || '').split(/\s+/)[0] || ''; },
    get greeting() {
      let h = 12; try { h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: cfg.TIMEZONE }).format(new Date())); } catch (_) {}
      return (h < 6 ? 'Buenas noches' : h < 13 ? 'Buen día' : h < 20 ? 'Buenas tardes' : 'Buenas noches') + (this.firstName ? ', ' + this.firstName : '');
    },
    get todayLabel() {
      const d = app().today;
      try { const s = new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(A.dayNum(d) * 864e5); return s[0].toUpperCase() + s.slice(1); }
      catch (_) { return this.fmtLong(d); }
    },
    get currentMonth() { return A.periodOf(app().today); },
    get monthOptions() {
      const cur = this.currentMonth, out = [];
      for (let i = 0; i < 12; i++) { const p = A.addMonths(cur, -i), l = fmtMonth(p, { month: 'long', year: 'numeric' }); out.push({ value: p, label: (i === 0 ? 'Este mes · ' : '') + l[0].toUpperCase() + l.slice(1) }); }
      return out;
    },
    get isCurrentMonth() { return this.month === this.currentMonth; },
    get monthName() { return fmtMonth(this.month || this.currentMonth, { month: 'long' }); },
    get prevMonthShort() { return fmtMonth(A.addMonths(this.month || this.currentMonth, -1), { month: 'short' }); },
    get showMonth() { return this.canFin || this.canRet; },

    // ---- carga
    async load(soft = false) {
      this.loaded = true;
      if (!this.month) this.month = this.currentMonth;
      await Promise.all([this.loadMonth(soft), this.loadDeliveries(), this.loadDay(soft), this.loadCollections(soft), this.loadSetup()]);
    },
    /** Entregables del mes elegido (solo sin Horas; no es crítico: si falla, los proyectos salen «Sin entregables definidos»). */
    async loadDeliveries() {
      if (this.hoursOn || !this.canRet) return;
      const g = ++this.dlGen, month = this.month;
      let d; try { d = await api().deliverables(month); } catch (_) { d = { deliverables: [], logs: [] }; }
      if (g === this.dlGen) this.dl = { deliverables: d.deliverables || [], logs: d.logs || [], month };
    },
    /** Lo que depende del mes elegido: finanzas y retainers. Un contador descarta respuestas viejas si se cambia de mes rápido. */
    async loadMonth(soft = false) {
      const g = ++this.gen, month = this.month, me = app().me?.id, all = this.seesAll;
      const keepOwn = rows => (all ? rows : rows.filter(r => A.isProjectOwner(r, me)));
      if (this.canFin) {
        Object.assign(this.fin, { loading: !soft || !this.fin.data, error: '' });
        if (this.canRet) Object.assign(this.ret, { loading: !soft || !this.ret.rows.length, error: '' });
        try {
          const d = await api().metrics(month); if (g !== this.gen) return;
          this.fin.data = d; this.ret.rows = keepOwn(d?.retainers || []);
        } catch (e) {
          if (g !== this.gen) return;
          this.fin.error = this.missingFeature(e, 'agency_metrics') || this.msg(e); this.fin.data = null; this.ret.error = this.fin.error;
        }
        this.fin.loading = false; this.ret.loading = false;
        return;
      }
      this.fin.data = null;
      if (!this.canRet) { this.ret.rows = []; return; }
      Object.assign(this.ret, { loading: !soft || !this.ret.rows.length, error: '' });
      try { const rows = await api().retainers(month, { meId: me, all }); if (g !== this.gen) return; this.ret.rows = keepOwn(rows); }
      catch (e) { if (g !== this.gen) return; this.ret.error = this.missingFeature(e, 'project_usage') || this.msg(e); this.ret.rows = []; }
      this.ret.loading = false;
    },
    async loadDay(soft = false) {
      const me = app().me?.id; if (!me) return;
      const g = ++this.dayGen, today = app().today;
      Object.assign(this.day, { loading: !soft, error: '' });
      try {
        const d = await api().myDay(me, today); if (g !== this.dayGen) return;
        Object.assign(this.day, { groups: groupMyTasks(d.tasks, today), capacity: d.capacity, expected: expectedByToday(d.capacity, today),
          logged: A.sum(d.entries, e => e.minutes), billable: A.sum(d.entries.filter(e => e.billable !== false), e => e.minutes) });
      } catch (e) { if (g === this.dayGen) this.day.error = this.msg(e); }
      if (g === this.dayGen) this.day.loading = false;
    },
    async loadCollections(soft = false) {
      if (!this.canColl) { this.coll.rows = []; return; }
      Object.assign(this.coll, { loading: !soft, error: '' });
      try {
        const today = app().today, grace = Number(alertConfig().invoice_overdue_grace_days) || 0;
        const list = (await api().overdueInvoices(today)).filter(i => A.invoiceDisplayStatus(i, today, grace) === 'overdue')
          .map(i => ({ ...i, balance: A.balanceOf(i), days: A.daysOverdue(i, today) })).sort((a, b) => b.days - a.days);
        this.coll.count = list.length; this.coll.rows = list.slice(0, 5);
      } catch (e) { this.coll.error = this.msg(e); }
      this.coll.loading = false;
    },
    // ---- primeros pasos (guía para una agencia nueva; no es crítica: si falla, simplemente no se muestra)
    // «Ocultar esta guía» se guarda en la persona (member_ui_pref, clave GUIDE_PREF); si la base todavía no lo tiene, en el navegador como antes.
    get guideKey() { return 'gf.setup.hidden.' + (app().tenant?.id || ''); },
    async loadSetup() {
      const me = app().me?.id; if (!me) return;
      const local = store.get(this.guideKey, '') === '1';
      const [prefs, sample] = await Promise.all([api().prefs(me).catch(() => null), sampleInfo({ fresh: true }).catch(() => null)]);
      this.sample = sample;
      this.guideHidden = prefs ? !!prefs[GUIDE_PREF] || local : local;
      if (prefs && local && !prefs[GUIDE_PREF]) api().setPref(GUIDE_PREF, true).then(() => store.set(this.guideKey, ''), () => {});   // pasa lo del navegador a la persona
      try { this.counts = await api().setupCounts(me, sample); } catch (_) { this.counts = null; }
    },
    /** ¿Existe el módulo de importación? (registro de módulos; si no está, el paso no aparece). */
    get hasImport() { return modules.some(m => m.id === 'import') && this.canOpen('import'); },
    get guide() {
      if (!this.counts) return null;
      const sample = !this.sample ? false : this.sample.count ? 'loaded' : 'available';
      return setupSteps(this.counts, p => this.can(p), { sample, hasImport: this.hasImport, hours: this.hoursOn });
    },
    get showGuide() { const g = this.guide; return !!g && g.total > 0 && !g.complete && !this.guideHidden; },
    async hideGuide() {
      this.guideHidden = true;
      try { await api().setPref(GUIDE_PREF, true); app().toast('info', 'Ocultamos los primeros pasos', 'No vuelven a aparecer, en ningún dispositivo.'); }
      catch (_) { store.set(this.guideKey, '1'); app().toast('info', 'Ocultamos los primeros pasos', 'No vuelven a aparecer en este navegador.'); }
    },
    async runStep(st) {
      if (st.key === 'sample') return this.loadSample();
      if (st.key === 'import') { if (await app().go('import')) instanceOf('import')?.openImport('clients'); return; }
      return this.openIn(st.module, st.method);
    },
    // ---- datos de ejemplo (js/sample-data.js)
    get hasSample() { return !!this.sample?.count; },
    get canSample() { return this.can('agencia:manage'); },
    async loadSample() {
      if (this.sampleBusy || !this.canSample) return;
      this.sampleBusy = true;
      try {
        const n = await loadSampleData();
        app().toast('success', 'Cargamos los datos de ejemplo', `${n.clients} clientes, ${n.projects} proyectos, ${n.tasks} tareas${this.hoursOn ? `, ${n.time_entries} registros de horas` : ''} y una factura en borrador.`);
        await this.loadSetup();
      } catch (e) { app().toast('error', 'No se pudieron cargar los datos de ejemplo', this.msg(e)); }
      this.sampleBusy = false;
    },
    askRemoveSample() { if (!this.canSample) return; this.sampleAsk = { error: '', keep: false }; this.$refs.sampleDialog?.showModal(); },
    async removeSample() {
      if (this.sampleBusy) return;
      this.sampleBusy = true;
      try {
        const out = await removeSampleData(this.sampleAsk.keep);
        this.$refs.sampleDialog?.close();
        app().toast('success', 'Borramos los datos de ejemplo', out.kept ? 'Lo que usaste quedó como parte de tus datos.' : 'Tu cuenta quedó como antes de cargarlos.');
        await this.loadSetup();
      } catch (e) {
        // datos reales colgando o factura emitida: se explica y se ofrece borrar el resto quedándose con eso
        if (e?.hint === 'keep_used') this.sampleAsk = { error: this.msg(e), keep: true };
        else { this.sampleAsk = { error: this.msg(e), keep: false }; app().toast('error', 'No se pudieron borrar los datos de ejemplo', this.msg(e)); }
      }
      this.sampleBusy = false;
    },
    setMonth(v) { if (v && v !== this.month) { this.month = v; this.loadMonth(); this.loadDeliveries(); } },
    retry() { this.load(); },

    // ---- KPIs
    get d() { return this.fin.data; },
    get cur() { return this.d?.currency || cfg.REPORT_CURRENCY || 'USD'; },
    money(c) { return c == null ? '—' : this.fmtCentsShort(c, this.cur); },
    signedMoney(c) { return c == null ? '' : (c > 0 ? '+' : c < 0 ? '−' : '') + this.fmtCentsShort(Math.abs(c), this.cur); },
    pctOr(v, max = 0) { return v == null ? '—' : this.pctText(v, max); },
    get mrrDelta() {
      const d = this.d; if (!d) return null;
      const diff = d.mrr_cents - d.mrr_prev_cents;
      return { diff, pct: d.mrr_prev_cents ? (diff / d.mrr_prev_cents) * 100 : null };
    },
    get mrrDeltaText() {
      const x = this.mrrDelta; if (!x) return '';
      if (!x.diff) return 'Igual que en ' + this.prevMonthShort;
      return (x.pct == null ? this.signedMoney(x.diff) : this.pctText(Math.abs(x.pct), 1)) + ' vs. ' + this.prevMonthShort;
    },
    /** Una sola escala de severidad (la misma de la campana): Crítica / Aviso / Info. */
    sevText(sev) { return Alpine.store('alerts').sevLabel(sev); },
    get inProgress() { return !!this.d?.in_progress; },
    /** «día 4 de 30» del mes en curso (va en el subtítulo, junto a la fecha de hoy). */
    get daysText() {
      const m = this.d?.month || this.month, today = app().today; if (!m) return '';
      const total = A.dayNum(A.periodEnd(m)) - A.dayNum(m) + 1, done = Math.min(total, Math.max(0, A.dayNum(today) - A.dayNum(m) + 1));
      return 'día ' + done + ' de ' + total;
    },
    get headSub() { return this.todayLabel + (this.showMonth && this.inProgress && this.daysText ? ' · ' + this.daysText : ''); },
    /** Margen que se muestra: «a la fecha» en el mes en curso, el del mes completo en uno cerrado. */
    get marginValue() { return this.inProgress ? this.d.margin_to_date_cents : this.d.margin_cents; },
    get marginPctValue() { return this.inProgress ? this.d.margin_to_date_pct : this.d.margin_pct; },
    clientMarginPct(c) { return this.inProgress ? (c.margin_to_date_pct ?? c.margin_pct) : c.margin_pct; },
    clientMarginCents(c) { return this.inProgress ? (c.margin_to_date_cents ?? c.margin_cents) : c.margin_cents; },
    clientRevenue(c) { return this.inProgress ? (c.revenue_to_date_cents ?? c.revenue_cents) : c.revenue_cents; },
    /** Rótulo del corte de «Por cobrar»: «hoy» en el mes actual, «a fin de junio» en uno pasado. */
    get asOfLabel() {
      const a = this.d?.as_of; if (!a || a >= app().today) return 'hoy';
      return 'a fin de ' + fmtMonth(this.d.month, { month: 'long' });
    },
    get windowLabel() { return this.isCurrentMonth ? 'Últimos 30 días' : 'Todo ' + this.monthName; },
    get windowShort() { return this.isCurrentMonth ? '30 días' : this.monthName; },
    get lossClients() { return (this.d?.clients || []).filter(c => this.clientMarginCents(c) < 0).length; },

    // ---- gráficos (js/charts.js; los colores son variables CSS, así claro y oscuro se resuelven solos)
    drawMrr(el) {
      const s = this.d?.mrr_series || [], cur = this.cur;
      const compact = v => { try { return new Intl.NumberFormat(cfg.LOCALE || 'es-AR', { style: 'currency', currency: cur, notation: 'compact', maximumFractionDigits: 1 }).format(v / 100); } catch (_) { return this.fmtCentsShort(v, cur); } };
      viz.columns(el, {
        title: 'MRR de los últimos 12 meses', height: 160, labelWidth: 40,
        cats: s.map((x, i) => fmtMonth(x.period, { month: 'short' }) + (i === 0 || x.period.endsWith('-01-01') ? ' ' + x.period.slice(2, 4) : '')),
        series: [{ name: 'MRR', color: C.mrr, values: s.map(x => x.mrr_cents) }], y: { fmt: compact },
        tip: i => {
          const x = s[i], prev = s[i - 1], diff = prev ? x.mrr_cents - prev.mrr_cents : null;
          return `<strong>${esc(fmtMonth(x.period, { month: 'long', year: 'numeric' }) + (i === s.length - 1 && this.inProgress ? ' · en curso' : ''))}</strong><div><i style="background:${C.mrr}"></i>MRR <b>${esc(this.fmtCentsShort(x.mrr_cents, cur))}</b></div>`
            + (diff == null ? '' : `<div class="muted">${diff ? esc((diff > 0 ? '+' : '−') + this.fmtCentsShort(Math.abs(diff), cur) + ' vs. el mes anterior') : 'Sin cambios vs. el mes anterior'}</div>`);
        },
      });
      // el mes en curso va rayado: todavía no es un mes cerrado (se vuelve a marcar cada vez que el gráfico se redibuja)
      el._inProgress = this.inProgress;
      if (!el._hatch) {
        el._hatch = true; const draw = el._draw;
        el._draw = (e, sp) => { draw(e, sp); hatchLastColumn(e); };
      }
      hatchLastColumn(el);
    },
    get marginRows() { return (this.d?.clients || []).filter(c => this.clientMarginPct(c) != null).sort((a, b) => this.clientMarginPct(b) - this.clientMarginPct(a)); },
    /** Hay algún margen fuera de ±100 %: la escala se recorta (la barra lleva una marca de corte y el rótulo, el valor real). */
    get marginClipped() { return this.marginRows.some(c => { const v = this.clientMarginPct(c); return v < MARGIN_CLIP[0] || v > MARGIN_CLIP[1]; }); },
    get noRevenueClients() { return (this.d?.clients || []).filter(c => this.clientMarginPct(c) == null); },
    drawMargin(el) {
      const cur = this.cur;
      viz.hbars(el, {
        title: 'Margen por cliente', pos: C.pos, neg: C.neg, fmt: v => this.pctText(v, 0), rowH: 28, clip: MARGIN_CLIP,
        rows: this.marginRows.map(c => ({ label: c.name, value: this.clientMarginPct(c), c })),
        tip: r => { const c = r.c, td = this.inProgress ? ' a la fecha' : ''; return `<strong>${esc(c.name)}</strong><div>Ingreso${td} <b>${esc(this.fmtCentsShort(this.clientRevenue(c), cur))}</b></div><div>Costo <b>${esc(this.fmtCentsShort(c.cost_cents, cur))}</b></div>
          <div class="sep">Margen${td} <b>${esc(this.signedMoney(this.clientMarginCents(c)))}</b></div><div class="muted">${this.hoursOn ? esc(this.hoursText(c.minutes)) + ' cargadas · ' : ''}margen ${esc(this.pctText(this.clientMarginPct(c), 1))}</div>`; },
      });
    },
    get teamRows() {
      const rows = this.d?.team || [], top = Math.max(100, ...rows.map(r => r.utilization_pct || 0));
      return rows.map(r => ({ ...r, scale: top, bw: ((r.billable_pct || 0) / top) * 100, nw: (((r.utilization_pct || 0) - (r.billable_pct || 0)) / top) * 100, cap: (100 / top) * 100 }));
    },

    // ---- retainers
    burnWidth(r) { return Math.min(100, r.burn_pct ?? (r.used ? 100 : 0)); },
    paceText(r) { return r.pace === 'over' ? 'Superado' : r.pace === 'warn' ? 'En riesgo' : 'En ritmo'; },
    retainerTitle(r) { return `${r.client_name} · ${r.name}: ${this.fmtHours(r.used)} de ${this.fmtHours(r.available)} (${this.pctOr(r.burn_pct)}) con el ${this.pctOr(r.elapsed_pct)} del mes`; },
    get retCounts() { const c = { over: 0, warn: 0, ok: 0 }; for (const r of this.ret.rows) c[r.pace]++; return c; },

    // ---- proyectos mensuales por entregables (sin Horas)
    /** Las mismas filas con su avance de entregables del mes, atrasados primero. Mientras llegan los del mes elegido, sin avance. */
    get dlRows() { const ok = this.dl.month === this.month; return withDeliveries(this.ret.rows, this.month, ok ? this.dl.deliverables : [], ok ? this.dl.logs : [], { today: app().today }); },
    get dlCounts() { const c = { behind: 0, ok: 0, done: 0, none: 0 }; for (const r of this.dlRows) c[r.dl?.pace || 'none']++; return c; },
    dlTone(r) { return r.dl?.pace === 'behind' ? 'warn' : 'ok'; },
    dlText(r) { return DELIVERY_TEXT[r.dl?.pace] || 'Sin entregables definidos'; },
    dlTitle(r) { return `${r.client_name} · ${r.name}: ` + (r.dl ? `${r.dl.done} de ${this.plural(r.dl.planned, 'entregable', 'entregables')} con el ${this.pctOr(r.dl.elapsed_pct)} del mes. ${this.dlText(r)}` : 'sin entregables definidos'); },

    // ---- mi día
    get dayTasks() { const g = this.day.groups; return [...g.overdue.map(t => ({ ...t, when: 'overdue' })), ...g.today.map(t => ({ ...t, when: 'today' })), ...g.week.map(t => ({ ...t, when: 'week' }))]; },
    get dayTasksShown() { return this.dayTasks.slice(0, 8); },
    /** «5 tareas esta semana · 2 vencidas» (franja de arriba; lleva a «Mi día»). */
    get dayTasksText() { const n = this.dayTasks.length, late = this.day.groups.overdue.length; return this.plural(n, 'tarea esta semana', 'tareas esta semana') + (late ? ' · ' + this.plural(late, 'vencida', 'vencidas') : ''); },
    scrollToDay() { const h = document.getElementById('h-day'); h?.scrollIntoView({ behavior: 'smooth', block: 'start' }); },
    dueText(t) {
      if (t.when === 'today') return 'Vence hoy';
      if (t.when === 'overdue') { const n = A.dayNum(app().today) - A.dayNum(t.end_date); return n === 1 ? 'Venció ayer' : 'Venció hace ' + n + ' días'; }
      try { return new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { weekday: 'long', timeZone: 'UTC' }).format(A.dayNum(t.end_date) * 864e5); } catch (_) { return this.fmtShort(t.end_date); }
    },
    get weekPct() { return this.day.capacity ? Math.min(100, (this.day.logged / this.day.capacity) * 100) : 0; },
    get weekExpectedPct() { return this.day.capacity ? Math.min(100, (this.day.expected / this.day.capacity) * 100) : 0; },
    get weekPace() { const d = this.day; return !d.expected ? 'ok' : d.logged >= d.expected * 0.9 ? 'ok' : d.logged >= d.expected * 0.5 ? 'warn' : 'over'; },
    get weekHint() {
      // fragmentos de una línea, como los pies de KPI: sin punto final
      const d = this.day; if (!d.capacity) return 'No tenés una capacidad semanal cargada';
      const gap = d.expected - d.logged;
      if (gap > 30 && d.expected >= d.capacity) return 'Te faltan\u00a0' + this.hoursText(gap) + ' para completar la semana';
      return gap > 30 ? 'A esta altura de la semana tocaría tener ' + this.hoursText(d.expected) + ': te faltan\u00a0' + this.hoursText(gap) : 'Vas al día con la carga de horas';
    },
    get canLog() { return this.can('horas:own') && this.canOpen('time'); },
    /** Las mismas alertas que la campana, agrupadas igual (por cliente, la más grave arriba). */
    /** Las facturas vencidas no se repiten acá si la tarjeta «Cobranzas vencidas» ya las lista: un grupo solo de facturas sale
     *  (lo cubre «Ver las N alertas»); uno mixto muestra arriba su otra alerta más grave y sigue contando todas en «+N alertas más». */
    /** Suma de lo vencido por moneda, solo si la tarjeta lista todas las facturas («US$ 2.323» o «US$ 2.323 + $ 90.000»). */
    get collTotal() {
      const rows = this.coll.rows; if (rows.length < 2 || this.coll.count !== rows.length) return '';
      const by = {}; for (const i of rows) by[i.currency] = (by[i.currency] || 0) + i.balance;
      return Object.entries(by).map(([c, v]) => this.fmtCentsShort(v, c)).join(' + ');
    },
    /** Marca del mes en la barra de consumo: si el proyecto se pasó, la barra se reescala (100 % = lo consumido) y la marca también. */
    markLeft(r) { return r.burn_pct > 100 ? +(r.elapsed_pct * 100 / r.burn_pct).toFixed(1) : r.elapsed_pct; },
    get collShown() { return this.canColl && this.coll.rows.length > 0; },
    get alertGroups() {
      const gs = Alpine.store('alerts').groups || []; if (!this.collShown) return gs;
      const isInv = a => a.rule === 'invoice_overdue';
      const rank = { critical: 0, warning: 1, info: 2 }, out = gs.filter(g => !g.items.every(isInv))
        .map(g => { if (!isInv(g.top)) return g; const top = g.items.find(a => !isInv(a)); return { ...g, top, severity: top.severity }; });
      return out.sort((a, b) => rank[a.severity] - rank[b.severity]);   // estable: dentro de cada severidad sigue el orden de la campana
    },
    get topGroups() { return this.alertGroups.slice(0, 5); },
    get alertsHidden() { return (Alpine.store('alerts').groups || []).length - this.alertGroups.length; },
    /** Las críticas que se ven en las filas y las facturas vencidas críticas que ya lista Cobranzas (van en la nota de abajo: «2 críticas más en Cobranzas vencidas»). */
    get critSplit() {
      const st = Alpine.store('alerts'), crit = st.critical || [], hide = this.collShown;
      const inColl = hide ? crit.filter(a => a.rule === 'invoice_overdue').length : 0;
      const shown = crit.length - inColl, groups = this.alertGroups.filter(x => x.items.some(a => crit.includes(a) && !(hide && a.rule === 'invoice_overdue'))).length;
      return { shown, inColl, groups };
    },
    /** Un solo número en la cabecera: todas las críticas sin leer (las que ya lista Cobranzas se aclaran en la nota de abajo). */
    get critTotal() { return (Alpine.store('alerts').critical || []).length; },
    get alertsNote() {
      const n = this.critSplit.inColl;
      return n ? this.plural(n, 'crítica más', 'críticas más') + ' en Cobranzas vencidas' : this.alertsHidden ? 'Las facturas vencidas, en Cobranzas vencidas' : '';
    },
    /** Detalle de una alerta en segmentos: el « · » lo pone el CSS delante de cada uno, así el corte de línea nunca lo deja colgado.
     *  Los segmentos cortos no se parten por dentro (espacios duros). */
    segs(text) { return String(text || '').split(' · ').map(t => t.length <= 32 ? t.replace(/ /g, '\u00a0') : t); },
    /** «+N» de un grupo: a qué se suman (el grupo es el cliente; si no hay cliente, la entidad). */
    moreText(g) {
      const n = g.items.length - 1;
      return '+' + n + (g.kind === 'client' || g.kind === 'company' ? ' del mismo cliente' : n === 1 ? ' alerta más' : ' alertas más');
    },
    get alertsMoreText() {
      return 'Ver las ' + Alpine.store('alerts').items.length + ' alertas';   // las críticas ya van en la cabecera
    },
    /** Fecha corta con el mes siempre en tres letras («16 sep», no «16 sept»): las filas se leen como columna. */
    shortDate(d) { return this.fmtShort(d).replace(/\bsept\b/, 'sep'); },
    get alertsCountText() {
      const st = Alpine.store('alerts'), crit = st.critical.length;
      return '(' + (crit ? this.plural(crit, 'crítica', 'críticas') + ' · ' : '') + st.items.length + ' en total)';
    },
  };
}

register({
  id: 'home', path: 'inicio', label: 'Inicio', icon: 'home', group: 'General', order: 10,
  template: '/views/home.html', component: homePage,
});
