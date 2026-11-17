// Agentes de IA (20261214000100_ai_agents): cada persona puede tener su propio Grok dentro de Growthfy («Grok de Paolo», «Grok de Sol»), con su
// nombre, su rol (permisos), su token (va a la bóveda de su Grok Bot) y su rutina (la URL y la key del webhook de su Grok Bot, a donde le llegan
// las tareas que se le asignan). Módulo oculto (sin pantalla propia): se abre desde Equipo o con ⌘K. Desde 20261215000100_ai_teammates el agente
// trabaja como un compañero más (asignar, @mencionar, mueve la tarea a «En curso» / «En revisión»): crear el agente ya le crea el token y da el
// texto con las instrucciones para su rutina.
// Permisos (la base los vuelve a validar): crear y editar agentes pide equipo:manage; el token y la rutina, equipo:manage o ser su dueño.
import { app, demo, db, check, helpers, register, instanceOf, functionError, store, emitChange } from '../core.js';
import { demoDb, table, requirePerm, demoHas, demoMeId, delay, fail, deny, nowIso } from '../demo/db.js';
import { agentProblem, endpointProblem, routineInstructions } from '../data/agents.js';

const MANAGE = 'equipo:manage';

// ---------------------------------------------------------------- datos
const realApi = {
  async list() { return check(await db.rpc('list_ai_agents')) || []; },
  async roles(tid) { return check(await db.from('role').select('id, name, perms').eq('tenant_id', tid).order('name')); },
  async people(tid) { return check(await db.from(app().memberTable).select('id, name, active').eq('tenant_id', tid).eq('kind', 'human').eq('active', true).order('name')); },
  async create(a) { return check(await db.rpc('create_ai_agent', { p_name: a.name, p_owner: a.owner, p_role: a.role })); },
  async update(id, p) { return check(await db.rpc('update_ai_agent', { p_agent: id, p_name: p.name ?? null, p_role: p.role ?? null, p_owner: p.owner ?? null, p_active: p.active ?? null })); },
  async createToken(id) { return check(await db.rpc('create_ai_agent_token', { p_agent: id })); },
  async revokeTokens(id) { return check(await db.rpc('revoke_ai_agent_tokens', { p_agent: id })); },
  async endpoint(id, body) {
    const { data, error } = await db.functions.invoke('connections', { body: { action: 'agent_endpoint', agent_id: id, ...body } });
    if (error) throw new Error((await functionError(error, 'connections')).message || error.message);
    return data;
  },
};

const agentRow = m => {
  const owner = demoDb.members.find(o => o.id === m.ai_owner_id), role = demoDb.roles.find(r => r.id === m.role_id);
  const admin = demoHas(MANAGE) || m.ai_owner_id === demoMeId();
  return { id: m.id, name: m.name, title: m.title, active: m.active, created_at: m.created_at, owner: owner ? { id: owner.id, name: owner.name } : null,
    role: role ? { id: role.id, name: role.name } : null, can_admin: admin,
    ...(admin ? { endpoint: m.endpoint || null, tokens: (m.tokens || []).filter(t => !t.revoked_at) } : {}) };
};
const demoAgent = id => { const m = demoDb.members.find(x => x.id === id && x.kind === 'ai'); if (!m) fail('No existe ese agente.', 'P0002'); return m; };
const demoAdmin = m => { if (!(demoHas(MANAGE) || m.ai_owner_id === demoMeId())) deny('Solo quien administra el equipo o el dueño del agente pueden hacer esto.'); };
const demoApi = {
  async list() { await delay(150); return demoDb.members.filter(m => m.kind === 'ai').map(agentRow).sort((a, b) => (b.active - a.active) || a.name.localeCompare(b.name, 'es')); },
  async roles() { return table('role').list(); },
  async people() { return table('member').list(m => m.kind !== 'ai' && m.active !== false).map(({ id, name, active }) => ({ id, name, active })); },
  async create(a) {
    await delay(); requirePerm(MANAGE, 'Solo quien administra el equipo puede crear agentes de IA.');
    const p = agentProblem(a, { roles: demoDb.roles, members: demoDb.members }); if (p) fail(p, '22023');
    const row = table('member').insert({ auth_user_id: 'ai-' + Math.random().toString(36).slice(2), name: a.name.trim(), email: `ia-${Date.now()}@agentes.growthfy.invalid`,
      role_id: a.role, grants: [], denies: [], title: 'Agente de IA', cost_rate_cents: 0, bill_rate_cents: 0, rate_currency: 'ARS', weekly_capacity_minutes: 0,
      active: true, is_owner: false, kind: 'ai', ai_owner_id: a.owner, tokens: [], endpoint: null });
    return agentRow(row);
  },
  async update(id, p) {
    await delay(); requirePerm(MANAGE, 'Solo quien administra el equipo puede editar agentes de IA.');
    const m = demoAgent(id), patch = {};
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
  async revokeTokens(id) { await delay(); const m = demoAgent(id); demoAdmin(m); table('member').update(id, { tokens: (m.tokens || []).map(t => ({ ...t, revoked_at: t.revoked_at || nowIso() })) }); return 1; },
  async endpoint(id, body) {
    await delay(300); const m = demoAgent(id); demoAdmin(m);
    if (body.clear) { table('member').update(id, { endpoint: null }); return { endpoint: null }; }
    const p = endpointProblem(body); if (p) fail(p, '22023');
    const endpoint = { host: new URL(body.url).host, hint: '…' + String(body.auth).trim().slice(-4), updated_at: nowIso() };
    table('member').update(id, { endpoint }); return { endpoint };
  },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
function aiAgents() {
  return {
    ...helpers, demo,
    agents: [], roles: [], people: [], loading: false, error: '', busy: '',
    form: { name: '', owner: '', role: '' }, formError: '', creating: false,
    reveal: null, hook: { id: null, url: '', auth: '', error: '' },

    init() { window.addEventListener('gf:context', () => { this.agents = []; this.reveal = null; }); },
    get canManage() { return app().has(MANAGE); },
    get assignableRoles() { return this.roles.filter(r => !(r.perms || []).includes('*')); },
    get active() { return this.agents.filter(a => a.active); },

    // ---- administrar
    async openAgents() {
      this.$refs.dlg.showModal(); this.error = ''; this.reveal = null; this.hook = { id: null, url: '', auth: '', error: '' };
      await this.load();
    },
    async load() {
      if (!app().tenant) return;
      this.loading = true;
      try {
        const tid = app().tenant.id;
        const [agents, roles, people] = await Promise.all([api().list(tid), api().roles(tid), api().people(tid)]);
        Object.assign(this, { agents, roles, people });
        if (!this.form.owner) this.form.owner = app().me?.id || '';
        if (!this.form.role) this.form.role = this.assignableRoles.find(r => /account|cuentas/i.test(r.name))?.id || this.assignableRoles[0]?.id || '';
      } catch (e) { this.error = this.msg(e); }
      this.loading = false;
    },
    suggestName() { const o = this.people.find(p => p.id === this.form.owner); return o ? 'Grok de ' + o.name.split(' ')[0] : 'Grok'; },
    async create() {
      if (this.creating) return;
      if (!this.form.name.trim()) this.form.name = this.suggestName();
      this.formError = agentProblem(this.form, { roles: this.roles, members: [...this.people, ...this.agents] });
      if (this.formError) return;
      this.creating = true;
      try {
        const a = await api().create(this.form);
        this.form.name = ''; app().toast('success', 'Agente creado', a.name + ': ya tiene su token. Pegalo en su Grok Bot junto con las instrucciones.');
        // alta en un paso: el token y las instrucciones para su rutina, juntos
        try { const t = await api().createToken(a.id); this.reveal = { agent: a.name, instructions: routineInstructions(a.name), ...t }; } catch (e) { this.error = this.msg(e); }
        emitChange('member', 'agents');   // tareas y comentarios ya lo pueden elegir y mencionar
        await this.load();
      } catch (e) { this.formError = this.msg(e); }
      this.creating = false;
    },
    async setRole(a, role) { await this.run(a, () => api().update(a.id, { role }), 'Rol actualizado'); },
    async toggle(a) { await this.run(a, () => api().update(a.id, { active: !a.active }), a.active ? 'Agente desactivado (sus tokens quedaron revocados)' : 'Agente activado'); },
    async newToken(a) {
      this.busy = a.id; this.error = '';
      try { const t = await api().createToken(a.id); this.reveal = { agent: a.name, instructions: routineInstructions(a.name), ...t }; await this.load(); }
      catch (e) { this.error = this.msg(e); }
      this.busy = '';
    },
    async revoke(a) { await this.run(a, () => api().revokeTokens(a.id), 'Tokens revocados'); },
    async copy(text) { try { await navigator.clipboard.writeText(text); app().toast('success', 'Copiado'); } catch (_) { app().toast('error', 'No se pudo copiar', 'Seleccionalo y copialo a mano.'); } },
    editHook(a) { this.hook = { id: a.id, url: '', auth: '', error: '' }; },
    async saveHook() {
      const a = this.agents.find(x => x.id === this.hook.id); if (!a) return;
      this.hook.error = endpointProblem(this.hook); if (this.hook.error) return;
      this.busy = a.id;
      try { await api().endpoint(a.id, { url: this.hook.url.trim(), auth: this.hook.auth.trim() }); this.hook = { id: null, url: '', auth: '', error: '' }; app().toast('success', 'Rutina guardada', 'Los pedidos a ' + a.name + ' van a llegar a esa rutina.'); await this.load(); }
      catch (e) { this.hook.error = this.msg(e); }
      this.busy = '';
    },
    async clearHook(a) { await this.run(a, () => api().endpoint(a.id, { clear: true }), 'Rutina quitada: sus pedidos van a Growthfy Watch'); },
    async run(a, fn, ok) {
      this.busy = a.id; this.error = '';
      try { await fn(); app().toast('success', ok, a.name); emitChange('member', 'agents'); await this.load(); } catch (e) { this.error = this.msg(e); }
      this.busy = '';
    },

    instructions(a) { return routineInstructions(a.name); },

    commands() { return [{ label: 'Agentes de IA', icon: 'sparkles', run: () => this.openAgents() }]; },
  };
}

register({
  id: 'agents', label: 'Agentes de IA', icon: 'sparkles', group: 'Agencia', order: 97, hidden: true,
  template: '/views/agents.html', component: aiAgents, dataName: 'aiAgents',
  commands: () => instanceOf('agents')?.commands() || [],
});
