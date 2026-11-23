// Columna «Aprobada» del tablero de tareas (20261210000100_task_approved): orden de las columnas, la regla de aprobación que la demo copia de la
// base (approved_at / approved_by) y que la migración, el catálogo del MCP y la app usan los mismos cinco estados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const T = await import('../js/modules/tasks.js');
const { LABELS } = await import('../js/core.js');

const SQL = readFileSync(new URL('../supabase/migrations/20261210000100_task_approved.sql', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../views/tasks.html', import.meta.url), 'utf8');
const CSS = ['base', 'components', 'shell', 'patterns', 'states', 'responsive'].map(f => readFileSync(new URL(`../ui/${f}.css`, import.meta.url), 'utf8')).join('\n');
const THEME = readFileSync(new URL('../ui/tokens.css', import.meta.url), 'utf8');
const ICONS = readFileSync(new URL('../ui/icons.svg', import.meta.url), 'utf8');

test('columnas: Pendiente → Aprobada → En curso → En revisión → Terminada', () => {
  assert.deepEqual(T.COLUMNS.map(c => c.key), ['pending', 'approved', 'in_progress', 'review', 'done']);
  assert.equal(LABELS.taskStatus.approved, 'Aprobada');
});

test('los mismos estados en la base, en list_tasks del MCP y en las etiquetas del webhook', () => {
  const check = SQL.match(/task_status_check CHECK \(status IN \(([^)]*)\)\)/)[1].match(/'([a-z_]+)'/g).map(s => s.slice(1, -1));
  assert.deepEqual(check, Object.keys(LABELS.taskStatus));
  const tool = JSON.parse(SQL.match(/'\{input_schema,properties,status,enum\}', '(\[[^\]]*\])'/)[1]);
  assert.deepEqual(tool, ['open', ...Object.keys(LABELS.taskStatus), 'all']);
  const labels = Object.fromEntries([...SQL.match(/FUNCTION private\.task_status_label[\s\S]*?\$\$([\s\S]*?)\$\$/)[1].matchAll(/WHEN '([a-z_]+)' THEN '([^']+)'/g)].map(m => [m[1], m[2]]));
  assert.deepEqual(labels, LABELS.taskStatus, 'el bot recibe las mismas etiquetas que ve la persona');
  const prio = Object.fromEntries([...SQL.match(/FUNCTION private\.task_priority_label[\s\S]*?\$\$([\s\S]*?)\$\$/)[1].matchAll(/WHEN '([a-z_]+)' THEN '([^']+)'/g)].map(m => [m[1], m[2]]));
  assert.deepEqual(prio, LABELS.priority);
});

test('approves: solo al ENTRAR a «Aprobada» (o al crearla aprobada)', () => {
  assert.equal(T.approves('approved', { status: 'pending' }), true);
  assert.equal(T.approves('approved', { status: 'in_progress' }), true);
  assert.equal(T.approves('approved', null), true, 'creada aprobada');
  assert.equal(T.approves('approved', { status: 'approved' }), false, 'volver a guardar una aprobada no es aprobar');
  assert.equal(T.approves('in_progress', { status: 'approved' }), false);
});

test('approvalFor: igual que c_task_approval de la base', () => {
  const a = T.approvalFor('approved', { status: 'pending', approved_at: null, approved_by: null }, 'm1');
  assert.equal(a.approved_by, 'm1');
  assert.ok(a.approved_at);
  const kept = { status: 'approved', approved_at: '2026-11-10T12:00:00.000Z', approved_by: 'm2' };
  assert.deepEqual(T.approvalFor('approved', kept, 'm1'), { approved_at: kept.approved_at, approved_by: 'm2' }, 'ya aprobada: no cambia');
  assert.deepEqual(T.approvalFor('in_progress', kept, 'm3'), { approved_at: kept.approved_at, approved_by: 'm2' }, 'sigue su camino: se conserva');
  assert.deepEqual(T.approvalFor('pending', kept, 'm1'), { approved_at: null, approved_by: null }, 'vuelve a Pendiente: se limpia');
  assert.deepEqual(T.approvalFor('pending', null, 'm1'), { approved_at: null, approved_by: null });
  assert.equal(T.NO_APPROVE, SQL.match(/RAISE EXCEPTION '(Solo quien gestiona[^']*)'/)[1], 'el mismo mensaje en la demo y en la base');
});

test('la columna nueva tiene ícono, color (claro y oscuro) y leyenda en el Gantt', () => {
  assert.match(ICONS, /<symbol id="st-approved"/);
  assert.match(CSS, /\.st-approved \{ color: var\(--status-approved\); \}/);
  assert.match(CSS, /\.column\[data-col="approved"\]/);
  assert.match(CSS, /\.g-bar\[data-st="approved"\]/);
  assert.equal((THEME.match(/--status-approved:/g) || []).length, 2);
  assert.match(HTML, /data-st="approved">Aprobada</);
});
