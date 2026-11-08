// Tests de las funciones puras del módulo Horas (planilla semanal, cronómetro, celdas, rangos, validación y CSV).
// time.js importa core.js, que lee window/location: se simulan lo mínimo antes de importarlo.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const T = await import('../js/modules/time.js');
const X = await import('../js/data/text.js');
const A = await import('../js/data/agency.js');

const E = (id, date, minutes, extra = {}) => ({ id, member_id: 'm1', project_id: 'p1', task_id: null, date, minutes, billable: true, ...extra });

test('weekStart: lunes de la semana (domingo cuenta en la semana que termina)', () => {
  assert.equal(A.weekStart('2026-11-03'), '2026-11-02');   // martes
  assert.equal(A.weekStart('2026-11-02'), '2026-11-02');   // lunes
  assert.equal(A.weekStart('2026-11-08'), '2026-11-02');   // domingo
  assert.equal(A.weekStart('2026-01-01'), '2025-12-29');   // cruza el año
  assert.deepEqual(T.weekDays('2026-11-02'), ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08']);
});

test('buildWeekGrid: filas por proyecto + tarea, totales por fila, día y semana', () => {
  const g = T.buildWeekGrid([
    E('a', '2026-11-02', 90), E('b', '2026-11-02', 30), E('c', '2026-11-03', 60, { task_id: 't1' }),
    E('d', '2026-11-04', 45, { project_id: 'p2' }), E('x', '2026-11-09', 600),   // fuera de la semana
  ], '2026-11-02', [{ project_id: 'p3', task_id: null }, { project_id: 'p1', task_id: null }]);
  assert.equal(g.rows.length, 4);
  const r1 = g.rows.find(r => r.key === 'p1|');
  assert.equal(r1.cells[0].minutes, 120); assert.equal(r1.cells[0].entries.length, 2); assert.equal(r1.total, 120);
  assert.equal(g.rows.find(r => r.key === 'p1|t1').cells[1].minutes, 60);
  assert.equal(g.rows.find(r => r.key === 'p3|').total, 0);               // fila agregada a mano, vacía
  assert.deepEqual(g.dayTotals, [120, 60, 45, 0, 0, 0, 0]);
  assert.equal(g.total, 225);
});

test('planCellEdit: crear, actualizar, borrar, nada o abrir', () => {
  const one = [E('a', '2026-11-02', 60)], two = [E('a', '2026-11-02', 60), E('b', '2026-11-02', 30)];
  assert.deepEqual(T.planCellEdit([], 90), { action: 'create' });
  assert.deepEqual(T.planCellEdit([], 0), { action: 'none' });
  assert.equal(T.planCellEdit(one, 90).action, 'update');
  assert.equal(T.planCellEdit(one, 90).entry.id, 'a');
  assert.equal(T.planCellEdit(one, 0).action, 'delete');
  assert.equal(T.planCellEdit(one, 60).action, 'none');
  assert.equal(T.planCellEdit(two, 120).action, 'open');
  assert.equal(T.planCellEdit(two, 0).action, 'open');
});

test('cronómetro: minutos redondeados (mínimo 1), reloj y lectura de localStorage', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(T.timerMinutes(t0, t0 + 5_000), 1);                 // segundos → 1 minuto
  assert.equal(T.timerMinutes(t0, t0 + 29 * 60_000 + 29_000), 29);
  assert.equal(T.timerMinutes(t0, t0 + 29 * 60_000 + 31_000), 30);
  assert.equal(T.timerMinutes(t0, t0 + 11 * 3_600_000), 660);
  assert.ok(T.timerMinutes(t0, t0 + 10 * 3_600_000 + 60_000) > T.LONG_TIMER_MIN);
  assert.equal(T.fmtClock(65_000), '0:01:05');   // siempre con horas: «42:01» no se lee como 42 horas
  assert.equal(T.fmtClock(42 * 60_000 + 1000), '0:42:01');
  assert.equal(T.fmtClock(3_723_000), '1:02:03');
  assert.equal(T.fmtClock(-5), '0:00:00');
  assert.equal(T.timerKey('ten', 'm1'), 'gf:timer:ten:m1');
  assert.deepEqual(T.parseTimer(JSON.stringify({ project_id: 'p1', started_at: t0 })), { project_id: 'p1', task_id: null, note: '', started_at: t0 });
  assert.equal(T.parseTimer('{roto'), null);
  assert.equal(T.parseTimer(JSON.stringify({ started_at: t0 })), null);
  assert.equal(T.parseTimer(null), null);
});

test('rangeFor: semana, mes, mes pasado y hasta hoy', () => {
  const today = '2026-11-03';
  assert.deepEqual(T.rangeFor('week', today), { from: '2026-11-02', to: '2026-11-08' });
  assert.deepEqual(T.rangeFor('week_todate', today), { from: '2026-11-02', to: today });
  assert.deepEqual(T.rangeFor('month', today), { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(T.rangeFor('last_month', today), { from: '2026-10-01', to: '2026-10-31' });
  assert.deepEqual(T.rangeFor('last_month', '2026-01-15'), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(T.rangeFor('last30', today), { from: '2026-10-05', to: today });
  assert.equal(T.rangeFor('custom', today), null);
});

test('validateEntry: las mismas reglas que la base', () => {
  const project = { id: 'p1', status: 'active', archived_at: null }, ok = { project_id: 'p1', minutes: 90, date: '2026-11-03' };
  const v = (e, ctx = {}) => T.validateEntry({ ...ok, ...e }, { today: '2026-11-03', project, ...ctx });
  assert.equal(v({}), null);
  assert.equal(v({ project_id: '' }), 'Elegí un proyecto.');
  assert.match(v({}, { project: null }), /no existe/);
  assert.match(v({}, { project: { ...project, status: 'cancelled' } }), /archivado o cancelado/);
  assert.match(v({}, { project: { ...project, archived_at: '2026-01-01' } }), /archivado o cancelado/);
  assert.equal(v({}, { project: { ...project, status: 'done' } }), null);              // terminado: se puede cargar
  assert.equal(v({}, { project: { ...project, status: 'cancelled' }, checkProject: false }), null);   // editar sin cambiar de proyecto
  assert.match(v({ minutes: 0 }), /1 minuto a 24 horas/);
  assert.match(v({ minutes: 1441 }), /1 minuto a 24 horas/);
  assert.equal(v({ minutes: 1440 }), null);
  assert.match(v({ minutes: 1.5 }), /1 minuto a 24 horas/);
  assert.match(v({ date: '2026-11-04' }), /fecha futura/);
  assert.match(v({ date: '' }), /fecha/);
  assert.match(v({ task_id: 't1' }, { task: { id: 't1', project_id: 'p9' } }), /tarea/);
  assert.match(v({ note: 'x'.repeat(1001) }), /demasiado larga/);
});

test('projectGroups: agrupa por cliente, saca archivados y cancelados, internos al final como «Interno»', () => {
  const clients = [{ id: 'c0', name: 'Agencia', is_internal: true }, { id: 'c2', name: 'Zeta' }, { id: 'c1', name: 'Alfa' }];
  const projects = [
    { id: 'p0', client_id: 'c0', name: 'Gestión interna', status: 'active' }, { id: 'p1', client_id: 'c1', name: 'B', status: 'active' },
    { id: 'p2', client_id: 'c1', name: 'A', status: 'paused' }, { id: 'p3', client_id: 'c2', name: 'C', status: 'cancelled' },
    { id: 'p4', client_id: 'c2', name: 'D', status: 'active', archived_at: '2026-01-01' }, { id: 'p5', client_id: 'c2', name: 'E', status: 'done' },
  ];
  const g = T.projectGroups(projects, clients);
  assert.deepEqual(g.map(x => x.label), ['Alfa', 'Zeta', 'Interno']);
  assert.deepEqual(g[0].projects.map(p => p.id), ['p2', 'p1']);
  assert.deepEqual(g[1].projects.map(p => p.id), ['p5']);
  assert.ok(g[2].internal);
  assert.ok(T.projectGroups(projects, clients, { include: 'p3' })[1].projects.some(p => p.id === 'p3'));   // la entrada que se edita conserva su proyecto
});

test('toCsv y decimalHours: punto y coma, comillas y BOM para Excel es-AR', () => {
  const csv = X.toCsv(['Fecha', 'Nota'], [['2026-11-03', 'Reunión; "kickoff"'], ['2026-11-02', 'línea\nnueva'], ['2026-11-01', null]]);
  assert.ok(csv.startsWith('﻿Fecha;Nota\r\n'));
  assert.ok(csv.includes('2026-11-03;"Reunión; ""kickoff"""\r\n'));
  assert.ok(csv.includes('"línea\nnueva"'));
  assert.ok(csv.endsWith('2026-11-01;\r\n'));
  assert.equal(T.decimalHours(90), '1,5');
  assert.equal(T.decimalHours(20), '0,33');
  assert.equal(T.decimalHours(120), '2');
});

test('listTotals: horas, facturables y % facturable', () => {
  assert.deepEqual(T.listTotals([E('a', 'x', 60), E('b', 'x', 30, { billable: false }), E('c', 'x', 30)]), { count: 3, minutes: 120, billable: 90, billable_pct: 75 });
  assert.deepEqual(T.listTotals([]), { count: 0, minutes: 0, billable: 0, billable_pct: null });
});

test('cronómetro global: etiqueta, aria y título de la pestaña', async () => {
  const C = await import('../js/data/timer.js');
  assert.equal(C.parseTimer(JSON.stringify({ project_id: 'p1', started_at: 5, label: 'Social + Ads' })).label, 'Social + Ads');
  assert.equal(C.clockAria(42 * 60_000 + 1000), 'Cronómetro: 42 minutos');
  assert.equal(C.clockAria(3_900_000), 'Cronómetro: 1 hora 5 minutos');
  assert.equal(C.clockAria(10_000), 'Cronómetro: 0 minutos');
  assert.equal(C.titleWithTimer(42 * 60_000 + 1000, 'Growthfy'), '▶ 0:42:01 · Growthfy');
  assert.equal(C.readStoredTimer('', 'm1'), null);
});
