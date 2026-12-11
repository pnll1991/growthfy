// El mismo escenario que supabase/tests/71_daily_profitability.test.sql, en los cuatro recorridos de la demo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
globalThis.window = globalThis;
globalThis.location = { search: '?demo', hash: '' };
const today = '2026-11-12', month = '2026-11-01';
const options = { today, currency: 'USD', base: 'ARS' };
const app = { today, hoursOn: true, has: () => true, isEnabled: () => true };
globalThis.Alpine = { store: () => app };
const { modules } = await import('../js/core.js');
const { demoDb } = await import('../js/demo/db.js');
const A = await import('../js/data/agency.js');
const { buildAgencyMetrics } = await import('../js/modules/home.js');
const { buildAgencyReports } = await import('../js/modules/reports.js');
const C = await import('../js/modules/clients.js');
const P = await import('../js/modules/projects.js');
const client = { id: 'cliente', name: 'Cliente', status: 'active', started_on: month };
const project = { id: 'proyecto', name: 'Mensual', client_id: client.id, kind: 'retainer', status: 'active', start_on: month,
  fee_cents: 300000, currency: 'USD', hours_budget_minutes: 1200, pricing: 'fixed', rollover: 'none' };
const entry = (day, cost_rate_cents, billable = true) => ({
  project_id: project.id, member_id: 'm3', date: '2026-11-' + day, minutes: 60, billable, cost_rate_cents, rate_currency: 'ARS',
});

async function scenario(t, missing) {
  const data = {
    clients: [client], projects: [project], project_fee: [],
    fx_rate: [{ on_date: month, currency: 'USD', rate: 1000 }, { on_date: '2026-11-07', currency: 'USD', rate: 1500 }].slice(missing ? 1 : 0),
    time_entry: [entry('07', 15000000), entry('08', 800), entry('08', 800, false), entry('02', 800)],
    expense: [{ project_id: project.id, client_id: client.id, amount_cents: 10000, date: '2026-11-02', currency: 'ARS' }],
  };
  const backup = Object.fromEntries(Object.keys(data).map(k => [k, demoDb[k]]));
  Object.assign(demoDb, data);
  t.after(() => Object.assign(demoDb, backup));
  const home = buildAgencyMetrics(data, month, options);
  const reports = modules.find(m => m.id === 'reports').component();
  reports.rep.data = buildAgencyReports(data, month, today, options);
  const work = await C.demoApi.work(null, client.id, C.clientWorkQuery([project], today, { hours: false, finance: true }));
  const projects = modules.find(m => m.id === 'projects').component();
  Object.assign(projects, { clients: [client], projects: [project], draft: P.draftFrom(project) });
  await projects.loadDetail();
  assert.equal(projects.det.error || projects.det.financeError, '');
  return { home, reports, project: projects.det.profit[0], client: work.profit.rows[0] };
}

test('las cuatro pantallas coinciden en el redondeo por carga, el cambio del día y el ingreso a la fecha', async t => {
  const { home, reports, project: p, client: c } = await scenario(t, false);
  const cost = 10000 + 1 + 1 + 1 + 10;
  assert.deepEqual([home.cost_cents, reports.totals.cost, p.cost, c.cost], Array(4).fill(cost));
  const margin = 120000 - cost;
  assert.deepEqual([home.margin_to_date_cents, reports.totals.margin, reports.clientRows[0].margin_cents, p.margin, c.margin_to_date], Array(5).fill(margin));
  assert.equal(reports.d.clients[0].revenue_cents, 300000, 'se conserva el ingreso del mes entero');
  assert.equal(reports.clientRows[0].revenue_cents, 120000, 'la tabla y el CSV usan el ingreso a la fecha');
});

test('una cotización posterior no cubre el día 2 y el aviso de cada pantalla identifica moneda y fecha', async t => {
  const { home, reports, project: p, client: c } = await scenario(t, true);
  assert.deepEqual([home.cost_cents, reports.totals.cost, p.cost, c.cost], Array(4).fill(10002));
  for (const row of [home, reports.months[0], p, c]) {
    assert.deepEqual(row.missing_rates, [{ date: '2026-11-02', currency: 'USD' }]);
    assert.match(A.missingRateText(row.missing_rates), /USD al 02\/11\/2026/);
  }
  assert.match(reports.missingRateText, /USD al 02\/11\/2026/);
});
