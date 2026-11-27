// Tests de las funciones puras del módulo Contenidos (transiciones de estado, permisos del asignado, cuadrícula del mes, validación).
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const C = await import('../js/modules/content.js');

const item = (status, extra = {}) => ({ id: 'ci1', status, assigned_to: 'm5', publish_on: '2026-11-05', ...extra });
const mgr = { canManage: true, meId: 'm1' }, mine = { canManage: false, meId: 'm5' }, other = { canManage: false, meId: 'm3' };

test('transiciones: el flujo completo es válido y no se saltea la aprobación', () => {
  const path = ['idea', 'in_progress', 'internal_review', 'client_review', 'approved', 'scheduled', 'published'];
  for (let i = 0; i < path.length - 1; i++) assert.ok(C.canTransition(path[i], path[i + 1]), path[i] + ' → ' + path[i + 1]);
  assert.ok(C.canTransition('client_review', 'changes_requested'));
  assert.ok(C.canTransition('changes_requested', 'client_review'));
  assert.equal(C.canTransition('idea', 'approved'), false);
  assert.equal(C.canTransition('internal_review', 'approved'), false);   // aprobar solo desde «Esperando al cliente»
  assert.equal(C.canTransition('in_progress', 'published'), false);
  assert.deepEqual(C.TRANSITIONS.published, []);
  for (const [from, tos] of Object.entries(C.TRANSITIONS)) for (const to of tos) { assert.ok(C.STATUSES.includes(to)); assert.notEqual(from, to); }
  assert.deepEqual(Object.keys(C.TRANSITIONS), C.STATUSES);
});

test('statusError: permisos de manage, del asignado y transiciones inválidas', () => {
  assert.equal(C.statusError(item('client_review'), 'approved', mgr), '');
  assert.match(C.statusError(item('idea'), 'published', mgr), /No se puede pasar de «Idea» a «Publicado»/);
  // asignado sin manage: solo hacia producción o revisión interna
  assert.equal(C.statusError(item('in_progress'), 'internal_review', mine), '');
  assert.equal(C.statusError(item('internal_review'), 'in_progress', mine), '');
  assert.equal(C.statusError(item('changes_requested'), 'in_progress', mine), '');
  assert.equal(C.statusError(item('internal_review'), 'client_review', mine), C.NO_EDIT);
  assert.equal(C.statusError(item('client_review'), 'approved', mine), C.NO_EDIT);
  // otra persona sin manage: nada
  assert.equal(C.statusError(item('in_progress'), 'internal_review', other), C.NO_EDIT);
  assert.equal(C.statusError(item('in_progress'), 'nope', mgr), 'Estado de contenido inválido.');
  assert.deepEqual(C.allowedTargets(item('in_progress'), mine), ['internal_review']);
  assert.deepEqual(C.allowedTargets(item('client_review'), mgr), ['approved', 'changes_requested', 'internal_review']);
  assert.deepEqual(C.allowedTargets(item('published'), mgr), []);
});

test('monthGrid: semanas completas de lunes a domingo que cubren el mes', () => {
  const g = C.monthGrid('2026-11-01', '2026-11-03');
  assert.equal(g[0][0].date, '2026-10-26');               // el 1/11/2026 es domingo
  assert.equal(g[0][6].date, '2026-11-01');
  assert.equal(g.at(-1).at(-1).date, '2026-12-06');
  assert.equal(g.length, 6);
  assert.ok(g.every(w => w.length === 7));
  assert.equal(g[0][0].inMonth, false); assert.equal(g[0][6].inMonth, true);
  const today = g.flat().filter(d => d.isToday); assert.equal(today.length, 1); assert.equal(today[0].date, '2026-11-03');
  assert.ok(g.flat().filter(d => d.weekend).every(d => [0, 6].includes(new Date(d.date + 'T00:00:00Z').getUTCDay())));
  const feb = C.monthGrid('2027-02-15', '2026-11-03');     // febrero 2027 empieza lunes: 4 semanas justas
  assert.equal(feb.length, 4); assert.equal(feb[0][0].date, '2027-02-01'); assert.equal(feb[3][6].date, '2027-02-28');
  assert.deepEqual(C.weekDays('2026-11-08'), ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08']);
});

test('byDay y cmpItems: agrupa por fecha y ordena por hora', () => {
  const m = C.byDay([{ id: 'a', title: 'B', publish_on: '2026-11-05', publish_time: '18:00' }, { id: 'b', title: 'A', publish_on: '2026-11-05', publish_time: '09:30:00' },
    { id: 'c', title: 'C', publish_on: null }, { id: 'd', title: 'D', publish_on: '2026-11-06' }]);
  assert.deepEqual(m.get('2026-11-05').map(x => x.id), ['b', 'a']);
  assert.equal(m.size, 2);
});

test('needsAction: cambios pedidos o por publicar en ≤ 2 días sin aprobar', () => {
  const today = '2026-11-03';
  assert.ok(C.needsAction(item('changes_requested', { publish_on: '2026-12-01' }), today));
  assert.ok(C.needsAction(item('in_progress', { publish_on: '2026-11-05' }), today));
  assert.ok(C.needsAction(item('client_review', { publish_on: '2026-11-01' }), today));    // atrasada
  assert.equal(C.needsAction(item('in_progress', { publish_on: '2026-11-06' }), today), false);
  assert.equal(C.needsAction(item('approved', { publish_on: '2026-11-03' }), today), false);
  assert.equal(C.needsAction(item('idea', { publish_on: null }), today), false);
});

test('clearsApproval: editar copy o material de una aprobada', () => {
  const prev = item('approved', { copy: 'Hola', asset_url: 'https://drive.google.com/x' });
  assert.ok(C.clearsApproval(prev, { copy: 'Hola!' }));
  assert.ok(C.clearsApproval(prev, { asset_url: 'https://canva.com/y' }));
  assert.equal(C.clearsApproval(prev, { copy: 'Hola', title: 'Otro' }), false);
  assert.equal(C.clearsApproval(prev, { publish_on: '2026-11-09' }), false);
  assert.equal(C.clearsApproval({ ...prev, status: 'scheduled' }, { copy: 'x' }), false);
  assert.equal(C.clearsApproval({ ...prev, copy: null }, { copy: '' }), false);
});

test('validateItem e isHttps', () => {
  const ok = { client_id: 'c1', title: 'Post', channel: 'instagram', format: 'post', publish_on: '2026-11-05', publish_time: '18:00', asset_url: 'https://drive.google.com/a' };
  assert.equal(C.validateItem(ok), '');
  assert.match(C.validateItem({ ...ok, client_id: '' }), /cliente/);
  assert.match(C.validateItem({ ...ok, title: '  ' }), /título/);
  assert.match(C.validateItem({ ...ok, channel: 'myspace' }), /canal/);
  assert.match(C.validateItem({ ...ok, asset_url: 'http://drive.google.com/a' }), /https/);
  assert.match(C.validateItem({ ...ok, asset_url: 'javascript:alert(1)' }), /https/);
  assert.match(C.validateItem({ ...ok, publish_time: '25:00' }), /hora/);
  assert.match(C.validateItem({ ...ok, publish_on: '' }), /fecha antes de la hora/);
  assert.ok(C.isHttps('') && C.isHttps('https://figma.com/file/x') && !C.isHttps('https://') && !C.isHttps('ftp://x.com'));
  assert.equal(C.CHANNEL_LIMITS.x.max, 280); assert.equal(C.CHANNEL_LIMITS.instagram.max, 2200);
  assert.equal(C.timeText('18:30:00'), '18:30');
});

test('itemErrors: un error por campo, en el orden de validateItem', () => {
  const ok = { client_id: 'c1', title: 'Post', channel: 'instagram', format: 'post', publish_on: '', publish_time: '', copy: '', asset_url: '', published_url: '' };
  assert.deepEqual(C.itemErrors(ok), {});
  const e = C.itemErrors({ ...ok, client_id: '', title: ' ', asset_url: 'http://x.com', publish_time: '10:00' });
  assert.deepEqual(Object.keys(e), ['client_id', 'title', 'publish_on', 'asset_url']);
  assert.equal(C.validateItem({ ...ok, client_id: '', title: ' ' }), e.client_id);
});

test('carriles del tablero: cubren los 8 estados una sola vez y respetan TRANSITIONS y permisos', () => {
  assert.deepEqual(C.LANES.flatMap(l => l.statuses), C.STATUSES);
  assert.equal(C.laneOf('client_review'), 'revision');
  assert.equal(C.laneOf('scheduled'), 'listas');
  // otro carril con un único estado válido
  assert.deepEqual(C.laneTargets(item('client_review'), 'listas', mgr), ['approved']);
  assert.deepEqual(C.laneTargets(item('approved'), 'revision', mgr), ['client_review']);
  // otro carril con varios estados válidos: elige
  assert.deepEqual(C.laneTargets(item('approved'), 'produccion', mgr), ['in_progress']);
  assert.deepEqual(C.laneTargets(item('client_review'), 'revision', mgr), ['internal_review', 'changes_requested']);
  // ninguno válido
  assert.deepEqual(C.laneTargets(item('idea'), 'listas', mgr), []);
  assert.deepEqual(C.laneTargets(item('internal_review'), 'publicadas', mgr), []);
  // sin permiso de manage: solo producción y revisión interna del asignado
  assert.deepEqual(C.laneTargets(item('in_progress'), 'revision', mine), ['internal_review']);
  assert.deepEqual(C.laneTargets(item('in_progress'), 'listas', mine), []);
  assert.deepEqual(C.laneTargets(item('in_progress'), 'revision', other), []);
});

test('cada estado tiene un ícono propio (no solo color)', () => {
  assert.deepEqual(Object.keys(C.STATUS_ICON), C.STATUSES);
  assert.equal(new Set(Object.values(C.STATUS_ICON)).size, C.STATUSES.length);
});

test('botones de estado: todos con verbo (Marcar programada / Marcar publicada)', () => {
  assert.equal(C.ACTION_LABEL.scheduled, 'Marcar programada');
  assert.equal(C.ACTION_LABEL.published, 'Marcar publicada');
});

test('tablero: encabezado de carril en una línea de alto fijo, contadores con su significado y filtros agrupados', async () => {
  const { readFileSync } = await import('node:fs');
  const view = readFileSync(new URL('../views/content.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../ui/modules/content.css', import.meta.url), 'utf8');
  const head = view.slice(view.indexOf('<header class="column-head"'), view.indexOf('</header>', view.indexOf('<header class="column-head"')));
  // título, total y contadores dentro del grupo que se oculta entero; el «+» afuera, en la misma línea
  assert.match(head, /class="cc-lane-main">.*cc-lane-title.*class="count".*cc-lane-sub/s);
  assert.ok(head.indexOf('</span></span>\n            <button') > 0, 'el «+» va después de .cc-lane-main, dentro del encabezado');
  // cada contador dice qué cuenta (tooltip + aria-label) y el encabezado los resume
  assert.match(head, /role="img" :title="laneCountLabel\(l, s\)" :aria-label="laneCountLabel\(l, s\)"/);
  assert.match(head, /:title="l\.label \+ ': ' \+ laneSummary\(l\)"/);
  assert.match(css, /\.cc-board \.column-head \{[^}]*flex-wrap: nowrap;[^}]*height: 2\.5rem;/);
  assert.match(css, /\.cc-lane-main \{[^}]*flex-wrap: wrap;[^}]*height: 2\.5rem;[^}]*overflow: hidden;/);
  // los chips de filtro forman un grupo (nunca queda «Mías» solo en otra línea)
  const filters = view.slice(view.indexOf('<div class="cc-filters">'), view.indexOf('<span class="grow"></span>'));
  for (const chip of ['pop-cc-client', 'pop-cc-assignee', 'filters.mine = !filters.mine']) assert.ok(filters.includes(chip), chip);
});
