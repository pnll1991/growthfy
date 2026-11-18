// Agentes de IA (20261214000100_ai_agents): reglas de js/data/agents.js, los mismos mensajes que la base, las alertas de la IA en la demo
// (computeAlerts, iguales a current_alerts) y que la app no muestre a los agentes como personas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const G = await import('../js/data/agents.js');
const AI = await import('../js/data/task-ai.js');
const { CATEGORIES } = await import('../js/data/alerts.js');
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

test('routineInstructions: el agente trabaja como un compañero (update_task, @mención, nunca «Terminada»)', () => {
  const t = G.routineInstructions('Grok de Sol');
  assert.match(t, /«Grok de Sol»/);
  for (const k of ['task.ai_requested', 'task.ai_message', 'task.ai_canceled', 'get_task', 'update_task', '"in_progress"', '"review"', '"pending"', 'add_task_comment', 'Nunca la pases a «Terminada»'])
    assert.ok(t.includes(k), k);
  assert.ok(!t.includes('set_task_ai_status'), 'sin la tool obsoleta');
});

test('sin alertas especiales de la IA (20261215000100): avisa la @mención del agente', () => {
  assert.ok(!CATEGORIES.some(c => c.rules.includes('task_ai_failed')));
  const T = read('supabase/migrations/20261215000100_ai_teammates.sql');
  assert.match(T, /CREATE OR REPLACE FUNCTION public\.current_alerts\(\)[\s\S]*private\.current_alerts_pre_ai\(\)/);
});

test('la app no muestra a los agentes como personas (selectores, capacidad, horas, equipo)', () => {
  for (const f of ['js/modules/crm.js', 'js/modules/content.js', 'js/modules/clients.js', 'js/modules/projects.js', 'js/modules/strategy.js', 'js/modules/time.js',
    'js/modules/capacity.js', 'js/modules/import.js']) {
    const s = read(f);
    assert.match(s, /\.eq\('kind', 'human'\)/, f + ': la consulta real sin agentes');
    assert.match(s, /m\.kind !== 'ai'/, f + ': la demo sin agentes');
  }
  assert.match(read('js/modules/team.js'), /members\.filter\(m => m\.kind !== 'ai'\)/, 'en Equipo las IA no cuentan como personas (capacidad, utilización, último admin): van aparte en la misma lista');
  assert.match(read('js/modules/tasks.js'), /get assignable\(\) \{ return this\.members\.filter\(m => m\.active \|\| m\.id === this\.draft\.assigned_to\); \},   \/\/ con los agentes de IA/, 'en tareas sí: asignársela es dársela');
  assert.match(SQL, /m\.kind = 'human'\s+AND \(m\.auth_user_id IS NULL/, 'no son invitaciones pendientes');
});

test('una IA es un integrante más (Equipo): se invita como IA, aparece en la lista y su panel tiene «Acceso por MCP»; un solo lugar', () => {
  const v = read('views/team.html'), t = read('views/tasks.html'), j = read('js/modules/team.js');
  assert.match(v, /setInvKind\('ai'\)/, 'Invitar → IA');
  assert.match(v, /entra por MCP/);
  assert.match(v, /x-for="a in filteredAgents"/, 'en la misma lista del equipo');
  assert.match(v, /Acceso por MCP/); assert.match(v, /x-text="mcpUrl"/, 'la dirección del servidor MCP, para Grok Bot'); assert.match(v, /Copiar instrucciones/); assert.match(v, /Se muestra una sola vez/);
  assert.match(j, /agentsApi\(\)\.createToken\(a\.id\)/, 'alta en un paso: el token al sumarla');
  assert.doesNotMatch(v, /openAgents\(\)/, 'sin el panel aparte «Agentes de IA»');
  assert.doesNotMatch(read('index.html'), />Conectar con IA</, 'sin «Conectar con IA» en el menú');
  assert.doesNotMatch(read('js/main.js'), /modules\/agents\.js/);
  assert.doesNotMatch(t, /id="task-ai-agent"|id="task-ai-msg"/);
  assert.match(t, /replyAi\(\)/); assert.match(t, /isAgent\(c\.author_id\)/); assert.match(t, /u\.kind === 'ai' \? ' · IA'/);
});

test('authValue: la app, connections y webhook-dispatch limpian «Authorization:» igual', () => {
  assert.equal(G.authValue('Authorization: Bearer abc'), 'Bearer abc');
  assert.equal(G.endpointProblem({ url: 'https://h.example/x', auth: 'Authorization: Bearer abcdefgh' }), '');
  assert.match(read('supabase/functions/connections/index.ts'), /replace\(\/\^authorization\\s\*:\\s\*\/i, ''\)/);
  assert.match(read('js/modules/team.js'), /auth: authValue\(this\.agHook\.auth\)/);
});
