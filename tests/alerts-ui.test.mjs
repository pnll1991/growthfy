// Ajustes de interfaz: campana agrupada por cliente, refresco automático, menú más corto y escala recortada del margen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupAlerts, groupOf, missingRefs, emptyIndex, clientIdOf } from '../js/data/alert-groups.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(path.join(ROOT, f), 'utf8');

const idx = () => {
  const x = emptyIndex();
  x.client.set('c1', { id: 'c1', name: 'Vinos del Sur' }).set('c2', { id: 'c2', name: 'FitBox' });
  x.project.set('p1', { id: 'p1', client_id: 'c1' }).set('p2', { id: 'p2', client_id: 'c2' });
  x.invoice.set('i1', { id: 'i1', client_id: 'c1' });
  x.task.set('t1', { id: 't1', client_id: null, project_id: 'p1' });
  x.deal.set('d1', { id: 'd1', client_id: null, company_name: 'Andes Outdoor' });
  x.proposal.set('r1', { id: 'r1', client_id: null, deal_id: 'd1' });
  return x;
};
const al = (id, severity, entity_type, entity_id, extra = {}) => ({ id, event_key: id, rule: 'burn_warn', severity, entity_type, entity_id, title: 'T ' + id, ...extra });

test('alertas: se agrupan por cliente (directo, por proyecto de la tarea o por la oportunidad de la propuesta)', () => {
  const x = idx();
  assert.equal(clientIdOf(al('a', 'info', 'task', 't1'), x), 'c1');
  assert.equal(groupOf(al('a', 'info', 'proposal', 'r1'), x).label, 'Andes Outdoor');
  assert.equal(groupOf(al('a', 'info', 'time', 'm1'), x).key, 'me:time');
  const g = groupAlerts([al('a', 'warning', 'project', 'p1'), al('b', 'critical', 'invoice', 'i1'), al('c', 'info', 'task', 't1'),
    al('d', 'warning', 'project', 'p2', { read_at: '2026-11-01' }), al('e', 'warning', 'deal', 'd1'), al('f', 'info', 'proposal', 'r1')], x);
  assert.deepEqual(g.map(y => y.label), ['Vinos del Sur', 'Andes Outdoor', 'FitBox']);
  assert.equal(g[0].items.length, 3);
  assert.equal(g[0].top.id, 'b', 'la más grave sin leer arriba');
  assert.equal(g[0].critical, 1);
  assert.equal(g[2].unread, 0, 'lo leído va al final');
});

test('alertas: missingRefs pide solo lo que falta (y la segunda vuelta)', () => {
  const x = emptyIndex();
  const items = [al('a', 'info', 'task', 't9'), al('b', 'info', 'client', 'c7'), al('c', 'info', 'time', 'm1')];
  let need = missingRefs(items, x);
  assert.deepEqual([...need.task], ['t9']); assert.deepEqual([...need.client], ['c7']); assert.equal(need.project.size, 0);
  x.task.set('t9', { id: 't9', client_id: null, project_id: 'p9' });
  need = missingRefs(items, x);
  assert.deepEqual([...need.project], ['p9']);
  x.project.set('p9', { id: 'p9', client_id: 'c7' }); x.client.set('c7', { id: 'c7', name: 'X' });
  need = missingRefs(items, x);
  assert.ok(Object.values(need).every(s => !s.size));
});

test('campana: el número rojo cuenta solo las críticas sin leer; lo demás es un punto neutro', () => {
  const html = read('index.html');
  assert.match(html, /class="bell-count crit" x-show="\$store\.alerts\.critical\.length"/);
  assert.match(html, /class="bell-dot"/);
  assert.match(html, /\$store\.alerts\.groups/);
  assert.match(html, /markGroup\(g\)/); assert.match(html, /snoozeGroup\(g\)/); assert.match(html, /muteFromGroup\(c\.key\)/);
  assert.match(read('views/home.html'), /\$store\.alerts\.openGroup\(g\)/, 'Inicio muestra los mismos grupos');
});

test('refresco automático: el shell avisa con gf:refresh y los page-head no tienen «Actualizar»', () => {
  const sh = read('js/shell.js');
  assert.match(sh, /new CustomEvent\('gf:refresh'/);
  assert.match(sh, /visibilitychange/);
  for (const m of ['home', 'clients', 'projects', 'tasks', 'time', 'invoices', 'expenses', 'crm', 'proposals', 'content', 'capacity', 'reports', 'team', 'strategy', 'dev'])
    assert.match(read(`js/modules/${m}.js`), new RegExp(`'gf:refresh'.*page === '${m}'`), m);
  for (const v of ['strategy', 'content', 'tasks', 'crm', 'dev']) assert.doesNotMatch(read(`views/${v}.html`), /aria-label="Actualizar"/, v);
});

test('menú: Estrategia sale del menú (vive en la ficha del cliente) y «Reportar un error» va en el menú de la persona', () => {
  assert.match(read('js/modules/strategy.js'), /menu: false, parent: 'clients'/);
  assert.match(read('js/shell.js'), /x\.menu !== false/);
  assert.match(read('js/modules/clients.js'), /id: 'estrategia', label: 'Estrategia'/);
  const html = read('index.html');
  assert.doesNotMatch(html, /report-btn/);
  assert.match(html, /role="menuitem" @click="openReport\(\)"/);
});

test('gráficos: hbars recorta la escala con `clip` y Margen por cliente lo usa', () => {
  assert.match(read('js/charts.js'), /spec\.clip/);
  assert.match(read('js/modules/home.js'), /clip: MARGIN_CLIP/);
});
