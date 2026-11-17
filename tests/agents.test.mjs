// Agentes de IA (20261214000100_ai_agents): reglas de js/data/agents.js, los mismos mensajes que la base, las alertas de la IA en la demo
// (computeAlerts, iguales a current_alerts) y que la app no muestre a los agentes como personas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const G = await import('../js/data/agents.js');
const AI = await import('../js/data/task-ai.js');
const { computeAlerts, CATEGORIES } = await import('../js/data/alerts.js');
const SQL = readFileSync(new URL('../supabase/migrations/20261214000100_ai_agents.sql', import.meta.url), 'utf8');
const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('los mismos mensajes que la base y que la Edge Function connections', () => {
  for (const k of ['name', 'owner', 'role', 'dup', 'url']) assert.ok(SQL.includes(G.MSG[k]), k);
  assert.ok(read('supabase/functions/connections/index.ts').includes(G.MSG.key));
  assert.ok(read('supabase/functions/connections/index.ts').includes(G.MSG.url));
  for (const k of ['pickAgent', 'noAgent']) assert.ok(SQL.includes(AI.MSG[k]), k);
});

test('agentProblem: nombre, dueño persona activa, rol sin «*» y nombre único', () => {
  const roles = [{ id: 'own', perms: ['*'] }, { id: 'acc', perms: ['tareas:*'] }];
  const members = [{ id: 'm1', name: 'Sofía', active: true }, { id: 'm2', name: 'Tomás', active: false }, { id: 'g1', name: 'Grok de Sofía', kind: 'ai', active: true }];
  const ok = { name: 'Grok de Tomás', owner: 'm1', role: 'acc' };
  assert.equal(G.agentProblem(ok, { roles, members }), '');
  assert.equal(G.agentProblem({ ...ok, name: 'G' }, { roles, members }), G.MSG.name);
  assert.equal(G.agentProblem({ ...ok, owner: 'm2' }, { roles, members }), G.MSG.owner, 'persona inactiva');
  assert.equal(G.agentProblem({ ...ok, owner: 'g1' }, { roles, members }), G.MSG.owner, 'un agente no es dueño de otro');
  assert.equal(G.agentProblem({ ...ok, role: 'own' }, { roles, members }), G.MSG.role);
  assert.equal(G.agentProblem({ ...ok, name: 'grok de sofía' }, { roles, members }), G.MSG.dup);
});

test('endpointProblem: https y la key completa', () => {
  assert.equal(G.endpointProblem({ url: 'https://hooks.example/x', auth: 'Bearer abcdefgh123' }), '');
  assert.equal(G.endpointProblem({ url: 'http://hooks.example/x', auth: 'abcdefgh123' }), G.MSG.url);
  assert.equal(G.endpointProblem({ url: 'https://hooks.example/x', auth: 'corta' }), G.MSG.key);
  assert.equal(G.endpointProblem({ url: 'https://hooks.example/x', auth: 'con espacios adentro' }), G.MSG.key);
});

test('freshResults y resultTitle', () => {
  const rows = [{ id: 'b', status: 'done', finished_at: '2026-11-12T10:00:00Z' }, { id: 'a', status: 'failed', finished_at: '2026-11-12T09:00:00Z' },
    { id: 'c', status: 'working', finished_at: null }, { id: 'd', status: 'done', finished_at: '2026-11-12T11:00:00Z' }];
  assert.deepEqual(G.freshResults(rows, new Set(['d']), ['x']).map(r => r.id), ['a', 'b'], 'sin las vistas ni las en curso, de la más vieja a la más nueva');
  assert.equal(G.resultTitle({ status: 'failed', task: { title: 'Anuncio' } }, 'Grok de Ana'), 'Grok de Ana no pudo terminar «Anuncio»');
  assert.equal(G.resultTitle({ status: 'done', task: { title: 'Anuncio' } }, 'Grok de Ana'), 'Grok de Ana terminó «Anuncio»');
});

test('alertas de la IA en la demo: urgente si falló (14 días), informativa si terminó (3 días), solo para quien pidió y el último pedido', () => {
  const ago = h => new Date(Date.now() - h * 3600e3).toISOString();
  const data = {
    members: [{ id: 'me', name: 'Yo', active: true }, { id: 'g1', name: 'Grok de Ana', kind: 'ai', active: true }],
    task: [{ id: 't1', title: 'Anuncio', status: 'pending' }, { id: 't2', title: 'Video', status: 'pending' }, { id: 't3', title: 'Vieja', status: 'pending' }, { id: 't4', title: 'Reintentada', status: 'pending' }],
    task_ai_run: [
      { id: 'r1', task_id: 't1', status: 'failed', requested_by: 'me', agent_id: 'g1', requested_at: ago(3), finished_at: ago(2), note: 'Faltan los links' },
      { id: 'r2', task_id: 't2', status: 'done', requested_by: 'me', agent_id: 'g1', requested_at: ago(2), finished_at: ago(1), note: null },
      { id: 'r3', task_id: 't3', status: 'done', requested_by: 'me', agent_id: 'g1', requested_at: ago(100), finished_at: ago(99) },
      { id: 'r4', task_id: 't4', status: 'failed', requested_by: 'me', agent_id: 'g1', requested_at: ago(5), finished_at: ago(4) },
      { id: 'r5', task_id: 't4', status: 'working', requested_by: 'me', agent_id: 'g1', requested_at: ago(1), finished_at: null },
    ],
  };
  const list = computeAlerts(data, { id: 'me', permissions: ['*'] }, { today: new Date().toISOString().slice(0, 10) }).filter(a => a.rule.startsWith('task_ai_'));
  assert.deepEqual(list.map(a => [a.rule, a.severity, a.title, a.detail]), [
    ['task_ai_failed', 'critical', 'Grok de Ana no pudo terminar «Anuncio»', 'Faltan los links'],
    ['task_ai_done', 'info', 'Grok de Ana terminó «Video»', 'Revisá el resultado en la tarea.'],
  ]);
  assert.equal(computeAlerts(data, { id: 'otro', permissions: ['*'] }, { today: '2026-11-12' }).filter(a => a.rule.startsWith('task_ai_')).length, 0);
  assert.ok(CATEGORIES.find(c => c.key === 'work').rules.includes('task_ai_failed'));
  assert.ok(SQL.includes("'task_ai_failed:' || r.id") && SQL.includes("'severity', 'critical'"), 'la base, igual');
});

test('la app no muestra a los agentes como personas (selectores, capacidad, horas, equipo)', () => {
  for (const f of ['js/modules/crm.js', 'js/modules/content.js', 'js/modules/clients.js', 'js/modules/projects.js', 'js/modules/strategy.js', 'js/modules/time.js',
    'js/modules/capacity.js', 'js/modules/import.js']) {
    const s = read(f);
    assert.match(s, /\.eq\('kind', 'human'\)/, f + ': la consulta real sin agentes');
    assert.match(s, /m\.kind !== 'ai'/, f + ': la demo sin agentes');
  }
  assert.match(read('js/modules/team.js'), /members\.filter\(m => m\.kind !== 'ai'\)/);
  assert.match(read('js/modules/tasks.js'), /get assignable\(\) \{ return this\.members\.filter\(m => m\.kind !== 'ai'/);
  assert.match(SQL, /m\.kind = 'human'\s+AND \(m\.auth_user_id IS NULL/, 'no son invitaciones pendientes');
});

test('la vista: agentes, token una sola vez, rutina, modal con la respuesta y «Responder a…»', () => {
  const v = read('views/agents.html'), t = read('views/tasks.html');
  assert.match(v, /Crear token/); assert.match(v, /Configurar rutina/); assert.match(v, /no se vuelve a mostrar/);
  assert.match(v, /x-ref="result"/); assert.match(v, /Responder a/); assert.match(v, /Abrir tarea/);
  assert.match(t, /id="task-ai-agent"/); assert.match(t, /id="task-ai-msg"/); assert.match(t, /replyAi\(\)/); assert.match(t, /isAgent\(c\.author_id\)/);
  assert.match(read('js/main.js'), /import '\.\/modules\/agents\.js';/);
});
