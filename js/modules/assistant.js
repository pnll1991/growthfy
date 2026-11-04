// Conectar con IA: cada persona crea un token personal para que una IA (Grok, Claude, ChatGPT) lea los datos de su agencia por el servidor MCP
// de Growthfy (Edge Function `mcp`, solo lectura). Acá se crean y revocan los tokens y se ve qué hizo el asistente (ai_audit).
// El token en claro se muestra UNA vez, en el cuadro de «copialo ahora»: vive solo en el estado del componente y se borra al cerrar.
// Contrato de la base: docs/DATA-MODEL.md → «Asistente con IA». Funciones puras: js/data/assistant.js.
import { cfg, demo, db, check, helpers, register, instanceOf, guardDialog, closeGuarded, focusFirstError } from '../core.js';
import { delay, fail, clone, table, demoMeId, demoHas, requirePerm, uid } from '../demo/db.js';
import {
  EXPIRY_OPTIONS, DEFAULT_EXPIRY_DAYS, EXAMPLES, MAX_ACTIVE_TOKENS, LABEL_MAX, TOOL_LABELS, STATUS_TEXT, STATUS_TONE,
  toolLabel, errorLabel, maskToken, scopeText, canWrite, grokBotSteps, activeGrants, tokenStatus, activeCount, tokenErrors, daysLeft, mcpUrl, grokCurl, connectorFields, inspectorCommand, listToolsCurl,
} from '../data/assistant.js';

const app = () => Alpine.store('app');
const MIGRATION = '(migración del asistente con IA: tablas assistant_token y ai_audit)';
const TOKEN_COLS = 'id, member_id, kind, label, token_prefix, scopes, expires_at, revoked_at, last_used_at, use_count, created_at';
const AUDIT_COLS = 'id, member_id, token_id, tool, ok, error_code, duration_ms, rows, created_at';
const AUDIT_LIMIT = 50;
const MIGRATION_OAUTH = '(migración de OAuth para clientes MCP: tablas oauth_client y oauth_grant)';

// ---------------------------------------------------------------- datos reales
const realApi = {
  async tokens(meId, all) {
    let q = db.from('assistant_token_public').select(TOKEN_COLS).order('created_at', { ascending: false });
    if (!all) q = q.eq('member_id', meId);
    return check(await q);
  },
  async audit(meId, all) {
    let q = db.from('ai_audit').select(AUDIT_COLS).order('created_at', { ascending: false }).limit(AUDIT_LIMIT);
    if (!all) q = q.eq('member_id', meId);
    return check(await q);
  },
  async people(tid) { return check(await db.from('member_public').select('id, name').eq('tenant_id', tid)); },
  async create(label, days, write = false) { return check(await db.rpc('create_assistant_token', { p_label: label, p_expires_in_days: days, p_write: !!write })); },
  async revoke(id) { check(await db.rpc('revoke_assistant_token', { p_id: id })); },
  async grants() { return check(await db.rpc('list_oauth_grants')) || []; },
  async revokeGrant(id) { check(await db.rpc('revoke_oauth_grant', { p_id: id })); },
};

// ---------------------------------------------------------------- demo (tablas en memoria de este módulo; no hay servidor MCP real)
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const inDays = d => new Date(Date.now() + d * 864e5).toISOString();
let dm = null;
const demoState = () => dm ||= {
  tokens: [
    { id: 'at1', member_id: 'm1', kind: 'personal', label: 'Grok del equipo', token_prefix: 'gf_pat_k3R', scopes: ['read'], expires_at: inDays(61), revoked_at: null, last_used_at: ago(42), use_count: 38, created_at: ago(60 * 24 * 29) },
    { id: 'at2', member_id: 'm1', kind: 'personal', label: 'Claude de Sofía', token_prefix: 'gf_pat_x9T', scopes: ['read'], expires_at: inDays(-12), revoked_at: null, last_used_at: ago(60 * 24 * 20), use_count: 112, created_at: ago(60 * 24 * 102) },
    { id: 'at3', member_id: 'm1', kind: 'personal', label: 'ChatGPT de prueba', token_prefix: 'gf_pat_Qw2', scopes: ['read'], expires_at: inDays(40), revoked_at: ago(60 * 24 * 3), last_used_at: ago(60 * 24 * 4), use_count: 6, created_at: ago(60 * 24 * 50) },
    { id: 'at4', member_id: 'm3', kind: 'personal', label: 'Claude de Valentina', token_prefix: 'gf_pat_m7B', scopes: ['read'], expires_at: inDays(200), revoked_at: null, last_used_at: ago(60 * 5), use_count: 21, created_at: ago(60 * 24 * 12) },
    { id: 'at5', member_id: 'm2', kind: 'personal', label: 'Grok de Tomás', token_prefix: 'gf_pat_c4L', scopes: ['read'], expires_at: inDays(75), revoked_at: null, last_used_at: null, use_count: 0, created_at: ago(60 * 24 * 2) },
  ],
  grants: [
    { id: 'og1', member_id: 'm1', client_id: 'gfc_demo', client_name: 'Grok Bot (demo)', scopes: ['read'], created_at: ago(60 * 24 * 6), last_used_at: ago(95), revoked_at: null },
    { id: 'og2', member_id: 'm3', client_id: 'gfc_demo2', client_name: 'Claude (demo)', scopes: ['read'], created_at: ago(60 * 24 * 15), last_used_at: ago(60 * 30), revoked_at: null },
  ],
  audit: [
    ['m1', 'at1', 'list_retainers_at_risk', true, null, 412, 7, 42], ['m1', 'at1', 'list_overdue_invoices', true, null, 188, 4, 44], ['m1', 'at1', 'get_agency_summary', true, null, 530, 1, 49],
    ['m3', 'at4', 'get_my_day', true, null, 241, 1, 300], ['m3', 'at4', 'get_agency_summary', false, 'forbidden', 35, null, 304], ['m1', 'at1', 'search_clients', true, null, 97, 3, 60 * 26],
    ['m2', 'at5', 'get_client_overview', true, null, 366, 1, 60 * 27], ['m1', 'at2', 'get_hours', true, null, 204, 9, 60 * 24 * 20], ['m1', 'at1', 'list_content_waiting_client', true, null, 150, 5, 60 * 24 * 21],
    ['m1', 'at2', 'list_alerts', false, 'invalid_token', 12, null, 60 * 24 * 11],
  ].map(([member_id, token_id, tool, ok, error_code, duration_ms, rows, min], i) => ({ id: 'au' + i, member_id, token_id, tool, ok, error_code, duration_ms, rows, created_at: ago(min) })),
};
const demoMe = () => demoMeId();
const demoAll = () => demoHas('equipo:manage');
const rand = n => Array.from({ length: n }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'[Math.floor(Math.random() * 55)]).join('');

const demoApi = {
  async tokens(meId, all) {
    await delay(); const mine = demoMe();
    return clone(demoState().tokens.filter(t => (all && demoAll()) || t.member_id === mine).sort((a, b) => b.created_at.localeCompare(a.created_at)));
  },
  async audit(meId, all) {
    await delay(); const mine = demoMe();
    return clone(demoState().audit.filter(a => (all && demoAll()) || a.member_id === mine).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, AUDIT_LIMIT));
  },
  async people() { await delay(60); return table('member').list().map(m => ({ id: m.id, name: m.name })); },
  async create(label, days, write = false) {
    await delay(); const mine = demoMe(), s = demoState();
    const m = table('member').get(mine);
    if (!m || m.auth_user_id === null || m.active === false) fail('Tu invitación todavía está pendiente: aceptala para crear tokens.');
    const l = String(label || '').trim();
    if (l.length < 1 || l.length > LABEL_MAX) fail(`El nombre del token va de 1 a ${LABEL_MAX} caracteres.`);
    if (!EXPIRY_OPTIONS.some(o => o.days === days)) fail('El vencimiento puede ser de 30, 90 o 365 días.');
    if (activeCount(s.tokens.filter(t => t.member_id === mine)) >= MAX_ACTIVE_TOKENS) fail(`Ya tenés ${MAX_ACTIVE_TOKENS} tokens vigentes. Revocá alguno para crear otro.`);
    const token = 'gf_pat_DEMO' + rand(39), id = uid('at');
    const row = { id, member_id: mine, kind: 'personal', label: l, token_prefix: token.slice(0, 10), scopes: write ? ['read', 'write'] : ['read'], expires_at: inDays(days), revoked_at: null, last_used_at: null, use_count: 0, created_at: new Date().toISOString() };
    s.tokens.push(row);
    return { id, token, prefix: row.token_prefix, expires_at: row.expires_at, scopes: row.scopes };
  },
  async revoke(id) {
    await delay(); const s = demoState(), t = s.tokens.find(x => x.id === id);
    if (!t) fail('No existe o no tenés acceso.', 'P0002');
    if (t.member_id !== demoMe()) requirePerm('equipo:manage', 'Solo podés revocar tus propios tokens.');
    if (!t.revoked_at) t.revoked_at = new Date().toISOString();
  },
  async grants() {
    await delay(); const mine = demoMe();
    return clone(demoState().grants.filter(g => !g.revoked_at && (demoAll() || g.member_id === mine)));
  },
  async revokeGrant(id) {
    await delay(); const g = demoState().grants.find(x => x.id === id);
    if (!g) fail('No existe o no tenés acceso.', 'P0002');
    if (g.member_id !== demoMe()) requirePerm('equipo:manage', 'Solo podés desconectar tus propias apps.');
    if (!g.revoked_at) g.revoked_at = new Date().toISOString();
  },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
const timeFmt = () => new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: cfg.TIMEZONE || 'America/Argentina/Buenos_Aires' });

function assistantDialog() {
  return {
    ...helpers, demo, EXPIRY_OPTIONS, EXAMPLES, MAX_ACTIVE_TOKENS, LABEL_MAX, TOOL_LABELS, STATUS_TEXT, STATUS_TONE, toolLabel, maskToken, scopeText, canWrite,
    open: false, loading: false, loadError: '', tokens: [], audit: [], grants: [], grantsError: '', gTarget: null, gRevoking: false, names: {}, scope: 'mine', who: '',
    tab: 'tokens', kit: 'grokbot', showForm: false, form: { label: '', days: DEFAULT_EXPIRY_DAYS, write: false }, tried: false, busy: false, formError: '',
    reveal: null,                // { id, label, token, expires_at, copied } — el único lugar donde vive el token en claro
    target: null, revoking: false, copiedKey: '', gen: 0,

    init() {
      window.addEventListener('gf:context', () => { this.clearReveal(); this.open = false; this.$refs.dlg?.open && this.$refs.dlg.close(); });
      guardDialog(this.$refs.dlg, () => this.dirty);
    },

    // ---- permisos y estado de la persona
    get meId() { return app().me?.id; },
    get canAll() { return app().has('equipo:manage'); },
    get pending() { return app().me?.auth_user_id === null; },
    get url() { return mcpUrl(cfg.SUPABASE_URL); },
    get noServer() { return demo || !this.url; },
    get all() { return this.canAll && this.scope === 'all'; },
    get mineActive() { return activeCount(this.tokens.filter(t => t.member_id === this.meId)); },
    get errors() { return tokenErrors(this.form, this.mineActive); },
    get dirty() { return !!this.form.label.trim(); },
    get formHint() {
      const n = Object.keys(this.errors).length;
      if (this.errors.limit) return this.errors.limit;
      if (!n) return '';
      return this.tried ? (n === 1 ? 'Hay 1 cosa para revisar' : `Hay ${n} cosas para revisar`) : (this.errors.label ? 'Falta el nombre' : '');
    },
    show(k) { return this.tried && !!this.errors[k]; },
    explain(e) { return this.missingFeature(e, MIGRATION) || this.msg(e); },

    // ---- lista
    status(t) { return tokenStatus(t); },
    when(ts) { return ts ? `${this.fmtShort(this.dayIn(ts))}, ${timeFmt().format(new Date(ts))}` : ''; },
    lastUsed(t) { return t.last_used_at ? this.relTime(t.last_used_at) : 'Nunca'; },
    expiryText(t) {
      if (t.revoked_at) return this.fmtShort(this.dayIn(t.expires_at), true);
      const d = daysLeft(t.expires_at);
      return this.fmtShort(this.dayIn(t.expires_at), true) + (d != null && d >= 0 && d <= 14 ? ` (${this.plural(d, 'día', 'días')})` : '');
    },
    person(id) { return this.names[id] || 'Alguien del equipo'; },
    get shownAudit() { return this.audit.filter(a => !this.who || a.member_id === this.who); },
    get auditPeople() { return [...new Set(this.audit.map(a => a.member_id))].map(id => ({ id, name: this.person(id) })).sort((a, b) => a.name.localeCompare(b.name, 'es')); },
    duration(ms) { return ms == null ? '' : ms < 1000 ? `${ms} ms` : `${this.num(ms / 1000, 1)} s`; },
    auditStatus(a) { return a.ok ? 'Bien' : errorLabel(a.error_code); },

    // ---- abrir, cargar, cerrar
    async openConnect() {
      if (app().view !== 'app') return;
      this.clearReveal(); Object.assign(this, { tab: 'tokens', kit: 'grokbot', showForm: false, tried: false, formError: '', scope: 'mine', who: '', form: { label: '', days: DEFAULT_EXPIRY_DAYS, write: false } });
      this.open = true;
      this.$refs.dlg.showModal();
      await this.load();
    },
    async load() {
      const gen = ++this.gen; this.loading = true; this.loadError = '';
      try {
        const [tokens, audit] = await Promise.all([api().tokens(this.meId, this.all), api().audit(this.meId, this.all)]);
        let names = {};
        if (this.canAll) { try { names = Object.fromEntries((await api().people(app().tenant?.id)).map(m => [m.id, m.name])); } catch (_) {} }
        let grants = [], grantsError = '';
        try { grants = activeGrants(await api().grants()).filter(g => this.all || !g.member_id || g.member_id === this.meId); } catch (e) { grantsError = this.missingFeature(e, MIGRATION_OAUTH) || this.msg(e); }
        if (gen !== this.gen) return;
        names[this.meId] ||= app().me?.name || 'Vos';
        Object.assign(this, { tokens, audit, names, grants, grantsError });
      } catch (e) { if (gen === this.gen) this.loadError = this.explain(e); }
      if (gen === this.gen) this.loading = false;
    },
    async setScope(s) { this.scope = s; this.who = ''; await this.load(); },
    onClose() { this.open = false; this.clearReveal(); this.target = null; this.gTarget = null; this.showForm = false; this.form = { label: '', days: DEFAULT_EXPIRY_DAYS }; this.tried = false; this.formError = ''; },
    clearReveal() { this.reveal = null; },
    close() { return closeGuarded(this.$refs.dlg); },

    // ---- crear
    startForm() { this.showForm = true; this.tried = false; this.formError = ''; this.$nextTick(() => this.$refs.label?.focus()); },
    async cancelForm() {
      if (this.dirty && !(await app().confirmDiscard())) return;
      this.showForm = false; this.form = { label: '', days: DEFAULT_EXPIRY_DAYS }; this.tried = false; this.formError = '';
    },
    async create() {
      if (Object.keys(this.errors).length) { this.tried = true; this.$nextTick(() => focusFirstError(this.$refs.formEl)); return; }
      this.busy = true; this.formError = '';
      try {
        const r = await api().create(this.form.label.trim(), Number(this.form.days), this.form.write);
        this.reveal = { id: r.id, label: this.form.label.trim(), token: r.token, expires_at: r.expires_at, write: !!this.form.write, copied: false };
        this.showForm = false; this.form = { label: '', days: DEFAULT_EXPIRY_DAYS }; this.tried = false;
        app().toast('success', 'Token creado', demo ? 'Es un token de demostración.' : 'Copialo ahora: no lo vas a poder ver de nuevo.');
        await this.load();
        this.$nextTick(() => this.$refs.reveal?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
      } catch (e) { this.formError = this.explain(e); app().toast('error', 'No se pudo crear el token', this.formError); }
      this.busy = false;
    },
    dismissReveal() { this.clearReveal(); },
    goKit() { this.tab = 'connect'; this.kit = 'grok'; this.$nextTick(() => this.$refs.dlg.querySelector('.page-tabs')?.scrollIntoView({ block: 'start' })); },

    // ---- copiar (sin registrar nunca el contenido)
    async copy(text, key, what) {
      try {
        await navigator.clipboard.writeText(text);
        this.copiedKey = key; if (key === 'token' && this.reveal) this.reveal.copied = true;
        app().toast('success', 'Copiado', what || 'Ya lo tenés en el portapapeles.');
        setTimeout(() => { if (this.copiedKey === key) this.copiedKey = ''; }, 1800);
      } catch (_) { app().toast('error', 'No se pudo copiar', 'Seleccionalo y copialo con el teclado.'); }
    },

    // ---- revocar
    askRevoke(t) { this.target = t; this.$refs.confirm.showModal(); },
    async confirmRevoke() {
      const t = this.target; if (!t) return; this.revoking = true;
      try {
        await api().revoke(t.id);
        if (this.reveal?.id === t.id) this.clearReveal();
        this.$refs.confirm.close(); this.target = null;
        app().toast('success', 'Token revocado', 'Esa IA ya no puede leer los datos de la agencia.');
        await this.load();
      } catch (e) { this.$refs.confirm.close(); app().toast('error', 'No se pudo revocar', this.explain(e)); }
      this.revoking = false;
    },
    canRevoke(t) { return this.status(t) !== 'revoked' && (t.member_id === this.meId || this.canAll); },

    // ---- apps conectadas (OAuth: Grok Bot, Claude, ChatGPT)
    appPerson(g) { return this.person(g.member_id); },
    askDisconnect(g) { this.gTarget = g; this.$refs.gconfirm.showModal(); },
    canDisconnect(g) { return g.member_id === this.meId || this.canAll; },
    async confirmDisconnect() {
      const g = this.gTarget; if (!g) return; this.gRevoking = true;
      try {
        await api().revokeGrant(g.id);
        this.$refs.gconfirm.close(); this.gTarget = null;
        app().toast('success', 'App desconectada', g.app + ' ya no puede leer los datos de la agencia.');
        await this.load();
      } catch (e) { this.$refs.gconfirm.close(); app().toast('error', 'No se pudo desconectar', this.explain(e)); }
      this.gRevoking = false;
    },
    goGrokBot() { this.tab = 'connect'; this.kit = 'grokbot'; },
    get grokSteps() { return grokBotSteps({ url: this.url }); },

    // ---- kit de conexión (el token real solo aparece mientras el cuadro de «copialo ahora» está abierto)
    get kitToken() { return this.reveal?.token || ''; },
    get curlText() { return grokCurl({ url: this.url, token: this.kitToken }); },
    get fields() { return connectorFields({ url: this.url, token: this.kitToken }); },
    get inspectorText() { return inspectorCommand(); },
    get testText() { return listToolsCurl({ url: this.url, token: this.kitToken }); },

    commands() { return [{ label: 'Conectar con IA', icon: 'key', run: () => this.openConnect() }]; },
  };
}

register({
  id: 'assistant', label: 'Conectar con IA', icon: 'key', group: 'Agencia', order: 95, hidden: true,
  template: '/views/assistant.html', component: assistantDialog,
  commands: () => instanceOf('assistant')?.commands() || [],
});
