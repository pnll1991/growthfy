// Tests de las funciones puras del módulo Capacidad (estado de celdas, validación, copiar, repetir, repartir y chequeo de retainers).
// capacity.js importa core.js, que lee window/location: se simulan lo mínimo antes de importarlo.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const C = await import('../js/modules/capacity.js');

const AL = (member_id, project_id, week_start, minutes) => ({ member_id, project_id, week_start, minutes });

test('cellState: libre, bien, completa y sobreasignada', () => {
  assert.equal(C.cellState(0, 2400), 'free');
  assert.equal(C.cellState(1600, 2400), 'free');     // 66 %
  assert.equal(C.cellState(1680, 2400), 'ok');       // 70 %
  assert.equal(C.cellState(2280, 2400), 'full');     // 95 %
  assert.equal(C.cellState(2400, 2400), 'full');
  assert.equal(C.cellState(2401, 2400), 'over');
  assert.equal(C.cellState(60, 0), 'over');          // sin capacidad y con horas
  assert.equal(C.cellState(0, 0), 'free');
});

test('validateAllocation: lunes, 0–10080 minutos, persona y proyecto', () => {
  const ok = AL('m1', 'p1', '2026-11-02', 480);
  assert.equal(C.validateAllocation(ok), null);
  assert.equal(C.validateAllocation({ ...ok, minutes: 0 }), null);
  assert.equal(C.validateAllocation({ ...ok, minutes: 10080 }), null);
  assert.match(C.validateAllocation({ ...ok, minutes: 10081 }), /0 a 168/);
  assert.match(C.validateAllocation({ ...ok, minutes: -1 }), /0 a 168/);
  assert.match(C.validateAllocation({ ...ok, minutes: 1.5 }), /0 a 168/);
  assert.match(C.validateAllocation({ ...ok, week_start: '2026-11-03' }), /lunes/);
  assert.match(C.validateAllocation({ ...ok, member_id: '' }), /persona/);
  assert.match(C.validateAllocation({ ...ok, project_id: null }), /proyecto/);
});

test('planCell: vacío borra, igual no hace nada, distinto guarda', () => {
  const a = AL('m1', 'p1', '2026-11-02', 480);
  assert.equal(C.planCell(null, 0), 'none');
  assert.equal(C.planCell(null, 60), 'upsert');
  assert.equal(C.planCell(a, 480), 'none');
  assert.equal(C.planCell(a, 450), 'upsert');
  assert.equal(C.planCell(a, 0), 'delete');
});

test('copyWeekPlan: copia la semana a otra, de todos o de algunas personas', () => {
  const list = [AL('m1', 'p1', '2026-10-26', 480), AL('m2', 'p1', '2026-10-26', 600), AL('m1', 'p2', '2026-11-02', 60), AL('m2', 'p3', '2026-10-26', 0)];
  assert.deepEqual(C.copyWeekPlan(list, '2026-10-26', '2026-11-02'), [AL('m1', 'p1', '2026-11-02', 480), AL('m2', 'p1', '2026-11-02', 600)]);
  assert.deepEqual(C.copyWeekPlan(list, '2026-10-26', '2026-11-02', ['m2']), [AL('m2', 'p1', '2026-11-02', 600)]);
});

test('weeksUntil y repeatPlan: cada lunes hasta la fecha (inclusive), máximo 52', () => {
  assert.deepEqual(C.weeksUntil('2026-11-04', '2026-11-16'), ['2026-11-02', '2026-11-09', '2026-11-16']);
  assert.deepEqual(C.weeksUntil('2026-11-16', '2026-11-02'), []);
  assert.equal(C.weeksUntil('2026-01-05', '2028-01-01').length, 52);
  assert.deepEqual(C.repeatPlan({ member_id: 'm1', project_id: 'p1', minutes: 300 }, '2026-11-02', '2026-11-09'),
    [AL('m1', 'p1', '2026-11-02', 300), AL('m1', 'p1', '2026-11-09', 300)]);
});

test('weeksOfMonth: las semanas cuyo lunes cae en el mes', () => {
  assert.deepEqual(C.weeksOfMonth('2026-11-01'), ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30']);
  assert.deepEqual(C.weeksOfMonth('2026-12-01'), ['2026-12-07', '2026-12-14', '2026-12-21', '2026-12-28']);
  assert.deepEqual(C.weeksOfMonth('2027-03-01'), ['2027-03-01', '2027-03-08', '2027-03-15', '2027-03-22', '2027-03-29']);
});

test('distribute: reparte en bloques de 15 minutos sin perder minutos', () => {
  const weeks = ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23'];
  const rows = C.distribute(45 * 60, weeks, ['m1', 'm2'], 'p2');
  assert.equal(rows.reduce((s, r) => s + r.minutes, 0), 2700);
  assert.ok(rows.every(r => r.minutes % 15 === 0 && r.project_id === 'p2'));
  assert.ok(Math.max(...rows.map(r => r.minutes)) - Math.min(...rows.map(r => r.minutes)) <= 15);
  const odd = C.distribute(61, weeks.slice(0, 2), ['m1'], 'p2');
  assert.equal(odd.reduce((s, r) => s + r.minutes, 0), 61);
  assert.deepEqual(C.distribute(30, weeks, ['m1'], 'p2').map(r => r.minutes), [15, 15]);   // las celdas vacías no se devuelven
  assert.deepEqual(C.distribute(0, weeks, ['m1'], 'p2'), []);
  assert.deepEqual(C.distribute(600, weeks, [], 'p2'), []);
});

test('retainerMonthCheck: planificado del mes (por el lunes) contra lo incluido', () => {
  const p = { id: 'p2', hours_budget_minutes: 45 * 60 };
  const list = [AL('m1', 'p2', '2026-10-26', 1200), AL('m1', 'p2', '2026-11-02', 1200), AL('m2', 'p2', '2026-11-30', 1500), AL('m1', 'p9', '2026-11-02', 999)];
  const r = C.retainerMonthCheck(p, list, '2026-11-01');
  assert.equal(r.planned, 2700); assert.equal(r.included, 2700); assert.equal(r.over, false);
  assert.equal(C.retainerMonthCheck(p, [...list, AL('m3', 'p2', '2026-11-09', 1)], '2026-11-01').over, true);
  assert.equal(C.retainerMonthCheck(p, list, '2026-10-01').planned, 1200);
});

test('realByMemberWeek: suma lo cargado por persona y semana (lunes)', () => {
  const r = C.realByMemberWeek([{ member_id: 'm1', date: '2026-11-02', minutes: 60 }, { member_id: 'm1', date: '2026-11-08', minutes: 30 }, { member_id: 'm1', date: '2026-11-09', minutes: 15 }, { member_id: 'm2', date: '2026-11-04', minutes: 120 }]);
  assert.deepEqual(r, { 'm1|2026-11-02': 90, 'm1|2026-11-09': 15, 'm2|2026-11-02': 120 });
});

test('plannable: activos, sin archivar y vigentes en la semana', () => {
  const base = { status: 'active', archived_at: null, start_on: '2026-01-01', end_on: null };
  assert.equal(C.plannable(base, '2026-11-02'), true);
  assert.equal(C.plannable({ ...base, status: 'paused' }, '2026-11-02'), false);
  assert.equal(C.plannable({ ...base, archived_at: '2026-10-01' }, '2026-11-02'), false);
  assert.equal(C.plannable({ ...base, end_on: '2026-11-01' }, '2026-11-02'), false);
  assert.equal(C.plannable({ ...base, start_on: '2026-11-08' }, '2026-11-02'), true);
  assert.equal(C.plannable({ ...base, start_on: '2026-11-09' }, '2026-11-02'), false);
});

test('hText: horas decimales (entero si no hay fracción), nunca h:mm', () => {
  assert.equal(C.hText(2400), '40'); assert.match(C.hText(450), /^7[.,]5$/); assert.equal(C.hText(0), '0'); assert.match(C.hText(-90), /^-1[.,]5$/); assert.match(C.hText(1710), /^28[.,]5$/);
});
