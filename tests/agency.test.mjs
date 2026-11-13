// node --test tests/  — cálculos de agencia (js/data/agency.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../js/data/agency.js';

test('períodos', () => {
  assert.equal(A.periodOf('2026-11-17'), '2026-11-01');
  assert.equal(A.addMonths('2026-11-01', 2), '2027-01-01');
  assert.equal(A.addMonths('2026-01-01', -1), '2025-12-01');
  assert.equal(A.periodEnd('2028-02-01'), '2028-02-29');
  assert.deepEqual(A.periodsBetween('2026-10-15', '2026-12-02'), ['2026-10-01', '2026-11-01', '2026-12-01']);
  assert.equal(A.elapsedShare('2026-11-01', '2026-11-15'), 0.5);
  assert.equal(A.elapsedShare('2026-11-01', '2026-10-31'), 0);
  assert.equal(A.workdays('2026-11-02', '2026-11-08'), 5);
});

test('dinero y conversión', () => {
  assert.equal(A.toCents('1.234,56'), 123456);
  assert.equal(A.toCents('1234.5'), 123450);
  assert.equal(A.toCents(''), null);
  assert.equal(A.toCents('9.000'), 900000, 'punto de miles es-AR');
  assert.equal(A.toCents('1.250.000'), 125000000);
  assert.equal(A.toCents('1.5'), 150, 'un punto con 1 decimal sigue siendo decimal');
  // un solo formato para los campos de dinero, y siempre vuelve a leerse igual
  assert.equal(A.centsToInput(140000000), '1.400.000');
  assert.equal(A.centsToInput(150050), '1.500,5');
  assert.equal(A.centsToInput(900000, 2), '9.000,00');
  assert.equal(A.centsToInput(null), '');
  for (const c of [0, 5, 150050, 123456789, -4250]) for (const d of [0, 2]) assert.equal(A.toCents(A.centsToInput(c, d)), c);
  const rates = [{ currency: 'USD', on_date: '2026-10-01', rate: 1400 }, { currency: 'USD', on_date: '2026-11-01', rate: 1500 }];
  const ctx = { rates, base: 'ARS', date: '2026-11-10' };
  assert.equal(A.convert(10000, 'USD', 'ARS', ctx), 15000000);
  assert.equal(A.convert(15000000, 'ARS', 'USD', ctx), 10000);
  assert.equal(A.convert(100, 'EUR', 'ARS', ctx), null, 'sin cotización no inventa');
  assert.equal(A.rateOn(rates, 'USD', '2026-10-20', 'ARS'), 1400);
});

test('duraciones', () => {
  assert.equal(A.parseDuration('1:30'), 90);
  assert.equal(A.parseDuration('1,5'), 90);
  assert.equal(A.parseDuration('2h'), 120);
  assert.equal(A.parseDuration('1h 15m'), 75);
  assert.equal(A.parseDuration('45m'), 45);
  assert.equal(A.parseDuration('abc'), null);
  assert.equal(A.fmtDuration(605), '10:05');
});

const retainer = { id: 'p1', client_id: 'c1', kind: 'retainer', status: 'active', currency: 'USD', fee_cents: 80000, pricing: 'fixed',
  hours_budget_minutes: 1200, rollover: 'none', start_on: '2026-09-01', end_on: null };
const e = (date, minutes, extra = {}) => ({ project_id: 'p1', member_id: 'u1', date, minutes, billable: true, cost_rate_cents: 600000, rate_currency: 'ARS', ...extra });

test('consumo del retainer y ritmo', () => {
  const entries = [e('2026-11-03', 600), e('2026-11-10', 360)];   // 16 h de 20
  const r = A.retainerPeriod(retainer, '2026-11-01', entries, { today: '2026-11-12' });
  assert.equal(r.used, 960); assert.equal(r.available, 1200); assert.equal(r.burn_pct, 80);
  assert.equal(r.pace, 'warn');
  const over = A.retainerPeriod(retainer, '2026-11-01', [...entries, e('2026-11-11', 300)], { today: '2026-11-12' });
  assert.equal(over.pace, 'over');
  const calm = A.retainerPeriod(retainer, '2026-11-01', [e('2026-11-03', 300)], { today: '2026-11-20' });
  assert.equal(calm.pace, 'ok');
});

test('rollover', () => {
  const entries = [e('2026-10-05', 900)];   // octubre: usó 15 h de 20 → sobran 5 h
  const next = { ...retainer, rollover: 'next_month' }, capped = { ...retainer, rollover: 'capped', rollover_cap_minutes: 120 };
  assert.equal(A.retainerPeriod(next, '2026-11-01', entries).rollover_in, 300);
  assert.equal(A.retainerPeriod(capped, '2026-11-01', entries).rollover_in, 120);
  assert.equal(A.retainerPeriod(retainer, '2026-11-01', entries).rollover_in, 0);
  assert.equal(A.retainerPeriod(next, '2026-09-01', entries).rollover_in, 0, 'el primer mes no hereda');
});

test('fee vigente con ajustes', () => {
  const fees = [{ project_id: 'p1', effective_on: '2026-09-01', fee_cents: 80000 }, { project_id: 'p1', effective_on: '2026-11-01', fee_cents: 90000 }];
  assert.equal(A.feeFor(retainer, '2026-10-01', fees), 80000);
  assert.equal(A.feeFor(retainer, '2026-12-01', fees), 90000);
});

test('ingreso reconocido de proyectos puntuales', () => {
  const fixed = { id: 'p2', kind: 'one_off', pricing: 'fixed', fee_cents: 100000, start_on: '2026-09-10', end_on: '2026-11-20', currency: 'USD' };
  const parts = ['2026-09-01', '2026-10-01', '2026-11-01'].map(p => A.revenueFor(fixed, p, []));
  assert.deepEqual(parts, [33333, 33333, 33334]);
  assert.equal(A.revenueFor(fixed, '2026-12-01', []), 0);
  const hourly = { id: 'p3', kind: 'one_off', pricing: 'hourly', hourly_rate_cents: 3000, currency: 'USD', start_on: '2026-11-01' };
  assert.equal(A.revenueFor(hourly, '2026-11-01', [e('2026-11-02', 90, { project_id: 'p3' }), e('2026-11-03', 60, { project_id: 'p3', billable: false })]), 4500);
  const capped = { ...hourly, id: 'p4', pricing: 'capped', hours_budget_minutes: 120 };
  const ce = [e('2026-10-02', 90, { project_id: 'p4' }), e('2026-11-02', 90, { project_id: 'p4' })];
  assert.equal(A.revenueFor(capped, '2026-10-01', ce), 4500);
  assert.equal(A.revenueFor(capped, '2026-11-01', ce), 1500, 'el tope corta lo que excede');
});

test('rentabilidad, MRR y pass-through', () => {
  const rates = [{ currency: 'USD', on_date: '2026-01-01', rate: 1000 }];
  const entries = [e('2026-11-03', 600)];   // 10 h × ARS 6.000 = ARS 60.000 = USD 60
  const expenses = [
    { client_id: 'c1', project_id: 'p1', date: '2026-11-05', amount_cents: 2000, currency: 'USD', pass_through: false },
    { client_id: 'c1', project_id: 'p1', date: '2026-11-05', amount_cents: 500000, currency: 'USD', pass_through: true },
  ];
  const r = A.profitability([retainer], ['2026-11-01'], 'USD', { rates, base: 'ARS', entries, expenses });
  assert.equal(r.revenue, 80000); assert.equal(r.labor, 6000); assert.equal(r.expenses, 2000);
  assert.equal(r.margin, 72000); assert.equal(r.margin_pct, 90); assert.equal(r.effective_rate, 8000);
  const agg = A.profitability([retainer], ['2026-11-01'], 'USD', { rates, base: 'ARS', entries: [{ project_id: 'p1', date: '2026-11-01', minutes: 600, labor_cents: 6000000, rate_currency: 'ARS' }], expenses });
  assert.equal(agg.labor, 6000, 'filas agregadas de project_usage con labor_cents');
  assert.equal(A.mrr([retainer, { ...retainer, id: 'x', status: 'paused' }], '2026-11-01', 'USD', { rates }).mrr, 80000);
  assert.equal(A.mrr([retainer], '2026-11-01', 'ARS', { rates, base: 'ARS' }).mrr, 80000000);
});

test('utilización', () => {
  const members = [{ id: 'u1', weekly_capacity_minutes: 2400 }];
  const u = A.utilization(members, [e('2026-11-02', 1200), e('2026-11-03', 240, { billable: false })], '2026-11-02', '2026-11-06');
  assert.equal(u.total.capacity, 2400); assert.equal(u.total.logged, 1440);
  assert.equal(u.total.utilization_pct, 60); assert.equal(u.total.billable_pct, 50);
});

test('facturas', () => {
  const lines = [{ quantity: 1, unit_cents: 80000 }, { quantity: 2.5, unit_cents: 3000 }];
  assert.deepEqual(A.invoiceTotals(lines, 21), { subtotal_cents: 87500, tax_cents: 18375, total_cents: 105875 });
  const inv = { status: 'issued', total_cents: 1000, paid_cents: 0, due_date: '2026-11-01' };
  assert.equal(A.invoiceDisplayStatus(inv, '2026-11-02'), 'overdue');
  assert.equal(A.invoiceDisplayStatus(inv, '2026-11-02', 5), 'issued');
  assert.equal(A.invoiceDisplayStatus({ ...inv, paid_cents: 400, due_date: '2026-12-01' }, '2026-11-02'), 'partial');
  assert.equal(A.invoiceDisplayStatus({ ...inv, paid_cents: 1000 }, '2026-11-02'), 'paid');
  assert.equal(A.daysOverdue(inv, '2026-11-11'), 10);
});

test('CUIT y churn', () => {
  assert.equal(A.validCuit('20-17254359-7'), true);
  assert.equal(A.validCuit('30-71234567-0'), false);
  assert.equal(A.fmtCuit('20172543597'), '20-17254359-7');
  const clients = [{ started_on: '2026-01-01' }, { started_on: '2026-02-01', churned_on: '2026-11-10' }, { started_on: '2026-11-05' }];
  assert.deepEqual(A.churn(clients, '2026-11-01'), { at_start: 2, lost: 1, churn_pct: 50 });
});

test('usageToEntries reparte sin perder centavos', () => {
  const rows = [{ project_id: 'p1', period: '2026-11-01', minutes: 90, billable_minutes: 60, labor_cents: 1001, rate_currency: 'ARS' },
    { project_id: 'p1', period: '2026-11-01', minutes: 30, billable_minutes: 30, labor_cents: null, rate_currency: 'ARS' }];
  const e = A.usageToEntries(rows);
  assert.equal(e.length, 3);
  assert.equal(A.sum(e, x => x.minutes), 120);
  assert.equal(A.laborCost(e), 1001);
  assert.equal(A.retainerPeriod(retainer, '2026-11-01', e).used, 120);
});

test('Fase 2: semanas y capacidad', () => {
  assert.equal(A.weekStart('2026-11-05'), '2026-11-02');
  assert.equal(A.weekStart('2026-11-08'), '2026-11-02', 'domingo → lunes anterior');
  assert.deepEqual(A.weeksFrom('2026-11-05', 2), ['2026-11-02', '2026-11-09']);
  const g = A.capacityGrid([{ id: 'u1', weekly_capacity_minutes: 2400 }], [{ member_id: 'u1', week_start: '2026-11-02', minutes: 1500 }, { member_id: 'u1', week_start: '2026-11-02', minutes: 1200 }], ['2026-11-02']);
  assert.deepEqual(g.get('u1').get('2026-11-02'), { planned: 2700, capacity: 2400, free: -300, over: true });
});

test('Fase 2: pipeline, propuestas y KPIs', () => {
  const deals = [
    { stage: 'qualified', value_cents: 100000, currency: 'USD', probability: 25, created_at: '2026-10-01' },
    { stage: 'won', value_cents: 50000, currency: 'USD', probability: 100, created_at: '2026-10-01', won_at: '2026-10-11' },
    { stage: 'lost', value_cents: 50000, currency: 'USD', probability: 0, created_at: '2026-10-01', lost_at: '2026-10-21' },
  ];
  const s = A.pipelineStats(deals, 'USD');
  assert.equal(s.open_count, 1); assert.equal(s.weighted_monthly_cents, 25000); assert.equal(s.weighted_one_off_cents, 0); assert.equal(s.win_rate_pct, 50); assert.equal(s.avg_days_to_close, 15);
  assert.deepEqual(A.proposalTotals([{ kind: 'retainer', quantity: 1, unit_cents: 80000 }, { kind: 'one_off', quantity: 2, unit_cents: 1000 }]), { monthly_cents: 80000, one_off_cents: 2000 });
  assert.equal(A.proposalDisplayStatus({ status: 'sent', valid_until: '2026-11-01' }, '2026-11-02'), 'expired');
  const k = A.kpiDerived({ spend_cents: 10000, impressions: 1000, clicks: 50, leads: 10, conversions: 0, revenue_cents: 40000 });
  assert.equal(k.ctr_pct, 5); assert.equal(k.cpl_cents, 1000); assert.equal(k.cpa_cents, null); assert.equal(k.roas, 4);
  assert.deepEqual(A.kpiSum([{ spend_cents: 1, leads: null }, { spend_cents: 2, leads: 3 }]).leads, 3);
});

test('Fase 2: movimientos de MRR, realización y sobreservicio', () => {
  const p = (id, client_id, fee, start, extra = {}) => ({ id, client_id, kind: 'retainer', status: 'active', currency: 'USD', fee_cents: fee, start_on: start, end_on: null, hours_budget_minutes: 600, ...extra });
  const projects = [p('a', 'c1', 1000, '2026-10-01'), p('b', 'c2', 2000, '2026-11-01'), p('c', 'c3', 500, '2026-09-01', { status: 'cancelled', end_on: '2026-10-31' })];
  const fees = [{ project_id: 'a', effective_on: '2026-10-01', fee_cents: 800 }, { project_id: 'a', effective_on: '2026-11-01', fee_cents: 1000 }];
  assert.deepEqual(A.mrrMovements(projects, '2026-11-01', 'USD', { fees }), { new: 2000, expansion: 200, contraction: 0, churned: 500 });
  const entries = [{ project_id: 'a', date: '2026-11-03', minutes: 120, bill_rate_cents: 3000, rate_currency: 'USD' }];
  assert.equal(A.realization(9000, entries, 'USD'), 150);
  assert.equal(A.overservice(projects[0], '2026-11-01', [{ project_id: 'a', date: '2026-11-03', minutes: 700 }]), 100);
});

test('pipeline: nunca suma lo mensual con lo puntual, y los cerrados cuentan aunque estén archivados', () => {
  const deals = [
    { stage: 'lead', value_cents: 100000, value_kind: 'monthly', currency: 'USD', probability: 10, created_at: '2026-10-01' },
    { stage: 'negotiation', value_cents: 600000, value_kind: 'one_off', currency: 'USD', probability: 50, created_at: '2026-10-01' },
    { stage: 'won', value_cents: 20000, value_kind: 'monthly', currency: 'USD', created_at: '2026-10-01', won_at: '2026-10-10', archived_at: '2026-10-20' },
    { stage: 'lost', value_cents: 5000, value_kind: 'monthly', currency: 'USD', created_at: '2026-10-01', lost_at: '2026-10-12' },
  ];
  const s = A.pipelineStats(deals, 'USD');
  assert.equal(s.open_monthly_cents, 100000); assert.equal(s.open_one_off_cents, 600000);
  assert.equal(s.weighted_monthly_cents, 10000); assert.equal(s.weighted_one_off_cents, 300000);
  assert.equal(s.won_count, 1); assert.equal(s.won_monthly_cents, 20000); assert.equal(s.win_rate_pct, 50);
  assert.equal('open_cents' in s, false);
});

test('personas con la invitación pendiente no cuentan para capacidad ni utilización', () => {
  const members = [{ id: 'a', weekly_capacity_minutes: 2400, auth_user_id: 'x' }, { id: 'b', weekly_capacity_minutes: 2400, auth_user_id: null }, { id: 'c', weekly_capacity_minutes: 2400 }];
  assert.equal(A.utilization(members, [], '2026-11-02', '2026-11-06').rows.length, 2);
  assert.deepEqual([...A.capacityGrid(members, [], ['2026-11-02']).keys()], ['a', 'c']);
});

test('margen a la fecha: el mes en curso prorratea lo fijo; el mes cerrado queda igual', () => {
  const rates = [{ currency: 'USD', on_date: '2026-01-01', rate: 1000 }];
  const entries = [e('2026-11-03', 600)];   // costo USD 60 en el mes
  const ctx = { rates, base: 'ARS', entries, expenses: [], today: '2026-11-15' };
  const r = A.profitabilityToDate([retainer], '2026-11-01', 'USD', ctx);
  assert.equal(r.in_progress, true); assert.equal(r.revenue, 80000);
  assert.equal(r.revenue_to_date, 40000, 'mitad del mes → mitad del fee');
  assert.equal(r.margin_to_date, 40000 - 6000);
  const closed = A.profitabilityToDate([retainer], '2026-10-01', 'USD', { ...ctx, entries: [] });
  assert.equal(closed.in_progress, false); assert.equal(closed.revenue_to_date, closed.revenue);
});

// ---------------------------------------------------------------- Configuración sin Horas (js/modules/agency.js; importa core.js, que lee window/location)
test('Configuración sin Horas: umbrales que se ocultan y aviso al apagar el módulo', async () => {
  globalThis.window ??= globalThis;
  globalThis.location ??= { search: '?demo', hash: '' };
  const { ALERT_RULES, HOURS_ALERT_KEYS, alertRulesFor, hoursOffNote, alertProblem, ALERT_DEFAULTS } = await import('../js/modules/agency.js');
  assert.equal(alertRulesFor(true), ALERT_RULES); assert.equal(alertRulesFor(), ALERT_RULES);
  assert.deepEqual(alertRulesFor(false).map(r => r.key), ['invoice_overdue_grace_days', 'contract_notice_days', 'adjust_notice_days']);
  assert.ok(HOURS_ALERT_KEYS.every(k => ALERT_RULES.some(r => r.key === k)), 'las claves de horas existen');
  for (const r of alertRulesFor(false)) assert.ok(!/horas?\b/i.test(r.label + ' ' + r.hint), r.key + ' no habla de horas');
  assert.equal(alertProblem(ALERT_DEFAULTS), '', 'lo guardado sigue validando entero aunque no se muestre');
  const ids = ['home', 'projects', 'time', 'capacity', 'reports'];
  assert.equal(hoursOffNote(ids, []), '', 'Horas prendido: sin aviso');
  assert.match(hoursOffNote(ids, ['time']), /^Capacidad planifica horas por persona/);
  assert.equal(hoursOffNote(ids, ['time', 'capacity']), '', 'Capacidad también apagado: nada que avisar');
  assert.equal(hoursOffNote(['home', 'time'], ['time']), '', 'sin módulo Capacidad');
  assert.equal(hoursOffNote(['home', 'capacity'], ['time']), '', 'sin módulo Horas');
});
