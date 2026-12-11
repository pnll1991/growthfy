// Módulo Equipo: personas de la agencia (rol, puesto, capacidad, costo y tarifa por hora, excepciones de permisos), invitaciones
// y roles con su matriz de permisos. La base protege lo importante (RLS + triggers): solo equipo:manage cambia personas y roles,
// quien creó la agencia no se desactiva ni pierde el rol con «*», nadie se quita a sí mismo equipo:manage y siempre queda
// alguien activo que administre el equipo. Acá se aplican las mismas reglas (teamProblem) para avisar antes de guardar.
import { app, cfg, emitChange, demo, db, check, helpers, register, instanceOf, CURRENCIES, guardDialog, closeGuarded, focusFirstError, shortcutBlocked, functionError, isDenied } from '../core.js';
import { demoDb, table, requirePerm, demoHas, demoMeId, delay, clone, fail } from '../demo/db.js';
import { CATALOG, GROUPS, PRESETS, CODES, IMPLIED, AI_ADMIN_PERMS, effective, matches, validPattern, sortPerms } from '../rbac.js';
import * as A from '../data/agency.js';
import { agentsApi } from './agents.js';
import { agentProblem, endpointProblem, routineInstructions, authValue } from '../data/agents.js';
import { mcpUrl, grokBotPrompt } from '../data/assistant.js';

const MANAGE = 'equipo:manage';
const LABEL = Object.fromEntries(CATALOG.map(c => [c.code, c.label]));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAYS = 30;   // utilización: últimos 30 días hasta hoy
const canSeeCosts = () => app().canSeeRates;

// ---------------------------------------------------------------- reglas (funciones puras: las usa la demo, la vista y tests/team.test.mjs)
const permsOf = (m, roles) => effective({ role: roles.find(r => r.id === m.role_id)?.perms || [], grants: m.grants || [], denies: m.denies || [] });
/**
 * ¿Qué regla rompe pasar de `before` a `after`? ({ members, roles }). Devuelve el mensaje (el mismo que la base) o ''.
 *  · quien creó la agencia (is_owner) sigue activo y con un rol que tiene «*»;
 *  · si quien hace el cambio administraba el equipo, lo sigue haciendo;
 *  · queda al menos una persona activa con equipo:manage.
 */
export function teamProblem(before, after, meId) {
  for (const m of after.members.filter(x => x.is_owner)) {
    if (m.active === false) return 'No se puede desactivar a quien creó la agencia.';
    if (!(after.roles.find(r => r.id === m.role_id)?.perms || []).includes('*')) return 'Quien creó la agencia tiene que conservar un rol con todos los permisos («*»).';
  }
  const meBefore = before.members.find(x => x.id === meId), meAfter = after.members.find(x => x.id === meId);
  if (meBefore && meAfter && permsOf(meBefore, before.roles).includes(MANAGE) && !(meAfter.active !== false && permsOf(meAfter, after.roles).includes(MANAGE)))
    return 'No podés quitarte a vos mismo el permiso de administrar el equipo.';
  if (!after.members.some(m => m.active !== false && permsOf(m, after.roles).includes(MANAGE))) return 'Tiene que quedar al menos una persona activa que administre el equipo.';
  return '';
}
/** Estado después de cambiar una persona o un rol. */
export const withMember = (s, id, patch) => ({ roles: s.roles, members: s.members.map(m => m.id === id ? { ...m, ...patch } : m) });
export const withRole = (s, id, patch) => ({ members: s.members, roles: s.roles.map(r => r.id === id ? { ...r, ...patch } : r) });
/** Valida una lista de patrones de permisos (rol o excepción). */
export function permsProblem(list) {
  const bad = (list || []).find(p => !validPattern(p));
  return bad ? 'Permiso desconocido: ' + bad : '';
}
/** Valida los datos de una persona que se guardan. */
export function memberFieldsProblem(p) {
  if ('name' in p && String(p.name || '').trim().length < 2) return 'El nombre necesita al menos 2 caracteres.';
  if ('weekly_capacity_minutes' in p && !(Number.isInteger(p.weekly_capacity_minutes) && p.weekly_capacity_minutes >= 0 && p.weekly_capacity_minutes <= 80 * 60))
    return 'La capacidad semanal va de 0 a 80 horas.';
  for (const k of ['cost_rate_cents', 'bill_rate_cents']) if (k in p && !(Number.isInteger(p[k]) && p[k] >= 0)) return 'Las tarifas son importes de 0 o más.';
  if ('rate_currency' in p && !/^[A-Z]{3}$/.test(p.rate_currency || '')) return 'Elegí la moneda de las tarifas.';
  const both = (p.grants || []).find(x => (p.denies || []).includes(x));
  if (both) return `El permiso ${both} no puede estar agregado y quitado a la vez.`;
  return permsProblem([...(p.grants || []), ...(p.denies || [])]);
}

/**
 * Grupos de permisos que se ofrecen en roles, matriz y excepciones. Con el módulo Horas apagado el grupo `horas` no se muestra
 * (lo guardado en cada rol no se toca: solo se oculta).
 */
export function permGroups(groups, { hours = true } = {}) { return hours ? groups : groups.filter(g => g.module !== 'horas'); }
/** Cuántos permisos de `codes` están entre los grupos que se muestran (para «12 de 20 permisos» sin contar los ocultos). */
export function countShown(codes, groups) { const shown = new Set(groups.flatMap(g => g.items.map(i => i.code))); return (codes || []).filter(c => shown.has(c)).length; }

// ---------------------------------------------------------------- datos
const realApi = {
  async members(tid) { return check(await db.from(app().memberTable).select('*').eq('tenant_id', tid).order('name')); },
  async roles(tid) { return check(await db.from('role').select('*').eq('tenant_id', tid).order('name')); },
  async entries(tid, from, to) {
    return check(await db.from('time_entry').select('member_id, date, minutes, billable').eq('tenant_id', tid).gte('date', from).lte('date', to));
  },
  /** Invitación por email (Edge Function invite-member): crea la cuenta de auth y el member juntos, o nada. */
  async invite(a) {
    const { data, error } = await db.functions.invoke('invite-member', { body: { email: a.email, name: a.name, role_id: a.role_id, title: a.title || null, redirect_to: location.origin + '/' } });
    if (error) {
      let m = (await functionError(error, 'invite-member')).message || error.message;
      if (/duplicate|already|ya (existe|hay|está)/i.test(m || '')) m = 'Ya hay una persona con ese email.';
      throw new Error(m);
    }
    return data?.member || data;
  },
  /** Reenvía la invitación (link nuevo; el anterior deja de servir) a alguien que todavía no entró. */
  async resendInvite(memberId) {
    const { error } = await db.functions.invoke('invite-member', { body: { resend_member_id: memberId, redirect_to: location.origin + '/' } });
    if (error) {
      throw new Error((await functionError(error, 'invite-member')).message || error.message);
    }
  },
  /** Ids de quienes todavía no aceptaron la invitación (lo sabe auth.users, que solo lee la base). Sin la migración: nadie pendiente. */
  async pendingInvites() {
    const { data, error } = await db.rpc('team_pending_invites');
    if (error) return [];
    return (data || []).map(r => (typeof r === 'string' ? r : Object.values(r)[0]));
  },
  async updateMember(tid, id, patch) { return check(await db.from('member').update(patch).eq('tenant_id', tid).eq('id', id).select().single()); },
  async createRole(tid, r) { return check(await db.from('role').insert({ tenant_id: tid, name: r.name, perms: r.perms, preset: null }).select().single()); },
  async updateRole(tid, id, r) { return check(await db.from('role').update(r).eq('tenant_id', tid).eq('id', id).select().single()); },
  async deleteRole(tid, id) { check(await db.from('role').delete().eq('tenant_id', tid).eq('id', id).select('id').single()); },
};

const demoState = () => ({ members: demoDb.members, roles: demoDb.roles });
const demoGuard = after => { const p = teamProblem(demoState(), after, demoMeId()); if (p) fail(p); };
const publicRow = m => { const { cost_rate_cents, ...rest } = m; return rest; };   // como la vista member_public
const demoApi = {
  async members() { await delay(); const rows = table('member').list(); return demoHas('finanzas:view') || demoHas(MANAGE) ? rows : rows.map(publicRow); },
  async roles() { await delay(120); return table('role').list(); },
  async entries(_, from, to) {
    await delay(120); const me = demoMeId(), all = demoHas('horas:view_all');
    return table('time_entry').list(e => e.date >= from && e.date <= to && (all || e.member_id === me)).map(({ member_id, date, minutes, billable }) => ({ member_id, date, minutes, billable }));
  },
  async invite(a) {
    await delay(450); requirePerm(MANAGE, 'No tenés permiso para invitar personas.');
    if (String(a.name || '').trim().length < 2) fail('El nombre necesita al menos 2 caracteres.');
    if (!EMAIL.test(a.email || '')) fail('El email no es válido.');
    if (demoDb.members.some(m => m.email.toLowerCase() === a.email.toLowerCase())) fail('Ya hay una persona con ese email.', '23505');
    if (!demoDb.roles.some(r => r.id === a.role_id)) fail('El rol no existe.', 'P0002');
    const s = demoDb.settings;
    return table('member').insert({ auth_user_id: null, name: a.name.trim(), email: a.email.toLowerCase(), role_id: a.role_id, grants: [], denies: [], title: a.title || null,
      cost_rate_cents: 0, bill_rate_cents: 0, rate_currency: s.currency || 'ARS', weekly_capacity_minutes: (Number(s.weekly_hours_default) || 40) * 60, active: true, is_owner: false });
  },
  async resendInvite(memberId) {
    await delay(450); requirePerm(MANAGE, 'No tenés permiso para invitar personas.');
    const m = table('member').list(x => x.id === memberId)[0];
    if (!m) fail('No se encontró a esa persona.', 'P0002');
    if (m.auth_user_id) fail('Esa persona ya aceptó la invitación: si no puede entrar, que use «¿Olvidaste tu contraseña?».');
  },
  async pendingInvites() { return table('member').list(m => !m.auth_user_id && m.kind !== 'ai').map(m => m.id); },
  async updateMember(_, id, patch) {
    await delay(); requirePerm(MANAGE, 'No tenés permiso para cambiar los datos del equipo.');
    const cur = demoDb.members.find(m => m.id === id); if (!cur) fail('No existe o no tenés acceso.', 'P0002');
    const p = memberFieldsProblem(patch); if (p) fail(p, '22023');
    if (patch.role_id && !demoDb.roles.some(r => r.id === patch.role_id)) fail('El rol no existe.', 'P0002');
    demoGuard(withMember(demoState(), id, patch));
    return table('member').update(id, clone(patch));
  },
  async createRole(_, r) {
    await delay(); requirePerm(MANAGE, 'No tenés permiso para crear roles.');
    const p = permsProblem(r.perms); if (p) fail(p, '22023');
    if (demoDb.roles.some(x => x.name.toLowerCase() === r.name.toLowerCase())) fail('Ya hay un rol con ese nombre.', '23505');
    return table('role').insert({ name: r.name, perms: sortPerms(r.perms), preset: null });
  },
  async updateRole(_, id, r) {
    await delay(); requirePerm(MANAGE, 'No tenés permiso para cambiar roles.');
    const p = permsProblem(r.perms); if (p) fail(p, '22023');
    if (r.name && demoDb.roles.some(x => x.id !== id && x.name.toLowerCase() === r.name.toLowerCase())) fail('Ya hay un rol con ese nombre.', '23505');
    demoGuard(withRole(demoState(), id, r));
    return table('role').update(id, { ...r, ...(r.perms ? { perms: sortPerms(r.perms) } : {}) });
  },
  async deleteRole(_, id) {
    await delay(); requirePerm(MANAGE, 'No tenés permiso para eliminar roles.');
    if (demoDb.members.some(m => m.role_id === id)) fail('No se puede eliminar un rol que tiene personas asignadas: reasignalas antes.', '23503');
    table('role').remove(id);
  },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
/** «Hay 2 cosas para revisar». */
const plural1 = n => (n === 1 ? 'Hay 1 cosa para revisar' : `Hay ${n} cosas para revisar`);
const hoursInput = min => String(Math.round(((Number(min) || 0) / 60) * 100) / 100).replace('.', ',');

function teamPage() {
  return {
    ...helpers, focusFirstError, LABEL, CURRENCIES, PRESETS,
    loaded: false, loading: false, loadError: '', busy: false, gen: 0,
    tab: 'people', members: [], agents: [], agentCount: 0, roles: [],
    // integrantes de IA: su panel (ag), el token recién creado (agReveal) y la rutina opcional (agHook)
    ag: null, agBusy: false, agError: '', agReveal: null, agHook: { open: false, url: '', auth: '', error: '' }, agTest: { busy: false, text: '', tone: '' }, pendingIds: [], resending: false, util: {}, utilTotal: null, q: '', show: 'active',
    inv: {}, invError: '', invDone: null, invTried: false, invOrig: '',
    ed: null, edOrig: '', edError: '', edTried: false, calc: { salary: '', charges: '30' },
    rl: null, rlError: '', rlOrig: '', rlTried: false, delRole: null,
    mx: {}, mxError: '', mxScroll: { left: false, right: false },

    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'team' && !this.loaded && this.canView) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => { this.loaded = false; this.members = []; this.agents = []; this.ag = null; this.agReveal = null; this.gen++; this.roles = []; this.util = {}; this.mx = {}; this.closeAll(); maybeLoad(); });
      window.addEventListener('gf:data-changed', e => { const tb = e.detail?.table; if (this.loaded && (tb === 'tenant_settings' || (tb === 'time_entry' && this.hoursOn))) this.reload(); });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'team' && this.loaded) this.reload(); });   // refresco automático del shell
      maybeLoad();
    },
    get canView() { return app().hasAny('equipo:view', MANAGE); },
    get canManage() { return app().has(MANAGE); },
    /** Suma y configura IA (equipo:manage, o ia:manage: solo IA de un rol con sus mismos permisos o menos; la base lo vuelve a validar). */
    get canManageAI() { return !demo && app().hasAny(...AI_ADMIN_PERMS); },
    /** ¿Puede editar nombre, rol, dueño y activar/desactivar esta IA? */
    get canEditAgent() { return this.canManage || (this.canManageAI && !!this.ag?.can_admin); },
    /** Módulo Horas encendido. Apagado: no hay utilización, costo ni tarifa por hora, y el grupo de permisos de horas no se ofrece. */
    get hoursOn() { void app().settings; return app().hoursOn; },   // lee settings para que la vista se entere cuando se prende o apaga el módulo
    /** La capacidad semanal sirve a Horas (utilización) y a Capacidad (planificación): se muestra si alguno de los dos está encendido. */
    get showCapacity() { return this.hoursOn || app().isEnabled('capacity'); },
    get canSeeCosts() { return this.hoursOn && canSeeCosts(); },
    get canSeeUtil() { return this.hoursOn && app().has('horas:view_all'); },
    get GROUPS() { return permGroups(GROUPS, { hours: this.hoursOn }); },
    get TOTAL() { return this.GROUPS.reduce((n, g) => n + g.items.length, 0); },
    /** Cuántos permisos de una lista se muestran (sin los del grupo oculto). */
    shown(codes) { return countShown(codes, this.GROUPS); },
    get kpiCount() { return 2 + (this.showCapacity ? 1 : 0) + (this.canSeeUtil ? 1 : 0); },
    get meId() { return app().me?.id; },
    get tid() { return app().tenant?.id; },
    closeAll() { for (const r of ['invite', 'member', 'role', 'confirm', 'agent']) this.$refs[r]?.open && this.$refs[r].close(); },
    onKey(e) {
      if (app().page !== 'team' || shortcutBlocked(e)) return;
      if (e.key === '/') { e.preventDefault(); this.tab = 'people'; this.$nextTick(() => this.$refs.search?.focus()); }
      else if (e.key === 'c' && this.canManage) { e.preventDefault(); this.tab === 'people' ? this.openInvite() : this.openRole(); }
    },

    async load() {
      this.loaded = true; this.loading = true; this.loadError = '';
      try { this.pendingLoad = this.reload(true); await this.pendingLoad; } catch (e) { this.loadError = 'No se pudo cargar el equipo: ' + this.explain(e); }
      this.loading = false;
    },
    async reload(strict = false) {
      const gen = ++this.gen, to = app().today, from = A.addDays(to, -(DAYS - 1));
      try {
        const [members, roles, entries, pendingIds] = await Promise.all([api().members(this.tid), api().roles(this.tid), this.hoursOn ? api().entries(this.tid, from, to) : [], api().pendingInvites(this.tid)]);
        if (gen !== this.gen) return;
        // los agentes de IA no son personas del equipo: se administran en «Agentes de IA» (js/modules/agents.js)
        const people = members.filter(m => m.kind !== 'ai');
        this.members = people; this.roles = roles; this.pendingIds = pendingIds; this.agentCount = members.filter(m => m.kind === 'ai' && m.active).length;
        await this.loadAgents();
        if (gen !== this.gen) return;
        const u = A.utilization(people, entries, from, to);
        this.util = Object.fromEntries(u.rows.map(r => [r.member_id, r])); this.utilTotal = u.total;
        this.resetMatrix();
      } catch (e) { if (strict) throw e; app().toast('error', 'No se pudo actualizar el equipo', this.explain(e)); }
    },
    explain(e) {
      if (e?.code === '23503') return 'El rol tiene personas asignadas: reasignalas antes de eliminarlo.';
      if (e?.code === '23505') return /role/i.test(e?.message || '') ? 'Ya hay un rol con ese nombre.' : (e?.message?.startsWith('Ya hay') ? e.message : 'Ya hay una persona con ese email.');
      if (isDenied(e)) return e?.message && !/row-level|permission denied/i.test(e.message) ? e.message : 'No tenés permiso para hacer este cambio.';
      return this.missingFeature(e, 'equipo') || this.msg(e);
    },
    refreshMe() { window.dispatchEvent(new CustomEvent('gf:context-refresh')); },
    get state() { return { members: this.members, roles: this.roles }; },
    // ---- integrantes de IA: entran por el MCP (su token) en vez de por email
    async loadAgents() {
      if (demo) return;
      const gen = this.gen;
      try {
        const agents = await agentsApi().list(this.tid);
        if (gen === this.gen) this.agents = agents || [];
      } catch (e) {
        if (gen === this.gen) { this.agents = []; this.loadError = 'No se pudieron leer los agentes. ' + this.explain(e); }
      }
    },
    get filteredAgents() {
      const q = this.q.trim().toLowerCase();
      return this.agents.filter(a => (this.show === 'all' || (this.show === 'active') === (a.active !== false))
        && (!q || `${a.name} ${a.owner?.name || ''} ${a.role?.name || ''} ia`.toLowerCase().includes(q)));
    },
    /** Roles que se le pueden dar a una IA: nunca el de dueño; con ia:manage (sin equipo:manage), solo los que no ven más que uno. */
    get aiRoles() {
      const mine = app().me?.permissions || [];
      return this.roles.filter(r => !(r.perms || []).includes('*') && (this.canManage || effective({ role: r.perms || [] }).every(c => mine.includes(c))));
    },
    get humanOwners() { return this.members.filter(m => m.active !== false); },
    instructions(name) { return routineInstructions(name); },
    /** La dirección del servidor MCP de Growthfy (la que se le da a Grok Bot) y lo que se le pide para que lo agregue. */
    get mcpUrl() { return mcpUrl(cfg.SUPABASE_URL); },
    get mcpPrompt() { return grokBotPrompt(this.mcpUrl); },
    async copyText(text, what = 'Copiado') { try { await navigator.clipboard.writeText(text); app().toast('success', what); } catch (_) { app().toast('error', 'No se pudo copiar', 'Seleccionalo y copialo a mano.'); } },
    openAgent(a) {
      this.ag = { ...a, edName: a.name, edRole: a.role?.id || '', edOwner: a.owner?.id || '' };
      this.agError = ''; this.agReveal = null; this.agHook = { open: false, url: '', auth: '', error: '' }; this.agTest = { busy: false, text: '', tone: '' };
      if (!this.$refs.agent.open) this.$refs.agent.showModal();
    },
    get agDirty() { const a = this.ag; return !!a && (a.edName.trim() !== a.name || a.edRole !== (a.role?.id || '') || a.edOwner !== (a.owner?.id || '')); },
    async agRun(fn, ok) {
      if (this.agBusy || !this.ag) return;
      this.agBusy = true; this.agError = '';
      try {
        const out = await fn();
        if (ok) app().toast('success', ok, this.ag.name);
        emitChange('member', 'team'); await this.loadAgents();
        const fresh = this.agents.find(x => x.id === this.ag.id); if (fresh) this.ag = { ...fresh, edName: fresh.name, edRole: fresh.role?.id || '', edOwner: fresh.owner?.id || '' };
        return out;
      } catch (e) { this.agError = this.explain(e); }
      finally { this.agBusy = false; }
    },
    saveAgent() { const a = this.ag; return this.agRun(() => agentsApi().update(a.id, { name: a.edName.trim() !== a.name ? a.edName.trim() : null, role: a.edRole !== a.role?.id ? a.edRole : null, owner: a.edOwner !== a.owner?.id ? a.edOwner : null }), 'Cambios guardados'); },
    toggleAgent() { const a = this.ag; return this.agRun(() => agentsApi().update(a.id, { active: !a.active }), a.active ? 'Desactivada: su token dejó de servir' : 'Activada: generale un token nuevo'); },
    async newAgentToken() {
      const t = await this.agRun(() => agentsApi().createToken(this.ag.id));
      if (t?.token) this.agReveal = { token: t.token, instructions: routineInstructions(this.ag.name) };
    },
    revokeAgentTokens() { return this.agRun(() => agentsApi().revokeTokens(this.ag.id), 'Acceso revocado: su token ya no sirve'); },
    async saveAgentHook() {
      this.agHook.error = endpointProblem(this.agHook); if (this.agHook.error) return;
      await this.agRun(() => agentsApi().endpoint(this.ag.id, { url: this.agHook.url.trim(), auth: authValue(this.agHook.auth) }), 'Avisos configurados');
      if (!this.agError) this.agHook = { open: false, url: '', auth: '', error: '' };
    },
    clearAgentHook() { return this.agRun(() => agentsApi().endpoint(this.ag.id, { clear: true }), 'Avisos por Growthfy Watch'); },
    /** «Probar avisos»: manda un aviso de prueba a su rutina y espera (hasta ~2 min, el envío sale cada minuto) a ver si llegó. */
    async testAgent() {
      if (!this.ag || this.agTest.busy) return;
      const id = this.ag.id;
      this.agTest = { busy: true, text: 'Enviando un aviso de prueba…', tone: '' };
      try {
        const t = await agentsApi().test(id);
        this.agTest.text = 'Esperando respuesta de ' + t.destination + ' (sale en menos de un minuto)…';
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, i ? 5000 : 1500));
          if (this.ag?.id !== id) return;
          const st = await agentsApi().testStatus(t.event_id);
          if (st.status === 'ok') { this.agTest = { busy: false, text: 'Llegó: ' + t.destination + ' recibió el aviso de prueba.', tone: 'ok' }; return; }
          if (st.status === 'failed') { this.agTest = { busy: false, text: 'No llegó: ' + (st.error || 'sin respuesta') + '. Revisá la Webhook URL y el Authorization header de su rutina.', tone: 'bad' }; return; }
        }
        this.agTest = { busy: false, text: 'Todavía no hubo respuesta: probá de nuevo en un rato.', tone: 'bad' };
      } catch (e) { this.agTest = { busy: false, text: this.explain(e), tone: 'bad' }; }
    },
    /** Para las alertas (entity_type member): abre la ficha de esa persona o de esa IA. */
    async openPerson(id) {
      if (demo && String(id || '').startsWith('bot-')) {
        if (await app().go('bots')) instanceOf('bots')?.openBot(id);
        return;
      }
      if (app().page !== 'team' && !(await app().go('team'))) return;
      if (!this.loaded) await this.load();
      else if (this.loading) await this.pendingLoad;
      this.tab = 'people';
      const a = this.agents.find(x => x.id === id);
      return a ? this.openAgent(a) : this.openMember(id);
    },

    // ---- derivados
    role(id) { return this.roles.find(r => r.id === id); },
    roleName(id) { return this.role(id)?.name || 'Sin rol'; },
    membersOf(roleId) { return this.members.filter(m => m.role_id === roleId); },
    peek(roleId) {
      const ms = this.membersOf(roleId), short = m => { const [f, ...rest] = (m.name || '').trim().split(/\s+/); return rest.length ? f + ' ' + rest[rest.length - 1][0] + '.' : f; };
      return ms.slice(0, 3).map(short).join(', ') + (ms.length > 3 ? ' +' + (ms.length - 3) : '');
    },
    effectiveOf(m) { return permsOf(m, this.roles); },
    roleEffective(r) { return effective({ role: r?.perms || [] }); },
    ovText(m) {
      const g = (m.grants || []).length, d = (m.denies || []).length;
      if (!g && !d) return '';
      return [g ? '+' + g : '', d ? '−' + d : ''].filter(Boolean).join(' ') + (g + d === 1 ? ' permiso' : ' permisos');
    },
    /** Tarifa por hora: sin «,00» cuando es un monto entero; con centavos solo si los tiene. */
    rateText(cents, currency) { return cents != null && Number(cents) % 100 === 0 ? this.fmtCentsShort(cents, currency) : this.fmtCents(cents, currency); },
    pending(m) { return !!m && this.pendingIds.includes(m.id); },
    utilOf(m) { return this.util[m.id] || null; },
    utilVisible(m) { return this.hoursOn && m.active !== false && (this.canSeeUtil || m.id === this.meId) && !!this.utilOf(m); },
    paceOf(pct) { return this.utilPace(pct); },
    get filtered() {
      const q = this.q.trim().toLowerCase();
      return this.members.filter(m => (this.show === 'all' || (this.show === 'active') === (m.active !== false))
        && (!q || `${m.name} ${m.email} ${m.title || ''} ${this.roleName(m.role_id)}`.toLowerCase().includes(q)))
        .sort((a, b) => (b.id === this.meId) - (a.id === this.meId) || a.name.localeCompare(b.name));
    },
    get kpis() {
      const act = this.members.filter(m => m.active !== false);
      return { active: act.length, inactive: this.members.length - act.length, capacity: A.sum(A.capacityMembers(this.members), m => m.weekly_capacity_minutes),
        pending: act.filter(m => this.pending(m)).length, util: this.utilTotal };
    },
    permLabel(code) { return code === '*' ? 'Todos los permisos' : code.endsWith(':*') ? 'Todo ' + (GROUPS.find(g => g.module === code.slice(0, -2))?.label || code) : LABEL[code] || code; },

    // ---- invitar
    openInvite() {
      if (!this.canManage) { if (this.canManageAI) this.openAddAI(); return; }
      this.invError = ''; this.invDone = null; this.invTried = false;
      this.inv = { kind: 'human', name: '', email: '', title: '', owner: this.meId || '', role_id: this.roles.find(r => r.preset === 'SPECIALIST')?.id || this.roles.find(r => !r.perms.includes('*'))?.id || this.roles[0]?.id || '' };
      this.invOrig = JSON.stringify(this.inv);
      const d = this.$refs.invite; guardDialog(d, () => !this.invDone && JSON.stringify(this.inv) !== this.invOrig);
      if (!d.open) d.showModal();
      this.$nextTick(() => this.$refs.invName?.focus());
    },
    /** Sin equipo:manage pero con ia:manage: el mismo diálogo, solo para sumar una IA (no invita personas). */
    openAddAI() {
      if (!this.canManageAI) return;
      this.invError = ''; this.invDone = null; this.invTried = false;
      this.inv = { kind: 'human', name: '', email: '', title: '', owner: this.meId || '', role_id: '' };
      this.setInvKind('ai');
      this.invOrig = JSON.stringify(this.inv);
      const d = this.$refs.invite; guardDialog(d, () => !this.invDone && JSON.stringify(this.inv) !== this.invOrig);
      if (!d.open) d.showModal();
      this.$nextTick(() => this.$refs.invName?.focus());
    },
    /** Una IA entra por el MCP: sugiere el nombre («Grok de Ana») y un rol que gestione tareas. */
    setInvKind(kind) {
      if (kind === 'ai' && !this.canManageAI) return;
      this.inv.kind = kind;
      if (kind === 'ai') {
        const o = this.members.find(m => m.id === this.inv.owner);
        if (!this.inv.name.trim() && o) this.inv.name = 'Grok de ' + o.name.split(' ')[0];
        if (this.roles.find(r => r.id === this.inv.role_id)?.perms?.includes('*') || !this.aiRoles.some(r => r.id === this.inv.role_id))
          this.inv.role_id = this.aiRoles.find(r => r.preset === 'ACCOUNT')?.id || this.aiRoles[0]?.id || '';
      }
    },
    /** Errores por campo de la invitación: { name, email, role_id } (persona) o { name, owner, role_id } (IA). */
    get invErrors() {
      const v = this.inv || {}, e = {}, email = (v.email || '').trim().toLowerCase();
      if (v.kind === 'ai') {
        const p = agentProblem({ name: v.name, owner: v.owner, role: v.role_id }, { roles: this.roles, members: [...this.members, ...this.agents] });
        if (/nombre/i.test(p)) e.name = p; else if (/de quién/i.test(p)) e.owner = p; else if (p) e.role_id = p;
        return e;
      }
      if ((v.name || '').trim().length < 2) e.name = 'Escribí el nombre (al menos 2 letras).';
      if (!email) e.email = 'Escribí el email de la persona.';
      else if (!EMAIL.test(email)) e.email = 'Revisá el email: tiene que ser como nombre@dominio.com.';
      else if (this.members.some(m => (m.email || '').toLowerCase() === email)) e.email = 'Ya hay una persona con ese email.';
      if (!v.role_id) e.role_id = 'Elegí un rol.';
      return e;
    },
    get invHint() { const n = Object.keys(this.invErrors).length; return !n ? '' : this.invTried ? plural1(n) : Object.values(this.invErrors)[0]; },
    closeInvite() { return closeGuarded(this.$refs.invite); },
    async saveInvite() {
      const v = this.inv, name = v.name.trim(), email = v.email.trim().toLowerCase();
      if (Object.keys(this.invErrors).length) { this.invTried = true; this.$nextTick(() => focusFirstError(this.$refs.invite)); return; }
      this.busy = true; this.invError = '';
      if (v.kind === 'ai') {
        // una IA: se crea el integrante y su acceso por MCP (token) en el mismo paso
        try {
          const a = await agentsApi().create({ name, owner: v.owner, role: v.role_id });
          const t = await agentsApi().createToken(a.id);
          this.invDone = { kind: 'ai', name, token: t.token, instructions: routineInstructions(name) };
          emitChange('member', 'team'); await this.reload();
        } catch (e) { this.invError = this.explain(e); app().toast('error', 'No se pudo sumar la IA', this.invError); }
        this.busy = false;
        return;
      }
      try {
        await api().invite({ name, email, role_id: v.role_id, title: v.title.trim() || null });
        this.invDone = { kind: 'human', name, email }; emitChange('member', 'team'); await this.reload();
      } catch (e) { this.invError = this.explain(e); app().toast('error', 'No se pudo enviar la invitación', this.invError); }
      this.busy = false;
    },

    async resendInvite(m) {
      if (!this.canManage || !m || this.resending) return;
      this.resending = true;
      try { await api().resendInvite(m.id); app().toast('success', 'Invitación reenviada', `Le mandamos un link nuevo a ${m.email}. El anterior ya no sirve.`); }
      catch (e) { app().toast('error', 'No se pudo reenviar la invitación', this.explain(e)); }
      this.resending = false;
    },

    // ---- persona
    async openMember(id) {
      if (!this.loaded) await this.load();
      if (this.loading) await new Promise(r => { const t = setInterval(() => { if (!this.loading) { clearInterval(t); r(); } }, 50); });
      const m = this.members.find(x => x.id === id);
      if (!m) return app().toast('error', 'No se encontró a esa persona', 'Puede que se haya dado de baja o que no tengas acceso.');
      const state = {};
      for (const c of CATALOG) state[c.code] = (m.denies || []).includes(c.code) ? 'deny' : (m.grants || []).includes(c.code) ? 'grant' : '';
      const extra = [...(m.grants || []).filter(p => !(p in LABEL)).map(p => ({ p, effect: 'grant' })), ...(m.denies || []).filter(p => !(p in LABEL)).map(p => ({ p, effect: 'deny' }))];
      this.ed = { id: m.id, name: m.name, email: m.email, title: m.title || '', role_id: m.role_id, hours: hoursInput(m.weekly_capacity_minutes), active: m.active !== false,
        cost: A.centsToInput(m.cost_rate_cents), bill: A.centsToInput(m.bill_rate_cents), cur: m.rate_currency || app().cfg.CURRENCY || 'ARS', state, extra, showPerms: !!(extra.length || (m.grants || []).length || (m.denies || []).length) };
      this.edOrig = this.edKey(); this.edError = ''; this.edTried = false; this.calc = { salary: '', charges: '30' };
      guardDialog(this.$refs.member, () => this.canManage && this.edDirty);
      this.$refs.member.showModal();
    },
    get edMember() { return this.ed && this.members.find(m => m.id === this.ed.id); },
    edKey() { const { showPerms, ...rest } = this.ed || {}; return JSON.stringify(rest); },
    get edDirty() { return !!this.ed && this.edKey() !== this.edOrig; },
    get edDraft() {
      const s = this.ed.state, ex = this.ed.extra || [];
      return { grants: [...Object.keys(s).filter(k => s[k] === 'grant'), ...ex.filter(x => x.effect === 'grant').map(x => x.p)],
               denies: [...Object.keys(s).filter(k => s[k] === 'deny'), ...ex.filter(x => x.effect === 'deny').map(x => x.p)] };
    },
    get edRolePerms() { return this.ed ? this.roleEffective(this.role(this.ed.role_id)) : []; },
    get edEffective() { if (!this.ed) return []; const d = this.edDraft; return effective({ role: this.role(this.ed.role_id)?.perms || [], grants: d.grants, denies: d.denies }); },
    edGroupCount(g) { return g.items.filter(i => this.edEffective.includes(i.code)).length; },
    get edOvCount() { const d = this.edDraft; return d.grants.length + d.denies.length; },
    /** Lo que se guardaría: solo los campos que cambiaron. */
    edPatch() {
      const m = this.edMember, e = this.ed, d = this.edDraft, p = {};
      const set = (k, v) => { if (JSON.stringify(v) !== JSON.stringify(m[k] ?? null)) p[k] = v; };
      set('name', e.name.trim()); set('title', e.title.trim() || null); set('role_id', e.role_id); set('active', !!e.active);
      if (this.showCapacity) { const h = A.parseDuration(e.hours); set('weekly_capacity_minutes', h == null ? NaN : h); }
      const g = sortPerms(d.grants), dn = sortPerms(d.denies), same = (a, b) => JSON.stringify(sortPerms(a || [])) === JSON.stringify(b);
      if (!same(m.grants, g) || !same(m.denies, dn)) Object.assign(p, { grants: g, denies: dn });   // las excepciones van siempre juntas
      if (this.canSeeCosts) {
        const c = e.cost.trim() === '' ? 0 : A.toCents(e.cost), b = e.bill.trim() === '' ? 0 : A.toCents(e.bill);
        set('cost_rate_cents', c == null ? NaN : c); set('bill_rate_cents', b == null ? NaN : b); set('rate_currency', e.cur);
      }
      return p;
    },
    /** Errores por campo de la ficha: { name, hours, cost, bill, general }. `general` = reglas del equipo (no son de un campo). */
    get edErrors() {
      if (!this.ed || !this.edMember) return {};
      const p = this.edPatch(), e = {};
      if (this.ed.name.trim().length < 2) e.name = 'Escribí el nombre (al menos 2 letras).';
      const h = this.showCapacity ? A.parseDuration(this.ed.hours) : 0;
      if (h == null || !Number.isFinite(h)) e.hours = 'Escribí las horas por semana en números (por ejemplo 40 o 37,5).';
      else if (h < 0 || h > 80 * 60) e.hours = 'La capacidad semanal va de 0 a 80 horas.';
      if (this.canSeeCosts) {
        const bad = v => v.trim() !== '' && !(A.toCents(v) != null && A.toCents(v) >= 0);
        if (bad(this.ed.cost)) e.cost = 'Escribí un importe (por ejemplo 15000 o 15.000,50).';
        if (bad(this.ed.bill)) e.bill = 'Escribí un importe (por ejemplo 15000 o 15.000,50).';
      }
      if (!Object.keys(e).length) { const g = memberFieldsProblem(p) || teamProblem(this.state, withMember(this.state, this.ed.id, p), this.meId); if (g) e.general = g; }
      return e;
    },
    get edProblem() { return Object.values(this.edErrors)[0] || ''; },
    /** Texto del pie junto a «Guardar»: por qué no se puede guardar (o cuántas cosas hay para revisar). */
    get edHint() {
      const e = this.edErrors, n = Object.keys(e).length;
      if (!this.edDirty) return 'Sin cambios';
      if (!n) return 'Hay cambios sin guardar';
      return this.edTried ? plural1(n) : (e.general || Object.values(e)[0]);
    },
    edShow(k) { return this.edTried && !!this.edErrors[k]; },
    focusFirst() { focusFirstError(this.$refs.member); },
    A_parse(h) { return A.parseDuration(h) || 0; },
    closeMember() { return closeGuarded(this.$refs.member); },
    get ownerLock() { return !!this.edMember?.is_owner; },
    /** Roles que se le pueden dar: a quien creó la agencia, solo los que tienen «*». */
    get edRoles() { return this.ownerLock ? this.roles.filter(r => (r.perms || []).includes('*')) : this.roles; },
    get monthlyHours() { const h = A.parseDuration(this.ed?.hours); return h ? Math.round((h / 60) * 52 / 12) : 0; },
    get calcCost() {
      const s = A.toCents(this.calc.salary), pct = Number(String(this.calc.charges).replace(',', '.')) || 0;
      return s && this.monthlyHours ? Math.round((s * (1 + pct / 100)) / this.monthlyHours) : null;
    },
    applyCalc() { if (this.calcCost) this.ed.cost = A.centsToInput(this.calcCost); },
    get edMargin() {
      const c = A.toCents(this.ed?.cost || ''), b = A.toCents(this.ed?.bill || '');
      return c != null && b ? Math.round(((b - c) / b) * 100) : null;
    },
    removeExtra(i) { this.ed.extra.splice(i, 1); },
    async saveMember() {
      if (!this.canManage || !this.edDirty) return;
      if (this.edProblem) { this.edTried = true; this.$nextTick(() => focusFirstError(this.$refs.member)); return; }
      const p = this.edPatch(), id = this.ed.id, name = this.ed.name.trim();
      if (!Object.keys(p).length) return this.$refs.member.close();
      this.busy = true; this.edError = '';
      try {
        await api().updateMember(this.tid, id, p);
        this.$refs.member._gfDirty = null; this.$refs.member.close(); app().toast('success', 'Cambios guardados', name);
        emitChange('member', 'team'); await this.reload();
        if (id === this.meId) this.refreshMe();
      } catch (e) { this.edError = this.explain(e); app().toast('error', 'No se pudo guardar', this.edError); }
      this.busy = false;
    },

    // ---- roles
    openRole(r = null, copy = false) {
      if (!r && !this.canManage) return;
      this.rlError = ''; this.rlTried = false;
      this.rl = r ? { id: copy ? null : r.id, name: copy ? r.name + ' (copia)' : r.name, preset: copy ? null : r.preset, perms: [...(r.perms || [])], from: '' }
        : { id: null, name: '', preset: null, perms: [...PRESETS.SPECIALIST[1]], from: 'SPECIALIST' };
      this.rlOrig = this.rlKey(); guardDialog(this.$refs.role, () => this.canManage && this.rlDirty);
      this.$refs.role.showModal(); if (!r || copy) this.$nextTick(() => { this.$refs.rlName?.focus(); this.$refs.rlName?.select(); });
    },
    rlKey() { return JSON.stringify([this.rl?.name || '', sortPerms([...(this.rl?.perms || [])])]); },
    get rlDirty() { return !!this.rl && this.rlKey() !== this.rlOrig; },
    closeRole() { return closeGuarded(this.$refs.role); },
    get rlReadOnly() { return !this.canManage; },
    /** «Empezar desde»: un rol de fábrica o uno existente. */
    get rlSources() { return [...Object.entries(PRESETS).map(([k, [name]]) => ({ key: k, label: 'De fábrica: ' + name })), ...this.roles.map(r => ({ key: 'role:' + r.id, label: 'Copiar de: ' + r.name }))]; },
    applySource(key) {
      if (!key) return;
      this.rl.perms = key.startsWith('role:') ? [...(this.role(key.slice(5))?.perms || [])] : [...PRESETS[key][1]];
    },
    get rlEffective() { return effective({ role: this.rl?.perms || [] }); },
    groupCount(g, eff = this.rlEffective) { return g.items.filter(i => eff.includes(i.code)).length; },
    /** ¿El permiso está prendido solo porque lo incluye otro (IMPLIED: clientes:portal por clientes:manage, horas:own por horas:view_all, proyectos:edit y proyectos:fees por proyectos:manage)? */
    impliedOn(code, perms = this.rl?.perms || []) { const via = IMPLIED[code]; return !!via && effective({ role: perms }).includes(via) && !perms.some(p => matches(p, code)); },
    impliedShort(code) { return { 'clientes:portal': 'crear y editar clientes', 'horas:own': 'ver las de todos', 'proyectos:edit': 'crear y editar proyectos', 'proyectos:fees': 'crear y editar proyectos' }[code] || LABEL[IMPLIED[code]] || ''; },
    viaWildcard(code, perms = this.rl?.perms || []) { return effective({ role: perms }).includes(code) && !perms.includes(code); },
    get rlWildcards() { return (this.rl?.perms || []).filter(p => !(p in LABEL)); },
    removeWildcard(p) { this.rl.perms = this.rl.perms.filter(x => x !== p); },
    toggleRolePerm(code) { this.rl.perms = togglePerm(this.rl.perms, code); },
    toggleGroup(g) {
      const keys = g.items.map(i => i.code), all = keys.every(k => this.rlEffective.includes(k));
      let perms = this.rl.perms;
      if (all) for (const k of keys) if (effective({ role: perms }).includes(k)) perms = togglePerm(perms, k);
      this.rl.perms = all ? perms : sortPerms([...perms, ...keys]);
    },
    /** Errores por campo del rol: { name, perms, general }. */
    get rlErrors() {
      if (!this.rl) return {};
      const e = {}, name = this.rl.name.trim();
      if (name.length < 2 || name.length > 60) e.name = 'El nombre del rol va de 2 a 60 caracteres.';
      else if (this.roles.some(x => x.id !== this.rl.id && x.name.toLowerCase() === name.toLowerCase())) e.name = 'Ya hay un rol con ese nombre: elegí otro.';
      if (!this.rl.perms.length) e.perms = 'Elegí al menos un permiso.';
      if (!e.perms) { const g = permsProblem(this.rl.perms) || (this.rl.id ? teamProblem(this.state, withRole(this.state, this.rl.id, { perms: this.rl.perms }), this.meId) : ''); if (g) e.general = g; }
      return e;
    },
    get rlProblem() { return Object.values(this.rlErrors)[0] || ''; },
    get rlHint() {
      const e = this.rlErrors, n = Object.keys(e).length;
      if (this.rl?.id && !this.rlDirty) return 'Sin cambios';
      if (!n) return this.rlDirty ? 'Hay cambios sin guardar' : '';
      return this.rlTried ? plural1(n) : (e.general || Object.values(e)[0]);
    },
    rlShow(k) { return this.rlTried && !!this.rlErrors[k]; },
    async saveRole() {
      if (!this.canManage) return this.$refs.role.close();
      if (this.rl.id && !this.rlDirty) return;
      if (this.rlProblem) { this.rlTried = true; this.$nextTick(() => focusFirstError(this.$refs.role)); return; }
      const r = this.rl, v = { name: r.name.trim(), perms: sortPerms(r.perms) };
      const mine = r.id && this.role(r.id) && this.membersOf(r.id).some(m => m.id === this.meId);
      this.busy = true; this.rlError = '';
      try {
        r.id ? await api().updateRole(this.tid, r.id, v) : await api().createRole(this.tid, v);
        this.$refs.role._gfDirty = null; this.$refs.role.close(); app().toast('success', r.id ? 'Rol actualizado' : 'Rol creado', v.name + (r.id ? ' · vale al instante para quienes lo tienen.' : ''));
        emitChange('role', 'team'); await this.reload(); if (mine) this.refreshMe();
      } catch (e) { this.rlError = this.explain(e); app().toast('error', 'No se pudo guardar el rol', this.rlError); }
      this.busy = false;
    },
    askDeleteRole(r) {
      if (this.membersOf(r.id).length) return app().toast('error', 'No se puede eliminar el rol', `Lo tienen ${this.plural(this.membersOf(r.id).length, 'persona', 'personas')}: reasignalas antes.`);
      this.delRole = r; this.$refs.role.open && this.$refs.role.close(); this.$refs.confirm.showModal();
    },
    async confirmDeleteRole() {
      const r = this.delRole; if (!r) return; this.busy = true;
      try { await api().deleteRole(this.tid, r.id); this.$refs.confirm.close(); app().toast('success', 'Rol eliminado', r.name); emitChange('role', 'team'); await this.reload(); }
      catch (e) { this.$refs.confirm.close(); app().toast('error', 'No se pudo eliminar el rol', this.explain(e)); }
      this.busy = false;
    },

    // ---- matriz de permisos (edición directa de todos los roles; se guarda junta)
    resetMatrix() { this.mx = Object.fromEntries(this.roles.map(r => [r.id, [...(r.perms || [])]])); this.mxError = ''; },
    mxHas(r, code) { return effective({ role: this.mx[r.id] || [] }).includes(code); },
    mxVia(r, code) { return this.viaWildcard(code, this.mx[r.id] || []); },
    mxViaText(r, code) {
      const p = this.mx[r.id] || [];
      if (p.includes('*')) return 'Por el comodín «*» (todos los permisos). Tocá para reemplazarlo por la lista y quitar este.';
      if (p.includes(code.split(':')[0] + ':*')) return `Por el comodín «${code.split(':')[0]}:*». Tocá para reemplazarlo por la lista y quitar este.`;
      if (this.impliedOn(code, p)) return 'Incluido en «' + LABEL[IMPLIED[code]] + '».';
      return '';
    },
    mxLocked(r, code) { return this.impliedOn(code, this.mx[r.id] || []); },
    mxToggle(r, code) { if (!this.canManage || this.busy || this.mxLocked(r, code)) return; const next = togglePerm(this.mx[r.id] || [], code), orig = r.perms || [];
      // volver al estado guardado (p. ej. prender de nuevo lo que se apagó de un «*») deja el rol como estaba, con su comodín
      this.mx[r.id] = JSON.stringify(effective({ role: next })) === JSON.stringify(effective({ role: orig })) ? [...orig] : next; this.mxError = ''; },
    get mxChanged() { return this.roles.filter(r => JSON.stringify(sortPerms(r.perms || [])) !== JSON.stringify(sortPerms(this.mx[r.id] || []))); },
    get mxProblem() {
      let after = this.state;
      for (const r of this.mxChanged) { if (!(this.mx[r.id] || []).length) return `El rol «${r.name}» se quedó sin permisos.`; after = withRole(after, r.id, { perms: this.mx[r.id] }); }
      return this.mxChanged.length ? teamProblem(this.state, after, this.meId) : '';
    },
    async saveMatrix() {
      if (!this.canManage || !this.mxChanged.length) return;
      if (this.mxProblem) return (this.mxError = this.mxProblem);
      const list = this.mxChanged, me = this.members.find(m => m.id === this.meId);
      this.busy = true; this.mxError = '';
      try {
        for (const r of list) await api().updateRole(this.tid, r.id, { perms: sortPerms(this.mx[r.id]) });
        app().toast('success', list.length === 1 ? 'Rol actualizado' : 'Roles actualizados', list.map(r => r.name).join(', '));
        emitChange('role', 'team'); await this.reload(); if (me && list.some(r => r.id === me.role_id)) this.refreshMe();
      } catch (e) { this.mxError = this.explain(e); await this.reload(); }
      this.busy = false;
    },
    mxCheck() { const el = this.$refs.mxWrap; if (el) this.mxScroll = { left: el.scrollLeft > 1, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 }; },

    // ---- paleta ⌘K
    search(q) {
      if (!this.canView) return [];
      if (!this.loaded) { this.load(); return []; }
      if (!q) return [];
      return this.members.filter(m => `${m.name} ${m.email} ${m.title || ''}`.toLowerCase().includes(q))
        .map(m => ({ label: m.name, sub: m.title || this.roleName(m.role_id), icon: 'user', run: async () => { if (!(await app().go('team'))) return; this.tab = 'people'; this.openMember(m.id); } }));
    },
    commands() {
      if (!this.canManage && this.canManageAI) return [
        { label: 'Sumar una IA al equipo', icon: 'sparkles', run: async () => { if (!(await app().go('team'))) return; this.tab = 'people'; this.$nextTick(() => this.openAddAI()); } },
      ];
      return this.canManage ? [
        { label: 'Invitar a una persona', icon: 'send', run: async () => { if (!(await app().go('team'))) return; this.tab = 'people'; this.$nextTick(() => this.openInvite()); } },
        ...(this.canManageAI ? [{ label: 'Sumar una IA al equipo', icon: 'sparkles', run: async () => { if (!(await app().go('team'))) return; this.tab = 'people'; this.$nextTick(() => { this.openInvite(); this.setInvKind('ai'); }); } }] : []),
        { label: 'Nuevo rol', icon: 'key', run: async () => { if (!(await app().go('team'))) return; this.tab = 'roles'; this.$nextTick(() => this.openRole()); } },
      ] : [];
    },
  };
}

/** Prende o apaga un permiso en una lista de patrones. Si venía por un comodín («*» o «módulo:*»), el comodín se reemplaza por la lista concreta sin ese permiso. */
export function togglePerm(perms, code) {
  const has = effective({ role: perms }).includes(code);
  if (!has) return sortPerms([...perms, code]);
  if (perms.includes(code)) return sortPerms(perms.filter(p => p !== code));
  const mod = code.split(':')[0];
  let out = [...perms];
  if (out.includes('*')) out = [...out.filter(p => p !== '*'), ...CODES];
  if (out.includes(mod + ':*')) out = [...out.filter(p => p !== mod + ':*'), ...CODES.filter(c => c.startsWith(mod + ':'))];
  return sortPerms(out.filter(p => p !== code));
}

register({
  id: 'team', component: teamPage,
  search: q => instanceOf('team')?.search(q) || [], commands: () => instanceOf('team')?.commands() || [],
});
