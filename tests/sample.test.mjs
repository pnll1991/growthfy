// Datos de ejemplo: qué se puede borrar y qué se conserva (js/data/sample.js, la misma regla que public.remove_sample_data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { planRemoval, blockedMessage, sampleLabel, SAMPLE_LABELS } from '../js/data/sample.js';

const world = () => ({
  client: [{ id: 'c1' }, { id: 'c2' }, { id: 'real' }],
  onboarding_item: [{ id: 'o1', client_id: 'c1' }, { id: 'o2', client_id: 'c2' }],
  project: [{ id: 'p1', client_id: 'c1' }, { id: 'p2', client_id: 'c2' }],
  project_fee: [{ id: 'f1', project_id: 'p1' }],
  task: [{ id: 't1', project_id: 'p1', client_id: 'c1' }, { id: 't2', project_id: 'p2', client_id: 'c2' }],
  time_entry: [{ id: 'e1', project_id: 'p1', task_id: 't1' }, { id: 'e2', project_id: 'p2', task_id: null }],
  invoice: [{ id: 'i1', client_id: 'c1', status: 'draft', number: null }],
  invoice_line: [{ id: 'l1', invoice_id: 'i1', project_id: 'p1' }],
});
const recordsOf = w => Object.entries(w).flatMap(([t, rows]) => rows.filter(r => r.id !== 'real').map(r => ({ table_name: t, row_id: r.id })));

test('sin nada real colgando se borra todo', () => {
  const w = world(), plan = planRemoval(recordsOf(w), t => w[t]);
  assert.equal(plan.blocked, false); assert.equal(plan.keep.size, 0); assert.equal(plan.message, '');
});

test('datos reales colgando: avisa y conserva lo usado con lo que lo sostiene', () => {
  const w = world(), recs = recordsOf(w);
  w.time_entry.push({ id: 'mine', project_id: 'p2', task_id: 't2' });
  w.contact = [{ id: 'k', client_id: 'c2' }];
  const plan = planRemoval(recs, t => w[t]);
  assert.equal(plan.blocked, true);
  assert.equal(plan.message, 'No se pueden borrar todos los datos de ejemplo: cargaste 1 contacto, 1 registro de horas sobre ellos. Podés borrar el resto y quedarte con eso: pasa a ser parte de tus datos.');
  for (const k of ['project:p2', 'task:t2', 'client:c2', 'onboarding_item:o2']) assert.ok(plan.keep.has(k), 'conserva ' + k);
  for (const k of ['client:c1', 'project:p1', 'time_entry:e2', 'invoice:i1']) assert.ok(!plan.keep.has(k), 'borra ' + k);
});

test('una factura de ejemplo emitida se queda con sus líneas, su cliente y el proyecto facturado', () => {
  const w = world(); w.invoice[0].status = 'issued'; w.invoice[0].number = 7;
  const plan = planRemoval(recordsOf(w), t => w[t]);
  assert.match(plan.message, /la factura de ejemplo N° 7 ya no es un borrador/);
  for (const k of ['invoice:i1', 'invoice_line:l1', 'client:c1', 'project:p1', 'task:t1', 'project_fee:f1']) assert.ok(plan.keep.has(k), 'conserva ' + k);
  assert.ok(!plan.keep.has('time_entry:e1'), 'las horas de ejemplo no sostienen nada: se borran');
  assert.ok(!plan.keep.has('client:c2'));
});

test('textos iguales a los de la base', () => {
  assert.equal(sampleLabel('task', 1), '1 tarea'); assert.equal(sampleLabel('task', 3), '3 tareas'); assert.equal(sampleLabel('xyz', 2), '2 datos más');
  assert.equal(blockedMessage([], [3, 1]), 'No se pueden borrar todos los datos de ejemplo: la factura de ejemplo N° 1, N° 3 ya no es un borrador. Podés borrar el resto y quedarte con eso: pasa a ser parte de tus datos.');
  const sql = fs.readFileSync(new URL('../supabase/migrations/20261117000100_onboarding.sql', import.meta.url), 'utf8');
  for (const [t, [one, other]] of Object.entries(SAMPLE_LABELS)) assert.ok(sql.includes(`('${t}', '${one}', '${other}')`), 'etiqueta de ' + t + ' en private.sample_label');
  assert.ok(sql.includes("'. Podés borrar el resto y quedarte con eso: pasa a ser parte de tus datos.'"));
});
