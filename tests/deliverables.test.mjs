// node --test tests/  — entregables y «sin horas»: avance (js/data/agency.js), alertas (js/data/alerts.js), tarjetas de Proyectos y datos de la demo.
// Los números de avance son los mismos que verifica supabase/tests/37_deliverables.test.sql contra private.deliverable_progress.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as A from '../js/data/agency.js';
import { computeAlerts, HOURS_RULES, CATEGORIES, moduleOn } from '../js/data/alerts.js';
// core.js lee window/location al importarse: se simula un navegador mínimo en modo demo.
globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const { summarize, validateDeliverable, deliveryTone, DELIVERY_TEXT } = await import('../js/modules/projects.js');
const { buildSeed } = await import('../js/demo/seed.js');

const today = '2026-11-12';
const monthly = { id: 'p1', client_id: 'c1', name: 'Mensual Uno', kind: 'retainer', status: 'active', start_on: '2026-09-01', end_on: null, owner_id: 'm2', fee_cents: 10000000, currency: 'ARS', hours_budget_minutes: 1200 };
const oneOff = { id: 'px', client_id: 'c1', name: 'Sitio Uno', kind: 'one_off', pricing: 'fixed', status: 'active', start_on: '2026-10-01', end_on: '2026-11-30', owner_id: 'm3', fee_cents: 5000000, currency: 'ARS' };
const deliverables = [
  { id: 'd2', project_id: 'p1', name: 'Reporte mensual', quantity: 1, position: 1 }, { id: 'd1', project_id: 'p1', name: 'Posteos', quantity: 12, position: 0 },
  { id: 'dx', project_id: 'px', name: 'Páginas', quantity: 10, position: 0 },
];
const logs = [
  { deliverable_id: 'd1', period: '2026-11-01', done: 6 }, { deliverable_id: 'd1', period: '2026-10-01', done: 14 }, { deliverable_id: 'dx', period: '2026-10-01', done: 2 },
];
const short = d => [d.planned, d.done, Number(d.pct.toFixed(2)), d.elapsed_pct == null ? null : Math.round(d.elapsed_pct), d.pace];

test('avance de entregables: mensual por mes, puntual acumulado contra el plazo', () => {
  const of = (p, per) => A.deliverableProgress(p, per, deliverables, logs.filter(l => deliverables.find(d => d.id === l.deliverable_id).project_id === p.id), { today });
  assert.deepEqual(short(of(monthly, '2026-11-01')), [13, 6, 46.15, 40, 'ok']);
  assert.deepEqual(short(of(monthly, '2026-10-01')), [13, 14, 92.31, 100, 'ok'], 'pasarse en uno no tapa el que falta');
  assert.deepEqual(short(of(monthly, '2026-09-01')), [13, 0, 0, 100, 'behind']);
  assert.deepEqual(short(of(oneOff, '2026-11-01')), [10, 2, 20, 70, 'behind']);
  assert.deepEqual(of(monthly, '2026-11-01').items.map(i => [i.name, i.done, i.quantity]), [['Posteos', 6, 12], ['Reporte mensual', 0, 1]], 'en el orden de position');
  assert.deepEqual(short(A.deliverableProgress({ ...oneOff, end_on: null }, '2026-11-01', deliverables, logs, { today })), [10, 2, 20, null, 'ok'], 'sin fecha de fin no hay ritmo contra el plazo');
  assert.equal(A.deliverableProgress({ ...monthly, id: 'otro' }, '2026-11-01', deliverables, [], { today }).pace, null, 'sin entregables no hay ritmo');
  assert.equal(A.deliverableProgress(monthly, '2026-11-01', deliverables, [{ deliverable_id: 'd1', period: '2026-11-01', done: 12 }, { deliverable_id: 'd2', period: '2026-11-01', done: 1 }], { today }).pace, 'done');
});

const data = (extra = {}) => ({
  projects: [monthly, oneOff], clients: [{ id: 'c1', name: 'Cliente Uno' }], project_deliverable: deliverables, deliverable_log: logs,
  members: [{ id: 'm3', active: true, weekly_capacity_minutes: 2400 }], time_entry: [{ project_id: 'p1', member_id: 'm9', date: '2026-11-03', minutes: 1500, billable: true }], settings: { enabled_modules: null }, ...extra,
});
const rules = (d, who = { id: 'm3', permissions: ['proyectos:manage'] }) => computeAlerts(d, who, { today }).map(a => a.rule).sort();

test('alerta de entregables atrasados: mismo texto y clave que la base', () => {
  const a = computeAlerts(data(), { id: 'm3', permissions: [] }, { today }).find(x => x.rule === 'deliverables_behind');
  assert.deepEqual([a.event_key, a.severity, a.title, a.detail.replace(/ /g, ' '), a.entity_type, a.entity_id],
    ['deliverables_behind:px:total', 'warning', '«Sitio Uno» viene atrasado con los entregables', 'Cliente Uno · 2 de 10 · plazo al 70 %', 'project', 'px']);
  assert.ok(!rules(data(), { id: 'm5', permissions: [] }).includes('deliverables_behind'), 'solo la persona responsable o quien gestiona proyectos');
  const caughtUp = data({ deliverable_log: [...logs, { deliverable_id: 'dx', period: '2026-11-01', done: 4 }] });
  assert.ok(!rules(caughtUp).includes('deliverables_behind'), '6 de 10 con el plazo al 70 % ya no avisa');
  // mensual: recién avisa con el mes por la mitad
  const late = (day, done) => computeAlerts({ ...data(), projects: [monthly], deliverable_log: [{ deliverable_id: 'd1', period: '2026-11-01', done }] }, { id: 'm2', permissions: [] }, { today: day }).filter(x => x.rule === 'deliverables_behind');
  assert.equal(late('2026-11-12', 0).length, 0, 'el 12 (40 % del mes) todavía no avisa');
  assert.equal(late('2026-11-20', 3)[0].event_key, 'deliverables_behind:p1:2026-11-01');
  assert.equal(late('2026-11-20', 8).length, 0);
});

test('con el módulo Horas apagado no salen las alertas de horas', () => {
  assert.deepEqual(rules(data()), ['burn_over', 'deliverables_behind', 'timesheet_missing']);
  const off = { enabled_modules: ['home', 'clients', 'projects', 'team', 'agency'] };
  assert.deepEqual(rules(data({ settings: off })), ['deliverables_behind']);
  assert.ok(moduleOn(null, 'time') && moduleOn({ enabled_modules: null }, 'time') && !moduleOn(off, 'time'));
  const known = CATEGORIES.flatMap(c => c.rules);
  for (const r of [...HOURS_RULES, 'deliverables_behind']) assert.ok(known.includes(r), r + ' tiene categoría');
});

test('tarjeta de proyecto sin horas: sin consumo ni ritmo de horas, y los entregables atrasados suben el riesgo', () => {
  const entries = [{ project_id: 'p1', date: '2026-11-03', minutes: 1500 }];
  const withHours = summarize(monthly, { today, entries });
  assert.equal(withHours.pace, 'over');
  const off = summarize(monthly, { today, entries, hours: false });
  assert.deepEqual([off.pace, off.used, off.available, off.burn_pct, off.rollover_in], [null, 0, 0, 0, 0]);
  const behind = A.deliverableProgress(oneOff, '2026-11-01', deliverables, logs, { today });
  const a = summarize(oneOff, { today, hours: false, dl: behind }), b = summarize(oneOff, { today, hours: false });
  assert.equal(a.dl.pace, 'behind'); assert.equal(a.risk - b.risk, 60);
  assert.equal(summarize({ ...oneOff, status: 'done' }, { today, hours: false, dl: behind }).risk, -1000, 'un proyecto terminado no suma riesgo');
});

test('reglas de un entregable y textos de ritmo', () => {
  assert.equal(validateDeliverable({ name: 'Posteos', quantity: 12 }), '');
  assert.match(validateDeliverable({ name: '  ', quantity: 1 }), /qué se entrega/);
  assert.match(validateDeliverable({ name: 'x'.repeat(121), quantity: 1 }), /120/);
  for (const q of [0, 1.5, 10000, NaN, '3']) assert.match(validateDeliverable({ name: 'Posteos', quantity: q }), /entre 1 y 9\.999/);
  assert.deepEqual(Object.keys(DELIVERY_TEXT).map(deliveryTone), ['ok', 'ok', 'warn']);
});

test('la demo trae entregables coherentes: cada fila apunta a algo que existe y hay un proyecto atrasado para mostrar', () => {
  const db = buildSeed('2026-11-20');
  const ids = new Set(db.project_deliverable.map(d => d.id)), projects = new Map(db.projects.map(p => [p.id, p]));
  assert.ok(db.project_deliverable.length >= 10);
  for (const d of db.project_deliverable) assert.ok(projects.has(d.project_id) && d.quantity >= 1, d.name);
  for (const l of db.deliverable_log) assert.ok(ids.has(l.deliverable_id) && l.done >= 1 && l.period.endsWith('-01'));
  const pace = id => A.deliverableProgress(projects.get(id), '2026-11-01', db.project_deliverable, db.deliverable_log.filter(l => db.project_deliverable.find(d => d.id === l.deliverable_id).project_id === id), { today: '2026-11-20' }).pace;
  assert.equal(pace('p5'), 'behind'); assert.equal(pace('p1'), 'ok');
});
