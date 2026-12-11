// node --test tests/  — Inicio: la demo arma la misma forma que agency_metrics(p_month) (docs/DATA-MODEL.md).
// js/modules/home.js importa core.js, que lee window/location al cargar: se simulan antes del import (modo demo, sin Supabase).
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '' };
const { buildAgencyMetrics, invoiceBalancesAsOf, asOfFor, buildRetainers, groupMyTasks, weekOf, expectedByToday, utilizationWindow, byRisk, setupSteps } = await import('../js/modules/home.js');
const { demoDb, demoToday } = await import('../js/demo/db.js');
const A = await import('../js/data/agency.js');

const today = demoToday(), month = A.periodOf(today);
const opts = { today, base: demoDb.settings.currency, currency: demoDb.settings.report_currency, config: demoDb.settings.alert_config };
const m = buildAgencyMetrics(demoDb, month, opts);

const KEYS = ['month', 'currency', 'missing_fx', 'missing_rates', 'as_of', 'in_progress', 'elapsed_pct', 'revenue_to_date_cents', 'margin_to_date_cents', 'margin_to_date_pct', 'mrr_cents', 'mrr_prev_cents', 'active_retainers', 'active_clients', 'revenue_cents', 'cost_cents', 'margin_cents',
  'margin_pct', 'receivable_cents', 'overdue_cents', 'collected_cents', 'utilization_pct', 'billable_pct', 'churn_pct', 'mrr_series', 'clients', 'retainers', 'team'];
const keys = o => Object.keys(o).sort();
const isInt = v => Number.isInteger(v);
const isPct = v => v === null || (typeof v === 'number' && Number.isFinite(v));

test('forma exacta de agency_metrics', () => {
  assert.deepEqual(keys(m), [...KEYS].sort());
  assert.equal(m.month, month);
  assert.equal(m.currency, 'USD');
  assert.equal(typeof m.missing_fx, 'boolean');
  for (const k of ['mrr_cents', 'mrr_prev_cents', 'active_retainers', 'active_clients', 'revenue_cents', 'cost_cents', 'margin_cents', 'receivable_cents', 'overdue_cents', 'collected_cents'])
    assert.ok(isInt(m[k]), `${k} entero: ${m[k]}`);
  for (const k of ['margin_pct', 'utilization_pct', 'billable_pct', 'churn_pct']) assert.ok(isPct(m[k]), `${k}`);
  assert.deepEqual(keys(m.mrr_series[0]), ['mrr_cents', 'period']);
  assert.deepEqual(keys(m.clients[0]), ['client_id', 'cost_cents', 'margin_cents', 'margin_pct', 'margin_to_date_cents', 'margin_to_date_pct', 'revenue_to_date_cents', 'minutes', 'name', 'revenue_cents'].sort());
  assert.deepEqual(keys(m.retainers[0]), ['available', 'burn_pct', 'client_id', 'client_name', 'co_owner_id', 'currency', 'elapsed_pct', 'fee_cents', 'included', 'name', 'owner_id',
    'pace', 'period', 'project_id', 'rollover_in', 'used'].sort());
  assert.deepEqual(keys(m.team[0]), ['billable', 'billable_pct', 'capacity', 'logged', 'member_id', 'name', 'utilization_pct']);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(m)), 'serializable como el jsonb de la base');
  assert.deepEqual(JSON.parse(JSON.stringify(m)), m, 'sin Infinity ni undefined');
});

test('números sanos con la demo', () => {
  assert.equal(m.missing_fx, false, 'la demo tiene cotizaciones de USD');
  assert.ok(m.mrr_cents > 0 && m.active_retainers >= 5, `MRR ${m.mrr_cents} con ${m.active_retainers} retainers`);
  assert.ok(m.active_clients > 0 && m.active_clients <= m.active_retainers);
  assert.ok(m.revenue_cents > 0);
  assert.equal(m.margin_cents, m.revenue_cents - m.cost_cents);
  assert.ok(Math.abs(m.margin_pct - (m.margin_cents / m.revenue_cents) * 100) < 0.051);
  assert.ok(m.overdue_cents >= 0 && m.overdue_cents <= m.receivable_cents);
  assert.ok(m.utilization_pct > 0 && m.utilization_pct < 200 && m.billable_pct <= m.utilization_pct);
  assert.ok(m.churn_pct === null || (m.churn_pct >= 0 && m.churn_pct <= 100));
  // MRR: 12 meses consecutivos que terminan en el mes pedido; el último es el MRR del mes
  assert.equal(m.mrr_series.length, 12);
  assert.equal(m.mrr_series.at(-1).period, month);
  assert.equal(m.mrr_series.at(-1).mrr_cents, m.mrr_cents);
  assert.equal(m.mrr_series.at(-2).mrr_cents, m.mrr_prev_cents);
  m.mrr_series.forEach((x, i) => i && assert.equal(x.period, A.addMonths(m.mrr_series[i - 1].period, 1)));
  // equipo: solo activos, con capacidad coherente
  for (const t of m.team) { assert.ok(t.billable <= t.logged); assert.ok(t.capacity > 0 || t.logged > 0); }
  assert.ok(!m.team.some(t => t.member_id === 'm8'), 'la persona inactiva no aparece');
});

test('el cliente interno no cuenta para ingresos, MRR ni churn, pero sus horas sí para la utilización', () => {
  const internal = demoDb.clients.find(c => c.is_internal);
  assert.ok(internal, 'la demo tiene cliente interno');
  assert.ok(!m.clients.some(c => c.client_id === internal.id));
  assert.ok(!m.retainers.some(r => r.client_id === internal.id));
  // la suma por cliente coincide con el total (todos los proyectos no internos)
  assert.equal(A.sum(m.clients, c => c.revenue_cents), m.revenue_cents);
  // sin las horas internas, la utilización baja
  const noInternal = { ...demoDb, time_entry: demoDb.time_entry.filter(e => demoDb.projects.find(p => p.id === e.project_id)?.client_id !== internal.id) };
  const internalMinutes = demoDb.time_entry.length - noInternal.time_entry.length;
  const m2 = buildAgencyMetrics(noInternal, month, opts);
  if (internalMinutes) assert.ok(m2.utilization_pct <= m.utilization_pct);
  assert.equal(m2.revenue_cents, m.revenue_cents);
});

test('retainers: activos del mes, más riesgosos primero', () => {
  const rank = { over: 2, warn: 1, ok: 0 };
  for (let i = 1; i < m.retainers.length; i++) assert.ok(rank[m.retainers[i - 1].pace] >= rank[m.retainers[i].pace], 'ordenados por ritmo');
  for (const r of m.retainers) {
    assert.equal(r.period, month);
    assert.equal(r.available, r.included + r.rollover_in);
    assert.ok(['ok', 'warn', 'over'].includes(r.pace));
    assert.ok(r.elapsed_pct > 0 && r.elapsed_pct <= 100);
  }
  assert.ok(!m.retainers.some(r => demoDb.projects.find(p => p.id === r.project_id).status !== 'active'), 'sin cancelados');
  assert.deepEqual(buildRetainers(demoDb, month, opts), m.retainers);
  assert.ok(m.retainers.some(r => r.pace !== 'ok'), 'la demo muestra retainers en riesgo');
});

test('mes pasado: utilización del mes completo y elapsed 100 %', () => {
  const prev = A.addMonths(month, -1), p = buildAgencyMetrics(demoDb, prev, opts);
  assert.equal(p.month, prev);
  assert.deepEqual(utilizationWindow(prev, today), { from: prev, to: A.periodEnd(prev) });
  for (const r of p.retainers) assert.equal(r.elapsed_pct, 100);
  assert.equal(p.mrr_series.at(-1).period, prev);
});

test('fixture mínima: churn, margen y falta de cotización', () => {
  const data = {
    clients: [{ id: 'c1', name: 'A', is_internal: false, started_on: '2026-01-10', churned_on: null }, { id: 'c2', name: 'B', is_internal: false, started_on: '2026-02-01', churned_on: '2026-11-20' },
      { id: 'ci', name: 'Interno', is_internal: true, started_on: '2026-01-01' }],
    projects: [
      { id: 'p1', client_id: 'c1', kind: 'retainer', status: 'active', currency: 'USD', fee_cents: 100000, hours_budget_minutes: 600, rollover: 'none', start_on: '2026-01-01', end_on: null, owner_id: 'm1' },
      { id: 'p2', client_id: 'c2', kind: 'retainer', status: 'active', currency: 'EUR', fee_cents: 50000, hours_budget_minutes: 300, rollover: 'none', start_on: '2026-02-01', end_on: null, owner_id: 'm1' },
      { id: 'pi', client_id: 'ci', kind: 'retainer', status: 'active', currency: 'USD', fee_cents: 999999, hours_budget_minutes: 0, rollover: 'none', start_on: '2026-01-01', end_on: null },
    ],
    fx_rate: [{ currency: 'USD', on_date: '2026-01-01', rate: 1000 }],
    time_entry: [{ member_id: 'm1', project_id: 'p1', date: '2026-11-02', minutes: 600, billable: true, cost_rate_cents: 6000, rate_currency: 'USD' },
      { member_id: 'm1', project_id: 'pi', date: '2026-11-02', minutes: 120, billable: false, cost_rate_cents: 6000, rate_currency: 'USD' }],
    members: [{ id: 'm1', name: 'Uno', weekly_capacity_minutes: 2400, active: true }],
    invoice: [], payment: [], expense: [], project_fee: [],
  };
  const x = buildAgencyMetrics(data, '2026-11-01', { today: '2026-11-03', base: 'ARS', currency: 'USD' });
  assert.equal(x.missing_fx, true, 'EUR sin cotización');
  assert.equal(x.mrr_cents, 100000, 'ni el interno ni el EUR sin cotización');
  assert.equal(x.churn_pct, 50);
  assert.equal(x.clients.find(c => c.client_id === 'c1').cost_cents, 60000);
  assert.equal(x.team[0].logged, 720, 'las horas internas cuentan');
  assert.equal(x.team[0].billable, 600);
  assert.equal(x.retainers.length, 2);
  assert.equal(x.retainers[0].project_id, 'p1', 'p1 ya usó todo: over');
  assert.equal(x.retainers[0].pace, 'over');
});

test('Mi día: agrupación de tareas y semana', () => {
  assert.deepEqual(weekOf('2026-11-03'), { from: '2026-11-02', to: '2026-11-08' });
  assert.deepEqual(weekOf('2026-11-08'), { from: '2026-11-02', to: '2026-11-08' });
  const g = groupMyTasks([
    { id: 'a', status: 'pending', end_date: '2026-10-30', priority: 'normal' }, { id: 'b', status: 'in_progress', end_date: '2026-11-03', priority: 'urgent' },
    { id: 'c', status: 'review', end_date: '2026-11-06', priority: 'low' }, { id: 'd', status: 'pending', end_date: '2026-11-12' },
    { id: 'e', status: 'done', end_date: '2026-10-01' }, { id: 'f', status: 'pending', end_date: null },
  ], '2026-11-03');
  assert.deepEqual([g.overdue.map(t => t.id), g.today.map(t => t.id), g.week.map(t => t.id)], [['a'], ['b'], ['c']]);
  assert.equal(expectedByToday(2400, '2026-11-03'), 960, 'martes: 2 días hábiles de 8 h');
  assert.equal(expectedByToday(2400, '2026-11-08'), 2400, 'domingo: la semana completa');
  assert.ok(byRisk({ pace: 'over', burn_pct: 90, elapsed_pct: 50 }, { pace: 'warn', burn_pct: 99, elapsed_pct: 10 }) < 0);
});

test('modo real sin finanzas: project_usage + usageToEntries da los mismos retainers que las horas sueltas', () => {
  const from = A.addMonths(month, -1), to = A.periodEnd(month), rows = new Map();
  for (const e of demoDb.time_entry) {
    if (e.date < from || e.date > to) continue;
    const k = [e.project_id, e.task_id, e.member_id, A.periodOf(e.date), e.rate_currency].join('|');
    const r = rows.get(k) || { project_id: e.project_id, task_id: e.task_id, member_id: e.member_id, period: A.periodOf(e.date), rate_currency: e.rate_currency, minutes: 0, billable_minutes: 0, labor_cents: null };
    r.minutes += e.minutes; if (e.billable !== false) r.billable_minutes += e.minutes; rows.set(k, r);
  }
  const viaUsage = buildRetainers({ ...demoDb, time_entry: A.usageToEntries([...rows.values()]) }, month, opts);
  assert.deepEqual(viaUsage, m.retainers);
});

test('mes en curso: margen a la fecha y corte de cuentas', () => {
  assert.equal(m.in_progress, true);
  assert.equal(m.as_of, today);
  assert.ok(m.elapsed_pct > 0 && m.elapsed_pct < 100);
  assert.equal(m.margin_to_date_cents, m.revenue_to_date_cents - m.cost_cents);
  assert.ok(m.revenue_to_date_cents <= m.revenue_cents, 'el ingreso a la fecha no supera al del mes completo');
  const prev = A.addMonths(month, -1), p = buildAgencyMetrics(demoDb, prev, opts);
  assert.equal(p.in_progress, false);
  assert.equal(p.elapsed_pct, 100);
  assert.equal(p.margin_to_date_cents, p.margin_cents);
  assert.equal(p.revenue_to_date_cents, p.revenue_cents);
  assert.equal(p.as_of, A.periodEnd(prev));
});

test('Por cobrar y Vencido a fin de mes (as_of)', () => {
  assert.equal(asOfFor('2026-06-01', '2026-11-04'), '2026-06-30');
  assert.equal(asOfFor('2026-11-01', '2026-11-04'), '2026-11-04');
  const inv = [
    { id: 'a', status: 'paid', issue_date: '2026-06-10', due_date: '2026-06-25', total_cents: 1000, paid_cents: 1000 },
    { id: 'b', status: 'issued', issue_date: '2026-06-20', due_date: '2026-07-05', total_cents: 500, paid_cents: 0 },
    { id: 'c', status: 'issued', issue_date: '2026-07-02', due_date: '2026-07-10', total_cents: 700, paid_cents: 0 },
    { id: 'd', status: 'void', issue_date: '2026-06-01', due_date: '2026-06-02', total_cents: 900, paid_cents: 0 },
    { id: 'e', status: 'draft', issue_date: null, due_date: null, total_cents: 900, paid_cents: 0 },
  ];
  const pay = [{ invoice_id: 'a', date: '2026-07-03', amount_cents: 1000 }];
  const june = invoiceBalancesAsOf(inv, pay, '2026-06-30', '2026-11-04');
  assert.deepEqual(june.map(x => [x.invoice.id, x.balance, x.overdue]), [['a', 1000, true], ['b', 500, false]], 'a fin de junio "a" seguía sin cobrar y vencida; "c" todavía no existía');
  const today2 = invoiceBalancesAsOf(inv, pay, '2026-11-04', '2026-11-04');
  assert.deepEqual(today2.map(x => x.invoice.id), ['b', 'c'], 'hoy: saldo actual de la factura');
});

test('la invitación pendiente no cuenta para la utilización', () => {
  const data = { members: [{ id: 'a', name: 'A', weekly_capacity_minutes: 2400, active: true, auth_user_id: 'u1' }, { id: 'b', name: 'B', weekly_capacity_minutes: 2400, active: true, auth_user_id: null }],
    clients: [], projects: [], time_entry: [], invoice: [], payment: [] };
  const x = buildAgencyMetrics(data, '2026-11-01', { today: '2026-11-04', base: 'ARS', currency: 'USD' });
  assert.deepEqual(x.team.map(t => t.member_id), ['a']);
});

test('primeros pasos: qué falta según lo cargado y los permisos', () => {
  const vacio = setupSteps({ clients: 0, projects: 0, members: 1, entries: 0, invoices: 0 });
  assert.equal(vacio.total, 5); assert.equal(vacio.done, 0); assert.equal(vacio.pct, 0); assert.equal(vacio.complete, false);
  assert.equal(vacio.next, 'clients', 'el primer paso pendiente es el cliente');

  const medio = setupSteps({ clients: 2, projects: 1, members: 3, entries: 0, invoices: 0 });
  assert.deepEqual(medio.steps.filter(s => s.done).map(s => s.key), ['clients', 'projects', 'team']);
  assert.equal(medio.pct, 60); assert.equal(medio.next, 'time');

  const listo = setupSteps({ clients: 1, projects: 1, members: 2, entries: 4, invoices: 1 });
  assert.equal(listo.complete, true); assert.equal(listo.next, '');

  // Solo ve los pasos que puede hacer: quien solo carga horas no ve «Invitá a tu equipo» ni «Armá tu primera factura».
  const soloHoras = setupSteps({ entries: 0 }, p => p === 'horas:own');
  assert.deepEqual(soloHoras.steps.map(s => s.key), ['time']);
  // Sin ningún permiso no hay guía (total 0), y nunca se marca como completa.
  const nada = setupSteps({}, () => false);
  assert.equal(nada.total, 0); assert.equal(nada.complete, false); assert.equal(nada.pct, 0);
  // Cada paso lleva a una pantalla y abre un método que existe.
  for (const s of vacio.steps) assert.ok(s.module && s.method && s.cta && s.title);
});

test('Primeros pasos solo cuenta los destinos disponibles en la navegación', async t => {
  const { modules } = await import('../js/core.js');
  const enabled = new Set(['home', 'clients', 'projects', 'team']);
  const destinations = [];
  const app = { hoursOn: false, has: () => true, canGo: id => enabled.has(id), go(id) { destinations.push(id); return false; } };
  const previous = window.Alpine;
  t.after(() => { if (previous) window.Alpine = previous; else delete window.Alpine; });
  window.Alpine = { store: () => app };
  const home = modules.find(m => m.id === 'home').component();
  home.counts = { clients: 1, projects: 1, members: 2, entries: 0, invoices: 0 };

  const done = home.guide;
  assert.deepEqual(done.steps.map(s => s.key), ['clients', 'projects', 'team']);
  assert.deepEqual([done.done, done.total, done.pct, done.next], [3, 3, 100, '']);
  assert.equal(home.showGuide, false);

  enabled.add('invoices');
  assert.equal(home.showGuide, true);
  assert.equal(home.guide.next, 'invoices');
  assert.equal(home.guide.pct, 75);
  const invoiceStep = home.guide.steps.find(s => s.key === 'invoices');
  await home.runStep(invoiceStep);
  enabled.delete('projects');
  assert.deepEqual(home.guide.steps.map(s => s.key), ['clients', 'team', 'invoices']);
  assert.equal(home.guide.done, 2);
  enabled.delete('invoices');
  await home.runStep(invoiceStep);
  assert.deepEqual(destinations, ['invoices']);
});

test('setupSteps: datos de ejemplo e importación son opcionales y no cuentan para el progreso', () => {
  const base = { clients: 0, projects: 0, members: 1, entries: 0, invoices: 0 };
  const g = setupSteps(base, () => true, { sample: 'available', hasImport: true });
  assert.deepEqual(g.steps.map(s => s.key), ['sample', 'clients', 'import', 'projects', 'team', 'time', 'invoices']);
  assert.equal(g.total, 5); assert.equal(g.next, 'clients', 'el siguiente paso obligatorio sigue siendo el cliente');
  assert.ok(g.steps.filter(s => s.optional).every(s => ['sample', 'import'].includes(s.key)));
  // sin módulo de importación el paso no aparece; con clientes cargados tampoco
  assert.ok(!setupSteps(base, () => true, { sample: 'available' }).steps.some(s => s.key === 'import'));
  assert.ok(!setupSteps(base, () => true, { hasImport: true, canOpen: id => id !== 'import' }).steps.some(s => s.key === 'import'));
  assert.ok(!setupSteps({ ...base, clients: 2 }, () => true, { hasImport: true }).steps.some(s => s.key === 'import'));
  // datos de ejemplo: solo con agencia:manage; cargados = hecho; sin la base (false) no se ofrece
  assert.ok(!setupSteps(base, p => p !== 'agencia:manage', { sample: 'available' }).steps.some(s => s.key === 'sample'));
  assert.equal(setupSteps(base, () => true, { sample: 'loaded' }).steps[0].done, true);
  assert.ok(!setupSteps(base, () => true, { sample: false }).steps.some(s => s.key === 'sample'));
  // el paso de importación abre el importador de clientes
  const imp = g.steps.find(s => s.key === 'import'); assert.equal(imp.module, 'import'); assert.equal(imp.method, 'openImport');
});

// ---------------------------------------------------------------- sin Horas (módulo apagado): entregables y textos
const { withDeliveries, byDelivery, kpiHints, DELIVERY_TEXT } = await import('../js/modules/home.js');

test('withDeliveries: avance de entregables del mes, atrasados primero y sin entregables al final', () => {
  const rows = [{ project_id: 'a', client_name: 'A', name: 'Al día' }, { project_id: 'b', client_name: 'B', name: 'Atrasado' },
    { project_id: 'c', client_name: 'C', name: 'Completo' }, { project_id: 'd', client_name: 'D', name: 'Sin nada' }];
  const deliverables = [{ id: 'a1', project_id: 'a', name: 'Posteos', quantity: 10, position: 0 }, { id: 'b1', project_id: 'b', name: 'Posteos', quantity: 10, position: 0 },
    { id: 'b2', project_id: 'b', name: 'Reels', quantity: 10, position: 1 }, { id: 'c1', project_id: 'c', name: 'Reporte', quantity: 1, position: 0 },
    { id: 'x1', project_id: 'otro', name: 'De otro proyecto', quantity: 5, position: 0 }];
  const logs = [{ deliverable_id: 'a1', period: '2026-06-01', done: 5 }, { deliverable_id: 'b1', period: '2026-06-01', done: 2 }, { deliverable_id: 'c1', period: '2026-06-01', done: 1 },
    { deliverable_id: 'b2', period: '2026-05-01', done: 10 }, { deliverable_id: 'x1', period: '2026-06-01', done: 5 }];
  const out = withDeliveries(rows, '2026-06-01', deliverables, logs, { today: '2026-06-15' });
  assert.deepEqual(out.map(r => r.project_id), ['b', 'a', 'c', 'd']);
  assert.deepEqual(out.map(r => r.dl?.pace ?? null), ['behind', 'ok', 'done', null]);
  const b = out[0].dl;
  assert.deepEqual([b.planned, b.done, b.pct, b.elapsed_pct], [20, 2, 10, 50], 'lo de mayo no cuenta en junio');
  assert.equal(out[3].dl, null, 'sin entregables definidos');
  assert.equal(out[1].name, 'Al día', 'conserva los datos de la fila');
  assert.deepEqual(Object.keys(DELIVERY_TEXT).sort(), ['behind', 'done', 'ok']);
  // sin tablas (migración sin aplicar): todas las filas, ninguna con avance
  assert.deepEqual(withDeliveries(rows, '2026-06-01', [], [], { today: '2026-06-15' }).map(r => r.dl), [null, null, null, null]);
  assert.deepEqual(withDeliveries(rows, '2026-06-01', undefined, undefined, { today: '2026-06-15' }).length, 4);
  // entre dos atrasados, primero el que más lejos está del mes transcurrido
  const two = [{ project_id: 'p', dl: { pace: 'behind', pct: 20, elapsed_pct: 50 } }, { project_id: 'q', dl: { pace: 'behind', pct: 5, elapsed_pct: 50 } }].sort(byDelivery);
  assert.deepEqual(two.map(r => r.project_id), ['q', 'p']);
});

test('withDeliveries con la demo: los proyectos mensuales tienen entregables y alguno viene atrasado', () => {
  const out = withDeliveries(m.retainers, month, demoDb.project_deliverable, demoDb.deliverable_log.filter(l => l.period === month), { today });
  assert.equal(out.length, m.retainers.length);
  assert.ok(out.some(r => r.dl), 'hay entregables de ejemplo');
  for (const r of out) if (r.dl) assert.ok(r.dl.planned > 0 && r.dl.pct >= 0 && r.dl.pct <= 100 && ['behind', 'ok', 'done'].includes(r.dl.pace));
});

test('kpiHints: sin Horas el margen es ingreso menos gastos y no hay utilización', () => {
  const on = kpiHints(true), off = kpiHints(false);
  assert.ok(on.utilization && /horas/i.test(on.margin));
  assert.equal(off.utilization, undefined);
  assert.match(off.margin, /^Ingreso menos gastos/);
  for (const k of ['mrr', 'revenue', 'margin', 'receivable', 'churn']) assert.ok(off[k] && !/horas?\b/i.test(off[k]), k + ' no habla de horas');
  assert.equal(kpiHints(), on, 'por defecto, como siempre');
});

test('setupSteps sin Horas: no hay paso de horas y los textos no las nombran', () => {
  const base = { clients: 0, projects: 0, members: 1, entries: 0, invoices: 0 };
  const g = setupSteps(base, () => true, { sample: 'available', hasImport: true, hours: false });
  assert.ok(!g.steps.some(s => s.key === 'time'));
  assert.equal(g.total, 4);
  for (const s of g.steps) assert.ok(!/horas?\b/i.test(s.title + ' ' + s.hint + ' ' + s.cta), s.key + ' no habla de horas');
  const listo = setupSteps({ clients: 1, projects: 1, members: 2, entries: 0, invoices: 1 }, () => true, { hours: false });
  assert.equal(listo.complete, true, 'sin horas cargadas la guía igual se completa');
  assert.ok(setupSteps(base, () => true, { hours: true }).steps.some(s => s.key === 'time'));
  assert.equal(setupSteps(base).total, 5, 'por defecto, como siempre');
});
