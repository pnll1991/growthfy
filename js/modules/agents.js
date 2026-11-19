// Integrantes de IA (20261214000100_ai_agents, 20261215000100_ai_teammates): datos para Equipo (js/modules/team.js). Una IA es un integrante más
// que entra por el MCP en vez de por email: su «contraseña» es su token (va a la bóveda de su Grok Bot) y, opcional, la rutina (URL + key del
// webhook de su Grok Bot) a donde le llegan las tareas que se le asignan y los mensajes con @. Sin pantalla propia: todo se hace en Equipo.
// Permisos (la base los vuelve a validar): crear y editar agentes pide equipo:manage, o ia:manage si el rol del agente no tiene permisos que
// quien lo administra no tenga (20261218000100_no_money); el token y la rutina, lo mismo o ser su dueño.
import { app, demo, db, check, functionError } from '../core.js';
import { demoDb, table, demoHas, demoPerms, demoMeId, delay, fail, deny, nowIso } from '../demo/db.js';
import { effective } from '../rbac.js';
import { agentProblem, endpointProblem } from '../data/agents.js';

const MANAGE = 'equipo:manage', AI_MANAGE = 'ia:manage';
/** Como private.ai_can_manage: equipo:manage, o ia:manage con un rol que no tenga permisos que la persona no tenga. */
const demoCanManage = roleId => {
  if (demoHas(MANAGE)) return true;
  const r = demoDb.roles.find(x => x.id === roleId), mine = demoPerms();
  return demoHas(AI_MANAGE) && !!r && effective({ role: r.perms || [] }).every(c => mine.includes(c));
};

// ---------------------------------------------------------------- datos
const realApi = {
  async list() { return check(await db.rpc('list_ai_agents')) || []; },
  async roles(tid) { return check(await db.from('role').select('id, name, perms').eq('tenant_id', tid).order('name')); },
  async people(tid) { return check(await db.from(app().memberTable).select('id, name, active').eq('tenant_id', tid).eq('kind', 'human').eq('active', true).order('name')); },
  async create(a) { return check(await db.rpc('create_ai_agent', { p_name: a.name, p_owner: a.owner, p_role: a.role })); },
  async update(id, p) { return check(await db.rpc('update_ai_agent', { p_agent: id, p_name: p.name ?? null, p_role: p.role ?? null, p_owner: p.owner ?? null, p_active: p.active ?? null })); },
  async createToken(id) { return check(await db.rpc('create_ai_agent_token', { p_agent: id })); },
  async revokeTokens(id) { return check(await db.rpc('revoke_ai_agent_tokens', { p_agent: id })); },
  /** Probar avisos (20261217000100): encola un aviso de prueba a su rutina; testStatus dice si llegó. */
  async test(id) { return check(await db.rpc('test_ai_agent', { p_agent: id })); },
  async testStatus(eventId) { return check(await db.rpc('ai_agent_test_status', { p_event: eventId })); },
  async endpoint(id, body) {
    const { data, error } = await db.functions.invoke('connections', { body: { action: 'agent_endpoint', agent_id: id, ...body } });
    if (error) throw new Error((await functionError(error, 'connections')).message || error.message);
    return data;
  },
};

const agentRow = m => {
  const owner = demoDb.members.find(o => o.id === m.ai_owner_id), role = demoDb.roles.find(r => r.id === m.role_id);
  const admin = demoCanManage(m.role_id) || m.ai_owner_id === demoMeId();
  return { id: m.id, name: m.name, title: m.title, active: m.active, created_at: m.created_at, owner: owner ? { id: owner.id, name: owner.name } : null,
    role: role ? { id: role.id, name: role.name } : null, can_admin: admin,
    ...(admin ? { endpoint: m.endpoint || null, tokens: (m.tokens || []).filter(t => !t.revoked_at) } : {}) };
};
const demoAgent = id => { const m = demoDb.members.find(x => x.id === id && x.kind === 'ai'); if (!m) fail('No existe ese agente.', 'P0002'); return m; };
const demoAdmin = m => { if (!(demoCanManage(m.role_id) || m.ai_owner_id === demoMeId())) deny('Solo quien administra el equipo o el dueño del agente pueden hacer esto.'); };
const ROLE_TOO_BIG = 'Ese rol tiene permisos que vos no tenés: elegí uno con tus permisos o menos.';
const demoApi = {
  async list() { await delay(150); return demoDb.members.filter(m => m.kind === 'ai').map(agentRow).sort((a, b) => (b.active - a.active) || a.name.localeCompare(b.name, 'es')); },
  async roles() { return table('role').list(); },
  async people() { return table('member').list(m => m.kind !== 'ai' && m.active !== false).map(({ id, name, active }) => ({ id, name, active })); },
  async create(a) {
    await delay(); if (!(demoHas(MANAGE) || demoHas(AI_MANAGE))) deny('Solo quien administra el equipo o las IA puede crear agentes de IA.');
    const p = agentProblem(a, { roles: demoDb.roles, members: demoDb.members }); if (p) fail(p, '22023');
    if (!demoCanManage(a.role)) deny(ROLE_TOO_BIG);
    const row = table('member').insert({ auth_user_id: 'ai-' + Math.random().toString(36).slice(2), name: a.name.trim(), email: `ia-${Date.now()}@agentes.growthfy.invalid`,
      role_id: a.role, grants: [], denies: [], title: 'Agente de IA', cost_rate_cents: 0, bill_rate_cents: 0, rate_currency: 'ARS', weekly_capacity_minutes: 0,
      active: true, is_owner: false, kind: 'ai', ai_owner_id: a.owner, tokens: [], endpoint: null });
    return agentRow(row);
  },
  async update(id, p) {
    await delay();
    const m = demoAgent(id), patch = {};
    if (!demoCanManage(m.role_id)) deny('Solo quien administra el equipo o las IA puede editar agentes de IA (y solo los de un rol con tus permisos o menos).');
    if (p.role && !demoCanManage(p.role)) deny(ROLE_TOO_BIG);
    if (p.role) { if (!demoDb.roles.some(r => r.id === p.role && !(r.perms || []).includes('*'))) fail('Elegí un rol para el agente (no puede ser el de dueño: un agente no tiene todos los permisos).', '22023'); patch.role_id = p.role; }
    if (p.active != null) { patch.active = !!p.active; if (!p.active) patch.tokens = (m.tokens || []).map(t => ({ ...t, revoked_at: t.revoked_at || nowIso() })); }
    return agentRow(table('member').update(id, patch));
  },
  async createToken(id) {
    await delay(300); const m = demoAgent(id); demoAdmin(m);
    if (!m.active) fail('El agente está desactivado: activalo antes de crearle un token.', '22023');
    const live = (m.tokens || []).filter(t => !t.revoked_at);
    if (live.length >= 3) fail('El agente ya tiene 3 tokens activos: revocalos antes de crear otro.', '23514');
    const token = 'gf_pat_demo' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2), exp = new Date(Date.now() + 90 * 864e5).toISOString();
    table('member').update(id, { tokens: [...(m.tokens || []), { id: 'tk' + Date.now(), prefix: token.slice(0, 10), expires_at: exp, last_used_at: null, scopes: ['read', 'write'], revoked_at: null }] });
    return { token, prefix: token.slice(0, 10), expires_at: exp, scopes: ['read', 'write'] };
  },
  async test(id) { await delay(300); const m = demoAgent(id); demoAdmin(m); return { event_id: 'demo-test-' + id, destination: m.endpoint?.host || 'Growthfy Watch' }; },
  async testStatus() { await delay(400); return { status: 'ok', code: 200, error: null, note: 'En la demo no se manda nada: siempre «llegó».' }; },
  async revokeTokens(id) { await delay(); const m = demoAgent(id); demoAdmin(m); table('member').update(id, { tokens: (m.tokens || []).map(t => ({ ...t, revoked_at: t.revoked_at || nowIso() })) }); return 1; },
  async endpoint(id, body) {
    await delay(300); const m = demoAgent(id); demoAdmin(m);
    if (body.clear) { table('member').update(id, { endpoint: null }); return { endpoint: null }; }
    const p = endpointProblem(body); if (p) fail(p, '22023');
    const endpoint = { host: new URL(body.url).host, hint: '…' + String(body.auth).trim().replace(/^authorization\s*:\s*/i, '').slice(-4), updated_at: nowIso() };
    table('member').update(id, { endpoint }); return { endpoint };
  },
};
const api = () => (demo ? demoApi : realApi);

/** Datos de los integrantes de IA (la pantalla es Equipo: js/modules/team.js). */
export const agentsApi = () => api();
