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

test('cerrar el circuito (20261217000100): aprobar / pedir cambios, «terminó: revisala», probar avisos e instrucciones que preguntan todo junto', async () => {
  const t = read('views/tasks.html'), j = read('js/modules/tasks.js'), v = read('views/team.html');
  assert.match(t, /@click="approveTask\(\)"/); assert.match(t, /@click="requestChanges\(\)"/);
  assert.match(j, /const status = this\.isAgent\(prev\.assigned_to\) \? 'pending' : 'in_progress';/, 'a la IA se la devuelve a Pendiente (la retoma ella)');
  assert.ok(j.indexOf("await api().move(app().tenant.id, prev.id, { status,") < j.indexOf("await api().addComment(app().tenant.id, { task_id: prev.id, body,"), 'primero se mueve y después se comenta');
  assert.match(v, /@click="testAgent\(\)"/); assert.match(read('js/modules/agents.js'), /db\.rpc\('test_ai_agent'/);
  assert.match(read('js/alerts.js'), /member: \{ module: 'team', method: 'openPerson'/);
  const ins = G.routineInstructions('Grok de Ana');
  for (const k of ['preguntá TODO JUNTO', 'mencionando a quien te la dio (qué hiciste y los links)', '«Pendiente» o «En revisión», retomala', 'agent.test'])
    assert.ok(ins.includes(k), k);
  const { computeAlerts } = await import('../js/data/alerts.js');
  const data = { members: [{ id: 'me', name: 'Yo', active: true }, { id: 'g', name: 'Grok de Ana', kind: 'ai', active: true }],
    task: [{ id: 't1', title: 'Video', status: 'review', assigned_to: 'g' }, { id: 't2', title: 'Otra', status: 'in_progress', assigned_to: 'g' }],
    task_ai_run: [{ id: 'r1', task_id: 't1', status: 'done', requested_by: 'me', requested_at: '2026-11-12T10:00:00Z', note: 'Listo en Drive' },
                  { id: 'r2', task_id: 't2', status: 'working', requested_by: 'me', requested_at: '2026-11-12T10:00:00Z' }] };
  const a = computeAlerts(data, { id: 'me', permissions: ['*'] }, { today: '2026-11-12' }).filter(x => x.rule === 'task_ai_review');
  assert.deepEqual(a.map(x => [x.severity, x.title, x.detail]), [['warning', 'Grok de Ana terminó «Video»: revisala', 'Listo en Drive']]);
  const S56 = read('supabase/migrations/20261217000100_ai_review.sql');
  assert.ok(S56.includes("' terminó «' || r.title || '»: revisala'"), 'el mismo título en la base');
});

test('plantillas de brief: se agregan a la descripción sin repetirse', async () => {
  const AIm = await import('../js/data/task-ai.js');
  assert.deepEqual(AIm.BRIEF_TEMPLATES.map(b => b.key), ['video', 'ad', 'post', 'design', 'copy']);
  const d1 = AIm.withBrief('Video para Priam', 'video');
  assert.match(d1, /^Video para Priam\n\nObjetivo \(anuncio, institucional, redes\):/);
  assert.equal(AIm.withBrief(d1, 'video'), d1, 'no se repite');
  assert.match(read('views/tasks.html'), /@click="addBrief\(b\.key\)"/);
});
