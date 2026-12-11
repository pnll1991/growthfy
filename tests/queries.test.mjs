// Contratos de los adaptadores reales del navegador. El doble solo implementa
// el transporte de Supabase. Las reglas SQL se prueban en 68_invoice_draft.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const db = {};
const app = { tenant: { id: 'A' }, me: { id: 'ana' }, today: '2026-12-11', hoursOn: true, has: () => true, hasAny: () => true, isEnabled: () => true };
globalThis.window = { APP_CONFIG: { SUPABASE_URL: 'https://example.invalid', SUPABASE_ANON_KEY: 'test' },
  supabase: { createClient: () => db }, Alpine: { store: () => app } };
globalThis.location = { search: '', hash: '', pathname: '/' };
const { fetchAll, usageRanges } = await import('../js/queries.js');
const { realApi } = await import('../js/modules/invoices.js');
await import('../js/modules/tasks.js');
const { modules } = await import('../js/core.js');

test('el editor y la impresión respetan el orden guardado y conservan el de los documentos antiguos', () => {
  const page = modules.find(m => m.id === 'invoices').component();
  page.lines = [
    { invoice_id: 'i', id: 'b', line_no: 2 }, { invoice_id: 'i', id: 'z', line_no: 1 },
    { invoice_id: 'anterior', id: 'c' }, { invoice_id: 'anterior', id: 'a' },
  ];
  assert.deepEqual(page.linesOf('i').map(l => l.id), ['z', 'b']);
  assert.deepEqual(page.linesOf('anterior').map(l => l.id), ['c', 'a']);
});

test('guardar cambios manda una sola operación, con los ids originales y sin totales calculados por el navegador', async () => {
  const calls = [];
  db.rpc = async (name, args) => { calls.push({ name, args }); return { data: 'draft' }; };
  const line = { description: 'Diseño', quantity: 1, unit_cents: 4000, kind: 'expense', expense_id: 'x', amount_cents: 1, id: 'nuevo' };
  const id = await realApi.saveDraft({ id: 'draft', client_id: 'c', currency: 'ARS', fiscal_type: 'A', tax_pct: 21, lines: [line],
    status: 'paid', tenant_id: 'B', notes: '  a revisar  ' }, [{ id: 'anterior' }]);
  assert.equal(id, 'draft');
  assert.deepEqual(calls, [{ name: 'save_invoice_draft', args: {
    p_invoice_id: 'draft', p_expected_line_ids: ['anterior'],
    p_header: { client_id: 'c', billing_entity_id: null, currency: 'ARS', fiscal_type: 'A', tax_pct: 21, issue_date: null, due_date: null,
      notes: 'a revisar', fiscal_number: null, cae: null },
    p_lines: [{ description: 'Diseño', quantity: 1, unit_cents: 4000, kind: 'expense', expense_id: 'x', project_id: null, period: null }],
  } }]);
});

test('si el servidor no tiene la operación, no intenta reemplazar el detalle por partes', async () => {
  let calls = 0;
  db.rpc = async (_, params) => {
    calls++;
    assert.equal(params.p_invoice_id, null);
    assert.deepEqual(params.p_expected_line_ids, []);
    return { error: { code: 'PGRST202', message: 'save_invoice_draft' } };
  };
  await assert.rejects(realApi.saveDraft({ lines: [] }), { code: 'PGRST202' });
  assert.equal(calls, 1);
});

test('paginación con tope menor al pedido y rechazo de resultados parciales si falla una página', async () => {
  const pages = [];
  const build = () => ({ range(from, to) {
    pages.push([from, to]);
    return { data: [1, 2, 3, 4, 5].slice(from, from + 2), count: 5 };
  } });
  assert.deepEqual(await fetchAll(build), [1, 2, 3, 4, 5]);
  assert.deepEqual(pages, [[0, 999], [2, 1001], [4, 1003]]);
  await assert.rejects(fetchAll(() => ({ range: i => i ? { error: new Error('sin red') } : { data: [1], count: 2 } })), /sin red/);
});

test('los tramos respetan los límites de project_usage, sin huecos ni duplicación en los extremos', () => {
  const ranges = usageRanges('2000-01-01', '2027-12-12', ['p']);
  assert.deepEqual(ranges.map(r => [r.p_from, r.p_to]), [
    ['2018-01-01', '2027-12-12'], ['2008-01-01', '2017-12-31'], ['2000-01-01', '2007-12-31'],
  ]);
  assert.deepEqual(usageRanges('2020-02-29', '2020-02-29'), [{ p_from: '2020-02-29', p_to: '2020-02-29', p_project_ids: null }]);
});

test('Tareas muestra todas las horas y pregunta solo si la persona asignada no registró ninguna', async () => {
  const task = { id: 't', project_id: 'p', assigned_to: 'ana', title: 'Diseño' };
  const page = modules.find(m => m.id === 'tasks').component();
  page.tasks = [task];
  page.projects = [{ id: 'p', status: 'active' }];
  const rows = Array.from({ length: 1001 }, (_, index) => ({
    task_id: index === 1000 ? 't' : 'otra', project_id: 'p', member_id: 'ana', period: '2026-11-01', minutes: 35, billable_minutes: 20,
  }));
  db.rpc = (name, args) => ({ range(start, end) {
    assert.equal(name, 'project_usage');
    assert.deepEqual(args.p_project_ids, ['p']);
    const data = rows.filter(r => r.period >= args.p_from && r.period <= args.p_to);
    return { data: data.slice(start, end + 1), count: data.length };
  } });
  await page.loadLogged('t');
  assert.equal(page.logged, 35);
  await page.maybeAskHours(task);
  assert.equal(page.doneAsk, null);
  rows.at(-1).member_id = 'otra';
  await page.maybeAskHours(task);
  assert.equal(page.doneAsk?.task.id, task.id);
});

test('Clientes usa el costo diario de la RPC y conserva las horas si no puede leer la rentabilidad', async () => {
  await import('../js/modules/clients.js');
  const page = modules.find(m => m.id === 'clients').component();
  page.cid = 'cliente';
  page.projects = [{ id: 'proyecto', client_id: page.cid, kind: 'retainer' }];
  let fail = false;
  db.rpc = (name, args) => {
    if (name === 'project_usage') return { range: () => ({ data: [
      { project_id: 'proyecto', period: '2026-12-01', minutes: 60, billable_minutes: 60, labor_cents: 15000000, rate_currency: 'ARS' },
    ], count: 1 }) };
    assert.equal(name, 'agency_profitability');
    assert.deepEqual(args, { p_from: '2026-09-01', p_to: app.today, p_client_id: page.cid, p_project_id: null });
    if (fail) return { error: new Error('Sin conexión') };
    return { data: { currency: 'USD', months: [{ period: '2026-12-01', cost: 10000, in_progress: true, missing_rates: [] }] } };
  };
  await page.loadWork();
  assert.equal(page.profit.currency, 'USD');
  assert.equal(page.profit.rows[0].cost, 10000);
  fail = true;
  await page.loadWork(true);
  assert.equal(page.profit, null);
  assert.match(page.profitError, /Sin conexión/);
  assert.equal(page.work.entries[0].minutes, 60);
});

test('una reasignación conserva el historial sin atribuirle al nuevo agente la ejecución del anterior', () => {
  const page = modules.find(m => m.id === 'tasks').component();
  page.original = { id: 't1', assigned_to: 'nuevo', status: 'pending' };
  page.members = [{ id: 'nuevo', kind: 'ai', name: 'Editor' }];
  page.aiRuns = [{ id: 'r1', agent_id: 'anterior', task_id: 't1', requested_at: '2026-12-10', status: 'working' }];
  assert.equal(page.aiBadge(page.original), null);
  assert.equal(page.aiRun, null);
  assert.match(page.aiLine, /no hay una ejecución registrada/);
  assert.equal(page.aiHistory.length, 1);
  page.aiRuns[0].status = 'canceled';
  page.aiRuns.push({ id: 'r2', agent_id: 'nuevo', task_id: 't1', requested_at: '2026-12-11', status: 'working' });
  assert.equal(page.aiBadge(page.original).status, 'working');
  assert.equal(page.aiRun.id, 'r2');
});

test('un rechazo al pedir cambios conserva el texto, la versión original y la tarea en revisión', async () => {
  const task = { id: 't1', status: 'review', review_version: 4, assigned_to: 'm' };
  const page = modules.find(m => m.id === 'tasks').component();
  page.original = task;
  page.tasks = [task];
  page.members = [{ id: 'm', name: 'María' }];
  let focused = false;
  page.$nextTick = fn => fn();
  page.$refs = { changes: { focus() { focused = true; } } };
  page.startChanges();
  page.original = { ...task, review_version: 5 }; // actualización automática mientras se escribe
  page.changesText = '  Cambiá el título  ';
  focused = false;
  const requests = [];
  db.rpc = async (name, args) => { requests.push({ name, args }); return { error: { message: 'La revisión cambió.' } }; };
  await page.requestChanges();
  assert.deepEqual(requests, [{ name: 'request_task_changes',
    args: { p_task_id: 't1', p_version: 4, p_message: 'Cambiá el título', p_position: 0 } }]);
  assert.equal(page.tasks[0].status, 'review');
  assert.equal(page.changesText, '  Cambiá el título  ');
  assert.equal(page.changesOpen, true);
  assert.equal(page.reviewError, 'La revisión cambió.');
  assert.ok(focused && !page.aiBusy);
});
