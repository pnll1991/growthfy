// node --test tests/projects.test.mjs — funciones puras del módulo Proyectos (js/modules/projects.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';

// core.js lee window/location al importarse: se simula un navegador mínimo en modo demo.
globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const P = await import('../js/modules/projects.js');
const A = await import('../js/data/agency.js');

const retainer = (extra = {}) => ({ id: 'p1', client_id: 'c1', name: 'Social + Ads', kind: 'retainer', status: 'active', currency: 'ARS', fee_cents: 90000000, pricing: 'fixed',
  hourly_rate_cents: null, hours_budget_minutes: 1200, rollover: 'none', rollover_cap_minutes: null, adjust_index: 'none', adjust_every_months: null, adjust_pct: null,
  next_adjust_on: null, start_on: '2026-06-01', end_on: null, owner_id: 'm2', archived_at: null, ...extra });
const oneOff = (extra = {}) => ({ ...retainer(), id: 'p2', kind: 'one_off', fee_cents: 65000000, hours_budget_minutes: 1440, start_on: '2026-10-01', end_on: '2026-11-15', ...extra });
const e = (project_id, date, minutes, member_id = 'm1') => ({ project_id, date, minutes, member_id, billable: true });

test('fechas de ajuste', () => {
  assert.equal(P.addMonthsDate('2026-01-31', 1), '2026-02-28');
  assert.equal(P.addMonthsDate('2026-11-12', 3), '2027-02-12');
  const p = retainer({ adjust_index: 'ipc', adjust_every_months: 3, next_adjust_on: '2026-11-12' });
  assert.equal(P.nextAdjustAfter(p, '2026-11-01'), '2027-02-12');
  // ajuste muy atrasado: se corre hasta quedar después del mes del ajuste
  assert.equal(P.nextAdjustAfter({ ...p, next_adjust_on: '2026-03-10' }, '2026-11-01'), '2026-12-10');
  assert.equal(P.nextAdjustAfter(retainer(), '2026-11-01'), null, 'sin ajuste no inventa fecha');
});

test('fee sugerido y porcentaje', () => {
  assert.equal(P.suggestFee(140000000, 9), 152600000);
  assert.equal(P.suggestFee(100, 8.5), 109);
  assert.equal(Math.round(P.pctChange(140000000, 152600000) * 10) / 10, 9);
  assert.equal(P.pctChange(0, 100), null);
});

test('inputs de horas y dinero', () => {
  assert.equal(P.minutesToInput(1200), '20');
  assert.equal(P.minutesToInput(1230), '20:30');
  assert.equal(P.minutesToInput(null), '');
  assert.equal(A.centsToInput(140000000), '1.400.000');
  assert.equal(A.centsToInput(150050), '1.500,5');
  for (const [v, c] of [['1.400.000', 140000000], ['1400000', 140000000], ['1.500,50', 150050], ['1500.5', 150050], ['$ 800', 80000]]) assert.equal(A.toCents(v), c, v);
  assert.equal(A.toCents('abc'), null);
  // ida y vuelta
  assert.equal(A.toCents(A.centsToInput(123456789)), 123456789);
});

test('validación (mismas reglas que la base)', () => {
  assert.equal(P.validateProject(retainer()), '');
  assert.match(P.validateProject(retainer({ client_id: null })), /cliente/);
  assert.match(P.validateProject(retainer({ name: 'x' })), /al menos 2/);
  assert.match(P.validateProject(retainer({ fee_cents: 0 })), /fee mensual/);
  assert.match(P.validateProject(retainer({ rollover: 'capped' })), /tope de horas que pasan/);
  assert.match(P.validateProject(retainer({ rollover: 'next_month', hours_budget_minutes: null })), /horas incluidas/);
  assert.match(P.validateProject(retainer({ adjust_index: 'ipc' })), /cada cuántos meses/);
  assert.match(P.validateProject(retainer({ adjust_index: 'ipc', adjust_every_months: 3 })), /próximo ajuste/);
  assert.match(P.validateProject(retainer({ adjust_index: 'fixed_pct', adjust_every_months: 3, next_adjust_on: '2027-01-01' })), /porcentaje/);
  assert.match(P.validateProject(retainer({ end_on: '2026-05-01' })), /anterior al inicio/);
  assert.match(P.validateProject(retainer({ status: 'cancelled' })), /fecha de fin/);
  assert.equal(P.validateProject(oneOff()), '');
  assert.match(P.validateProject(oneOff({ fee_cents: 0 })), /precio total/);
  assert.match(P.validateProject(oneOff({ pricing: 'hourly', fee_cents: 0 })), /tarifa/);
  assert.match(P.validateProject(oneOff({ pricing: 'capped', hourly_rate_cents: 2800000, hours_budget_minutes: null })), /tope de horas/);
  // proyecto interno (horas no facturables): sin precio ni tarifa
  assert.equal(P.validateProject(oneOff({ fee_cents: 0 }), { internal: true }), '');
  assert.match(P.validateProject(oneOff({ fee_cents: 0, name: 'x' }), { internal: true }), /al menos 2/);
});

test('editar un proyecto creado sin fee (MCP create_project): se guarda sin pedir el fee', () => {
  // La base y el MCP aceptan fee 0 y nombres de hasta 160; el formulario pedía fee > 0 (con el fee del mensual bloqueado) y 120 caracteres.
  assert.match(P.validateProject(retainer({ fee_cents: 0 })), /fee mensual/, 'al crear sigue siendo obligatorio');
  assert.equal(P.validateProject(retainer({ fee_cents: 0 }), { feeOptional: true }), '');
  assert.equal(P.validateProject(oneOff({ fee_cents: 0 }), { feeOptional: true }), '');
  assert.match(P.validateProject(oneOff({ pricing: 'hourly', fee_cents: 0 }), { feeOptional: true }), /tarifa/, 'la tarifa la exige la base: sigue');
  assert.equal(P.validateProject(retainer({ name: 'x'.repeat(160) })), '');
  assert.match(P.validateProject(retainer({ name: 'x'.repeat(161) })), /hasta 160/);
  // cuándo el fee es opcional al editar
  assert.equal(P.editFeeOptional({ fee_cents: 90000000 }, { name: 'Otro' }), true, 'el patch no toca el fee (mensual: va por Ajustes de fee)');
  assert.equal(P.editFeeOptional({ fee_cents: 0 }, { fee_cents: 0, name: 'Otro' }), true, 'ya estaba sin fee');
  assert.equal(P.editFeeOptional({ fee_cents: null }, { fee_cents: 0 }), true);
  assert.equal(P.editFeeOptional({ fee_cents: 65000000 }, { fee_cents: 0 }), false, 'sacarle el precio a un proyecto que lo tenía, no');
  // el borrador de un mensual sin fee, con otro nombre y responsable
  const d = { ...P.draftFrom(retainer({ fee_cents: 0 })), name: 'Retainer del MCP', owner_id: 'm3' };
  assert.match(P.rowFromDraft(d).error, /fee mensual/);
  const { row, error } = P.rowFromDraft(d, { feeOptional: true });
  assert.equal(error, undefined); assert.equal(row.name, 'Retainer del MCP'); assert.equal(row.owner_id, 'm3');
});

test('normalizar limpia lo que no aplica', () => {
  const r = P.normalizeProject(oneOff({ rollover: 'capped', rollover_cap_minutes: 60, adjust_index: 'ipc', adjust_every_months: 3, pricing: 'hourly', hourly_rate_cents: 100 }));
  assert.equal(r.rollover, 'none'); assert.equal(r.adjust_index, 'none'); assert.equal(r.fee_cents, 0); assert.equal(r.rollover_cap_minutes, null);
  const t = P.normalizeProject(retainer({ pricing: 'hourly', hourly_rate_cents: 5, adjust_index: 'ipc', adjust_pct: 8, rollover_cap_minutes: 60 }));
  assert.equal(t.pricing, 'fixed'); assert.equal(t.hourly_rate_cents, null); assert.equal(t.adjust_pct, null); assert.equal(t.rollover_cap_minutes, null);
});

test('borrador ↔ fila', () => {
  const p = retainer({ hours_budget_minutes: 1230, rollover: 'capped', rollover_cap_minutes: 240, adjust_index: 'fixed_pct', adjust_every_months: 6, adjust_pct: 7.5, next_adjust_on: '2027-01-01' });
  const { row, error } = P.rowFromDraft(P.draftFrom(p));
  assert.equal(error, undefined);
  for (const k of ['fee_cents', 'hours_budget_minutes', 'rollover_cap_minutes', 'adjust_every_months', 'adjust_pct', 'next_adjust_on']) assert.equal(row[k], p[k], k);
  const bad = P.rowFromDraft({ ...P.draftFrom(p), hours: 'mucho' });
  assert.equal(bad.field, 'hours'); assert.match(bad.error, /20:30/);
  const noFee = P.rowFromDraft({ ...P.draftFrom(p), fee: '' });
  assert.equal(noFee.field, 'fee');
});

test('resumen de tarjeta: retainer', () => {
  const p = retainer({ adjust_index: 'ipc', adjust_every_months: 3, next_adjust_on: '2026-11-10', end_on: '2026-11-30' });
  const s = P.summarize(p, { today: '2026-11-03', entries: [e('p1', '2026-11-02', 1500)] });
  assert.equal(s.used, 1500); assert.equal(s.available, 1200); assert.equal(s.pace, 'over'); assert.equal(s.bar_pct, 100);
  assert.equal(s.adjustDays, 7); assert.equal(s.adjustDue, true); assert.equal(s.ending, true);
  const ok = P.summarize(retainer(), { today: '2026-11-15', entries: [e('p1', '2026-11-02', 300)] });
  assert.equal(ok.pace, 'ok');
  assert.ok(s.risk > ok.risk, 'el que se pasó va primero');
  const done = P.summarize(retainer({ status: 'done', end_on: '2026-10-31' }), { today: '2026-11-03', entries: [] });
  assert.equal(done.live, false); assert.ok(done.risk < ok.risk);
  // sin horas incluidas no hay ritmo
  assert.equal(P.summarize(retainer({ hours_budget_minutes: null }), { today: '2026-11-03', entries: [] }).pace, null);
});

test('resumen de tarjeta: puntual', () => {
  const s = P.summarize(oneOff(), { today: '2026-11-20', entries: [e('p2', '2026-10-10', 600), e('p2', '2026-11-02', 600)] });
  assert.equal(s.used, 1200); assert.equal(s.available, 1440); assert.equal(s.pace, 'warn');
  assert.equal(s.overdue, true); assert.equal(s.endDays, -5); assert.equal(s.elapsed_pct, 100);
});

test('meses del retainer', () => {
  const p = retainer({ start_on: '2026-09-01', rollover: 'next_month' });
  assert.deepEqual(P.periodWindow(p, '2026-11-03'), ['2026-11-01', '2026-10-01', '2026-09-01']);
  assert.equal(P.periodWindow(retainer({ start_on: '2025-01-01' }), '2026-11-03').length, 6);
  assert.deepEqual(P.periodWindow(retainer({ start_on: '2026-01-01', end_on: '2026-08-31' }), '2026-11-03')[0], '2026-08-01');
  assert.deepEqual(P.periodWindow(retainer({ start_on: '2026-12-01' }), '2026-11-03'), []);
  const fees = [{ project_id: 'p1', effective_on: '2026-09-01', fee_cents: 80000000 }, { project_id: 'p1', effective_on: '2026-11-01', fee_cents: 90000000 }];
  const rows = P.computePeriods(p, P.periodWindow(p, '2026-11-03'), [e('p1', '2026-10-05', 1000), e('p1', '2026-11-02', 900)], fees, { '2026-10-01': 'inv1' });
  assert.deepEqual(rows.map(r => [r.period, r.fee_cents, r.rollover_in, r.used, r.invoice_id]), [
    ['2026-11-01', 90000000, 200, 900, null], ['2026-10-01', 80000000, 1200, 1000, 'inv1'], ['2026-09-01', 80000000, 0, 0, null]]);
  // la vista usa el mismo cálculo de ritmo que agency.retainerPeriod
  const v = P.periodView(p, rows[0], { today: '2026-11-03' });
  const ref = A.retainerPeriod(p, '2026-11-01', [e('p1', '2026-10-05', 1000), e('p1', '2026-11-02', 900)], { today: '2026-11-03', fees });
  assert.equal(v.available, ref.available); assert.equal(v.burn_pct, ref.burn_pct); assert.equal(v.pace, ref.pace);
});

test('horas por persona y mes sugerido de ajuste', () => {
  assert.deepEqual(P.hoursByMember([e('p1', '2026-11-01', 60, 'a'), e('p1', '2026-11-02', 120, 'b'), { ...e('p1', '2026-11-03', 30, 'a'), billable: false }]),
    [{ member_id: 'b', minutes: 120, billable: 120 }, { member_id: 'a', minutes: 90, billable: 60 }]);
  const p = retainer({ next_adjust_on: '2027-01-15' });
  assert.equal(P.suggestedEffective(p, [], '2026-11-03'), '2027-01-01');
  assert.equal(P.suggestedEffective(retainer({ next_adjust_on: '2026-10-20' }), [], '2026-11-03'), '2026-11-01');
  assert.equal(P.suggestedEffective(retainer(), [{ project_id: 'p1', effective_on: '2026-11-01' }], '2026-11-03'), '2026-12-01');
});

test('ajuste de fee vencido: no lo es si ya hay un fee desde el mes del ajuste (adjustApplied)', () => {
  const p = retainer({ adjust_index: 'ipc', adjust_every_months: 3, next_adjust_on: '2026-10-29' });
  const old = [{ project_id: 'p1', effective_on: '2026-06-01', fee_cents: 80000000 }];
  const applied = [...old, { project_id: 'p1', effective_on: '2026-11-01', fee_cents: 90000000 }];
  assert.equal(P.adjustApplied(p, old), false);
  assert.equal(P.adjustApplied(p, applied), true, 'un fee desde noviembre cubre el ajuste de octubre');
  assert.equal(P.adjustApplied(p, [{ project_id: 'otro', effective_on: '2026-11-01' }]), false);
  assert.equal(P.adjustApplied(retainer(), applied), false, 'sin próximo ajuste no hay nada aplicado');
  const today = '2026-11-04';
  const vencido = P.summarize(p, { today, entries: [], fees: old });
  assert.equal(vencido.adjustDays, -6); assert.equal(vencido.adjustApplied, false);
  const ok = P.summarize(p, { today, entries: [], fees: applied });
  assert.equal(ok.adjustApplied, true); assert.equal(ok.adjustDays, null); assert.equal(ok.adjustDue, false);
});

test('alerta fee_adjust_due: no se dispara si el ajuste ya está aplicado', async () => {
  const { computeAlerts } = await import('../js/data/alerts.js');
  const p = retainer({ adjust_index: 'ipc', adjust_every_months: 3, next_adjust_on: '2026-10-29' });
  const run = fees => computeAlerts({ projects: [p], project_fee: fees, clients: [{ id: 'c1', name: 'X' }] }, { id: 'm2', permissions: ['proyectos:manage', 'proyectos:fees'] }, { today: '2026-11-04' })
    .filter(a => a.rule === 'fee_adjust_due');
  assert.equal(run([{ project_id: 'p1', effective_on: '2026-06-01', fee_cents: 1 }]).length, 1);
  assert.equal(run([{ project_id: 'p1', effective_on: '2026-06-01', fee_cents: 1 }, { project_id: 'p1', effective_on: '2026-11-01', fee_cents: 2 }]).length, 0);
});

test('cambiar el estado no revalida rollover ni ajuste (pausar un retainer con el ajuste incompleto)', () => {
  const roto = retainer({ adjust_index: 'usd', adjust_every_months: null, next_adjust_on: '2026-10-31' });
  assert.match(P.validateProject(roto), /cada cuántos meses/);
  assert.equal(P.validateProject({ ...roto, status: 'paused' }, { skipContract: true }), '');
  assert.equal(P.isStatusPatch({ status: 'paused' }), true);
  assert.equal(P.isStatusPatch({ status: 'done', end_on: '2026-11-03' }), true);
  assert.equal(P.isStatusPatch({ archived_at: 'x' }), true);
  assert.equal(P.isStatusPatch({ status: 'paused', name: 'otro' }), false);
  assert.equal(P.isStatusPatch({}), false);
  // terminar sigue pidiendo la fecha de fin
  assert.match(P.validateProject({ ...roto, status: 'done' }, { skipContract: true }), /fecha de fin/);
});

test('meses cerrados: sin semáforo de ritmo; el mes en curso sí', () => {
  const p = retainer({ start_on: '2026-09-01' });
  const closed = P.periodView(p, { period: '2026-10-01', fee_cents: 1, included: 1200, rollover_in: 0, used: 1100 }, { today: '2026-11-04' });
  assert.equal(closed.closed, true); assert.equal(closed.pace, null); assert.equal(closed.result, 'ok');
  const over = P.periodView(p, { period: '2026-10-01', fee_cents: 1, included: 1200, rollover_in: 0, used: 1300 }, { today: '2026-11-04' });
  assert.equal(over.result, 'over'); assert.equal(over.pace, null);
  const cur = P.periodView(p, { period: '2026-11-01', fee_cents: 1, included: 1200, rollover_in: 0, used: 1100 }, { today: '2026-11-04' });
  assert.equal(cur.closed, false); assert.equal(cur.pace, 'warn'); assert.equal(cur.result, null);
});

test('la rentabilidad de un proyecto en pausa conserva el ingreso de los meses cerrados', async t => {
  const { modules } = await import('../js/core.js');
  const previous = window.Alpine;
  t.after(() => { if (previous) window.Alpine = previous; else delete window.Alpine; });
  const app = { today: '2026-12-11', hoursOn: true, has: perm => ['proyectos:view', 'finanzas:view', 'proyectos:fees'].includes(perm) };
  window.Alpine = { store: () => app };
  const page = modules.find(m => m.id === 'projects').component();
  const p = retainer({ id: 'mensual-pausado', currency: 'USD', fee_cents: 100000, status: 'paused' });
  page.projects = [p];
  page.draft = P.draftFrom(p);
  await page.loadDetail();
  assert.equal(page.det.error || page.det.financeError, '');
  assert.deepEqual(page.det.profit.map(r => r.revenue), [0, 100000, 100000, 100000]);
  assert.equal(page.det.profitTotal.revenue, 300000);
});

// ---------------------------------------------------------------- corregir el fee (public.correct_project_fee)
const { table, setDemoPersona } = await import('../js/demo/db.js');
const fails = async (fn, re) => assert.rejects(fn, e => { assert.match(e.message, re); return true; });

test('feeTramo: el vigente hoy (o el primero si no empezó), hasta el mes antes del siguiente', () => {
  const p = retainer({ start_on: '2026-06-01' }), f = (id, effective_on, fee_cents) => ({ id, project_id: 'p1', effective_on, fee_cents });
  const fees = [f('a', '2026-06-01', 90000000), f('b', '2026-12-01', 99000000), f('x', '2026-01-01', 1)].map((x, i) => (i === 2 ? { ...x, project_id: 'otro' } : x));
  assert.deepEqual(P.feeTramo(p, fees, '2026-11-12'), { fee_id: 'a', from: '2026-06-01', to: '2026-11-01', old_cents: 90000000 });
  assert.deepEqual(P.feeTramo(p, fees, '2027-02-01'), { fee_id: 'b', from: '2026-12-01', to: null, old_cents: 99000000 });
  assert.equal(P.feeTramo(p, fees, '2026-11-12', 'b').fee_id, 'b', 'el tramo elegido');
  assert.equal(P.feeTramo(retainer({ start_on: '2027-03-01' }), [f('c', '2027-03-01', 5)], '2026-11-12').fee_id, 'c', 'todavía no empezó: el primero');
  assert.equal(P.feeTramo(p, [], '2026-11-12'), null);
  assert.equal(P.feeTramo(p, fees, '2026-11-12', 'x'), null, 'un tramo de otro proyecto no cuenta');
});

test('correctionScope: una línea con desde cuándo rige y lo ya facturado', () => {
  assert.equal(P.correctionScope({ kind: 'retainer', from: '2026-09-01', to: null, billed: 0 }), 'Rige desde septiembre de 2026 en adelante, todo ese tramo, sin crear un ajuste.');
  assert.equal(P.correctionScope({ kind: 'retainer', from: '2026-09-01', to: '2026-11-01', billed: 1 }),
    'Rige de septiembre de 2026 a noviembre de 2026, todo ese tramo, sin crear un ajuste. El mes ya facturado no cambia: su factura queda como está.');
  assert.match(P.correctionScope({ kind: 'retainer', from: '2026-09-01', billed: 3 }), /Los 3 meses ya facturados no cambian: sus facturas quedan como están\.$/);
  assert.equal(P.correctionScope({ kind: 'one_off', billed: 0 }), 'Rige para todo el proyecto.');
  assert.equal(P.correctionScope({ kind: 'one_off', billed: 2 }), 'Rige para todo el proyecto. Las 2 facturas ya hechas no cambian.');
  assert.equal(P.correctionScope(null), '');
});

test('demo: corregir el fee no crea un ajuste, no toca facturas, queda registrado; un ajuste no pisa un tramo', async () => {
  const api = P.demoApi;
  setDemoPersona('m1');
  const ret = table('project').list(p => p.kind === 'retainer' && !p.archived_at && table('project_fee').list(f => f.project_id === p.id).length)[0];
  const tramos = () => table('project_fee').list(f => f.project_id === ret.id).length;
  const n = tramos(), lines = JSON.stringify(table('invoice_line').list(l => l.project_id === ret.id));
  const pre = await api.correctFee(ret.id, 0, null, '', true);
  assert.equal(pre.dry_run, true); assert.equal(pre.kind, 'retainer');
  assert.equal(table('project_fee_correction').list(x => x.project_id === ret.id).length, 0, 'la vista previa no registra');
  await api.correctFee(ret.id, pre.old_cents + 100, null, 'mal cargado');
  assert.equal(tramos(), n, 'no suma tramos (no es un ajuste)');
  assert.equal(table('project_fee').get(pre.fee_id).fee_cents, pre.old_cents + 100);
  assert.equal(JSON.stringify(table('invoice_line').list(l => l.project_id === ret.id)), lines, 'las facturas quedan como están');
  const log = table('project_fee_correction').list(x => x.project_id === ret.id);
  assert.equal(log.length, 1); assert.equal(log[0].old_cents, pre.old_cents); assert.equal(log[0].member_id, 'm1'); assert.equal(log[0].note, 'mal cargado');
  await fails(() => api.correctFee(ret.id, pre.old_cents + 100), /igual al actual/);
  await fails(() => api.applyAdjustment(ret.id, pre.from, 5, 'x'), /Ya hay un fee desde .*Corregir fee/);
  // puntual: el precio; también queda registrado al cambiarlo desde Datos
  const one = table('project').list(p => p.kind === 'one_off' && p.pricing === 'fixed' && !p.archived_at && !table('client').get(p.client_id)?.is_internal)[0];
  const r = await api.correctFee(one.id, one.fee_cents + 1);
  assert.equal(r.field, 'fee_cents'); assert.equal(table('project').get(one.id).fee_cents, one.fee_cents + 1);
  await api.update(one.id, { fee_cents: one.fee_cents + 2 });
  assert.equal(table('project_fee_correction').list(x => x.project_id === one.id).length, 2);
  // permisos
  setDemoPersona('m3');   // especialista: ve fees, no gestiona
  await fails(() => api.correctFee(one.id, 1), /No tenés permiso para corregir fees/);
  setDemoPersona('m1');
});

// ---------------------------------------------------------------- fee y moneda desde Datos (20261222000200_fee_inline)
test('moneyPatch: moneda y montos solo si cambiaron', () => {
  const cur = retainer({ currency: 'ARS', fee_cents: 90000000 });
  assert.deepEqual(P.moneyPatch({ name: 'x', currency: 'ARS', fee_cents: 90000000, hourly_rate_cents: null }, cur), { name: 'x' });
  assert.deepEqual(P.moneyPatch({ currency: 'USD', fee_cents: 150000 }, cur), { currency: 'USD', fee_cents: 150000 });
  assert.deepEqual(P.moneyPatch({ fee_cents: 0 }, { ...cur, fee_cents: null }), { fee_cents: 0 }, 'sin ver los montos (null) el 0 cuenta como cambio: la app lo saca aparte');
});

test('feeEditNote: la ayuda corta del fee en Datos', () => {
  assert.equal(P.feeEditNote({ kind: 'retainer', from: '2026-10-01', to: null, billed: 2 }), 'Corrige el fee desde octubre de 2026 (no es un ajuste). Lo ya facturado no cambia.');
  assert.equal(P.feeEditNote({ kind: 'retainer', from: '2026-09-01', to: '2026-11-01', billed: 0 }), 'Corrige el fee desde septiembre de 2026 hasta noviembre de 2026 (no es un ajuste).');
  assert.equal(P.feeEditNote({ kind: 'one_off', billed: 1 }), 'Lo ya facturado no cambia.');
  assert.equal(P.feeEditNote({ kind: 'one_off', billed: 0 }), '');
  assert.equal(P.feeEditNote(null), '');
});

test('currencyNote: las facturas hechas quedan en la moneda anterior', () => {
  assert.equal(P.currencyNote({ invoices: 0 }, 'ARS'), 'Rige para todo el proyecto: todavía no tiene facturas.');
  assert.equal(P.currencyNote({ invoices: 1 }, 'ARS'), 'Rige para lo que viene: la factura ya hecha queda en ARS.');
  assert.equal(P.currencyNote({ invoices: 4 }, 'USD'), 'Rige para lo que viene: las 4 facturas ya hechas quedan en USD.');
  assert.equal(P.currencyNote(null, 'ARS'), 'Rige para lo que viene: las facturas ya hechas quedan en ARS.', 'sin la vista previa (o sin la migración)');
});

test('demo: guardar Datos con otro fee corrige el tramo vigente; la moneda cambia; pide proyectos:fees', async () => {
  const api = P.demoApi;
  setDemoPersona('m1');
  const ret = table('project').list(p => p.kind === 'retainer' && !p.archived_at && p.status === 'active' && table('project_fee').list(f => f.project_id === p.id).length > 1)[0]
    || table('project').list(p => p.kind === 'retainer' && !p.archived_at && p.status === 'active')[0];
  const n = table('project_fee').list(f => f.project_id === ret.id).length, logs = table('project_fee_correction').list(x => x.project_id === ret.id).length;
  const t = P.feeTramo(ret, table('project_fee').list(f => f.project_id === ret.id), A.periodOf(new Date().toISOString().slice(0, 10)));
  const other = ret.currency === 'USD' ? 'EUR' : 'USD', lines = JSON.stringify(table('invoice_line').list(l => l.project_id === ret.id));
  const p = await api.update(ret.id, { currency: other, fee_cents: 123400 });
  assert.equal(p.currency, other); assert.equal(p.fee_cents, 123400);
  assert.equal(table('project_fee').list(f => f.project_id === ret.id).length, n, 'no suma un ajuste');
  assert.equal(table('project_fee').get(t.fee_id).fee_cents, 123400, 'corrige el tramo vigente');
  const log = table('project_fee_correction').list(x => x.project_id === ret.id);
  assert.equal(log.length, logs + 1); assert.equal(log.at(-1).old_cents, t.old_cents);
  assert.equal(JSON.stringify(table('invoice_line').list(l => l.project_id === ret.id)), lines, 'las facturas no cambian');
  const pre = await api.correctFee(ret.id, 0, null, '', true);
  assert.equal(pre.currency, other); assert.ok(Number.isInteger(pre.invoices));
  // proyectos:manage sin proyectos:fees
  const m = table('member').get('m1'), denies = m.denies;
  table('member').update('m1', { denies: ['proyectos:fees'] });
  try {
    await fails(() => api.update(ret.id, { currency: 'ARS' === other ? 'USD' : 'ARS' }), /cambiar la moneda/);
    await fails(() => api.update(ret.id, { fee_cents: 1 }), /ver ni corregir fees/);
    assert.equal((await api.update(ret.id, { name: 'Renombrado' })).name, 'Renombrado', 'lo demás se edita');
  } finally { table('member').update('m1', { denies }); }
});

// ---------------------------------------------------------------- dos responsables (20261222000100_project_owners)
test('responsables: principal y segundo, sin vacíos ni repetidos; normalizeOwners hace lo mismo que la base', () => {
  assert.deepEqual(A.projectOwnerIds(retainer()), ['m2'], 'uno solo, como antes');
  assert.deepEqual(A.projectOwnerIds(retainer({ co_owner_id: 'm3' })), ['m2', 'm3'], 'el principal primero');
  assert.deepEqual(A.projectOwnerIds(retainer({ owner_id: null, co_owner_id: 'm3' })), ['m3']);
  assert.deepEqual(A.projectOwnerIds(retainer({ co_owner_id: 'm2' })), ['m2']);
  assert.deepEqual(A.projectOwnerIds(null), []);
  assert.equal(A.isProjectOwner(retainer({ co_owner_id: 'm3' }), 'm3'), true, 'el segundo también es responsable');
  assert.equal(A.isProjectOwner(retainer({ co_owner_id: 'm3' }), 'm2'), true);
  assert.equal(A.isProjectOwner(retainer({ co_owner_id: 'm3' }), 'm4'), false);
  assert.equal(A.isProjectOwner(retainer({ owner_id: null }), null), false, 'sin persona no hay responsable');
  assert.deepEqual(A.normalizeOwners('m2', 'm3'), { owner_id: 'm2', co_owner_id: 'm3' });
  assert.deepEqual(A.normalizeOwners(null, 'm3'), { owner_id: 'm3', co_owner_id: null }, 'sin principal, el segundo pasa a principal');
  assert.deepEqual(A.normalizeOwners('m2', 'm2'), { owner_id: 'm2', co_owner_id: null }, 'la misma persona dos veces queda una');
  assert.deepEqual(A.normalizeOwners('', ''), { owner_id: null, co_owner_id: null });
});

test('formulario: el segundo responsable va y vuelve; un proyecto viejo (sin co_owner_id) queda con uno', () => {
  assert.equal(P.draftFrom(retainer()).co_owner_id, '', 'sin segundo');
  const d = P.draftFrom(retainer({ co_owner_id: 'm3' }));
  assert.deepEqual([d.owner_id, d.co_owner_id], ['m2', 'm3']);
  assert.deepEqual([P.rowFromDraft(d).row.owner_id, P.rowFromDraft(d).row.co_owner_id], ['m2', 'm3']);
  assert.deepEqual([P.rowFromDraft({ ...d, owner_id: '' }).row.owner_id, P.rowFromDraft({ ...d, owner_id: '' }).row.co_owner_id], ['m3', null]);
  assert.equal(P.rowFromDraft({ ...d, co_owner_id: '' }).row.co_owner_id, null, 'sacar al segundo');
});

test('demo: dos responsables al crear y editar; el segundo marca entregables y recibe las alertas', async () => {
  const api = P.demoApi;
  setDemoPersona('m1');
  const c = table('client').list(x => !x.is_internal && !x.archived_at)[0];
  const p = await api.create({ client_id: c.id, name: 'Dos responsables', kind: 'one_off', currency: 'ARS', fee_cents: 100000, pricing: 'fixed', start_on: '2026-11-01', end_on: '2026-11-20',
    owner_id: 'm2', co_owner_id: 'm7' });
  assert.deepEqual([p.owner_id, p.co_owner_id], ['m2', 'm7']);
  await api.update(p.id, { owner_id: null });
  assert.deepEqual([table('project').get(p.id).owner_id, table('project').get(p.id).co_owner_id], ['m7', null], 'sin principal, el segundo pasa a principal');
  await api.update(p.id, { co_owner_id: 'm7' });
  assert.equal(table('project').get(p.id).co_owner_id, null, 'la misma persona dos veces queda una');
  await api.update(p.id, { co_owner_id: 'm4' });
  await fails(() => api.update(p.id, { co_owner_id: 'nadie' }), /responsable no existe/);
  setDemoPersona('m4');   // especialista: sin proyectos:manage
  await fails(() => api.update(p.id, { co_owner_id: 'm3' }), /permiso/);

  const d = table('project_deliverable').insert({ project_id: p.id, name: 'Piezas', quantity: 10, position: 0 });
  assert.equal(await api.setDone(d.id, '2026-11-01', 2), 2, 'el segundo responsable marca entregables');
  setDemoPersona('m9');
  await fails(() => api.setDone(d.id, '2026-11-01', 3), /No tenés permiso para marcar entregables/);
  setDemoPersona('m1');

  const { computeAlerts } = await import('../js/data/alerts.js');
  const ret = retainer({ id: 'pz', end_on: '2026-11-30', owner_id: 'm2', co_owner_id: 'm3' });
  const data = { clients: [{ id: 'c1', name: 'Cliente' }], projects: [ret], settings: { enabled_modules: null } };
  const rules = who => computeAlerts(data, { id: who, permissions: ['proyectos:view'] }, { today: '2026-11-12' }).filter(a => a.entity_id === 'pz').map(a => a.rule);
  assert.deepEqual(rules('m3'), ['contract_ending'], 'el segundo responsable recibe la alerta');
  assert.deepEqual(rules('m2'), ['contract_ending']);
  assert.deepEqual(rules('m4'), [], 'quien no es responsable, no');
});

// ---------------------------------------------------------------- editar sin montos (20261223000300_project_edit)
test('editar sin montos: EDIT_FIELDS son las columnas de private.project_edit_columns y editRowFromDraft solo arma esas', async () => {
  const fs = await import('node:fs');
  const sql = fs.readFileSync(new URL('../supabase/migrations/20261223000300_project_edit.sql', import.meta.url), 'utf8');
  const cols = sql.match(/FUNCTION private\.project_edit_columns\(\)[\s\S]*?ARRAY\[([^\]]*)\]/)[1].match(/'([a-z_]+)'/g).map(x => x.slice(1, -1));
  assert.deepEqual(P.EDIT_FIELDS, cols, 'mismas columnas en la app y en la base');
  const d = P.draftFrom(retainer({ co_owner_id: 'm3', fee_cents: null, hourly_rate_cents: null }));   // sin proyectos:fees: sin montos en el borrador
  const { row } = P.editRowFromDraft({ ...d, name: '  Social + Ads 2027 ', end_on: '2027-06-30' });
  assert.deepEqual(row, { name: 'Social + Ads 2027', start_on: '2026-06-01', end_on: '2027-06-30', owner_id: 'm2', co_owner_id: 'm3' });
  assert.ok(P.isEditPatch(row), 'el patch entra en EDIT_FIELDS');
  assert.ok(!P.isEditPatch({ ...row, fee_cents: 0 }) && !P.isEditPatch({ currency: 'USD' }) && !P.isEditPatch({ hours_budget_minutes: 60 }) && !P.isEditPatch({}));
  assert.deepEqual(P.editRowFromDraft({ ...d, owner_id: '' }).row.owner_id, 'm3', 'sin principal, el segundo pasa a principal');
  assert.match(P.editRowFromDraft({ ...d, name: 'x' }).error, /al menos 2/);
  assert.equal(P.editRowFromDraft({ ...d, name: 'x' }).field, 'name');
  assert.equal(P.editRowFromDraft({ ...d, start_on: '' }).field, 'start_on');
  assert.match(P.editRowFromDraft({ ...d, end_on: '2026-01-01' }).error, /anterior al inicio/);
  assert.match(P.editRowFromDraft({ ...d, end_on: '' }, { status: 'done' }).error, /indicá la fecha de fin/);
});

test('demo: «Operaciones y contenido» edita lo no económico y marca entregables, pero no toca fee, moneda ni horas', async () => {
  const api = P.demoApi;
  setDemoPersona('m5');   // Camila: rol OPS (proyectos:view + proyectos:edit, sin manage ni fees)
  const p = table('project').list(x => x.kind === 'retainer' && !x.archived_at && !A.isProjectOwner(x, 'm5') && !table('client').get(x.client_id)?.is_internal)[0];
  const fee = p.fee_cents;
  const r = await api.update(p.id, { name: p.name + ' (2027)', co_owner_id: 'm5', end_on: '2027-12-31' });
  assert.equal(r.name, p.name + ' (2027)'); assert.equal(table('project').get(p.id).co_owner_id, 'm5');
  await api.update(p.id, { status: 'paused' });
  assert.equal(table('project').get(p.id).status, 'paused', 'cambia el estado');
  await api.update(p.id, { status: 'active' });
  await fails(() => api.update(p.id, { fee_cents: 1 }), /Solo podés cambiar el nombre, los responsables, las fechas y el estado/);
  await fails(() => api.update(p.id, { currency: 'USD' }), /Solo podés cambiar/);
  await fails(() => api.update(p.id, { hours_budget_minutes: 60 }), /Solo podés cambiar/);
  await fails(() => api.setArchived(p.id, true), /Solo podés cambiar/);
  assert.equal(table('project').get(p.id).fee_cents, fee, 'el fee queda como estaba');
  await fails(() => api.applyAdjustment(p.id, '2027-01-01', 5, 'x'), /permiso/);
  await fails(() => api.saveDeliverable({ project_id: p.id, name: 'Reels', quantity: 2 }), /permiso/);
  await api.update(p.id, { co_owner_id: null });
  const q = table('project').list(x => !x.archived_at && !A.isProjectOwner(x, 'm5'))[0];
  const d = table('project_deliverable').insert({ project_id: q.id, name: 'Historias', quantity: 20, position: 9 });
  assert.equal(await api.setDone(d.id, '2026-11-01', 3), 3, 'marca entregables sin ser responsable');
  setDemoPersona('m1');
});
