// Módulo Conexiones: la agencia conecta servicios externos (hoy, servidores MCP remotos con token) y dice a qué cliente pertenece cada cuenta externa.
// Contrato: supabase/migrations/20261127000100_connections.sql (connection, connection_account) y la Edge Function `connections`
// (set_secret, test). El token nunca vuelve al navegador: acá vive solo mientras se envía. Reglas y catálogo: js/data/connections.js.
import { app, emitChange, demo, db, check, helpers, register, instanceOf, guardDialog, closeGuarded, focusFirstError, tid, shortcutBlocked, functionError, isDenied } from '../core.js';
import { table, requirePerm, delay, fail, nowIso, demoMeId } from '../demo/db.js';
import * as C from '../data/connections.js';

const MANAGE = 'agencia:manage';
const MIGRATION = '20261127000100_connections.sql';
const NO_PERM = 'No tenés permiso para administrar las conexiones.';
const DUP_NAME = 'Ya hay una conexión con ese nombre.';
const DUP_ACCOUNT = 'Esa cuenta ya está cargada en esta conexión.';
const MAX_CONN = `Llegaste al máximo de ${C.MAX_CONNECTIONS} conexiones. Quitá una para sumar otra.`;
const MAX_ACC = `Llegaste al máximo de ${C.MAX_ACCOUNTS} cuentas en esta conexión.`;
const NO_TOKEN = 'Falta cargar el token de esta conexión.';
const GONE = 'La conexión no existe.';
const SEP = '\u00a0· ';

// ---------------------------------------------------------------- funciones puras (tests/connections.test.mjs)
/** Host de una dirección («mcp.windsor.ai»); '' si no se puede leer. */
export function hostOf(url) { try { return new URL(String(url ?? '').trim()).host; } catch { return ''; } }
const norm = s => String(s ?? '').trim().toLowerCase();
/** Cuentas por conexión: { [connection_id]: { total, unassigned } }. */
export function accountCounts(accounts = []) {
  const m = {};
  for (const a of accounts) { const k = (m[a.connection_id] ||= { total: 0, unassigned: 0 }); k.total++; if (!a.client_id) k.unassigned++; }
  return m;
}
/** «3 herramientas · 3 cuentas · 1 sin asignar» (sin herramientas no las nombra; sin cuentas lo dice). */
export function countsText({ tools = 0, accounts = 0, unassigned = 0 } = {}) {
  const n = (v, one, other) => v + ' ' + (v === 1 ? one : other);
  return [tools ? n(tools, 'herramienta', 'herramientas') : '', accounts ? n(accounts, 'cuenta', 'cuentas') : 'Sin cuentas', unassigned ? unassigned + ' sin asignar' : ''].filter(Boolean).join(SEP);
}
/** Lo que muestra la lista de una conexión: estado (palabra + tono), proveedor, host y contadores. */
export function connectionSummary(c, counts = {}) {
  const status = C.connectionStatus(c), k = counts[c.id] || { total: 0, unassigned: 0 }, tools = Array.isArray(c.tools) ? c.tools.length : 0;
  return { status, statusText: C.STATUS_TEXT[status], tone: C.STATUS_TONE[status], provider: C.providerOf(c.provider)?.label || c.provider, host: hostOf(c.endpoint_url),
    tools, accounts: k.total, unassigned: k.unassigned, counts: countsText({ tools, accounts: k.total, unassigned: k.unassigned }) };
}
/** Clientes a los que se puede asignar una cuenta: ni internos ni archivados, por nombre. El ya asignado se conserva aunque esté archivado. */
export function clientChoices(clients = [], currentId = null) {
  return clients.filter(c => !c.is_internal && (!c.archived_at || c.id === currentId))
    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'es'))
    .map(c => ({ id: c.id, label: c.name + (c.archived_at ? ' (archivado)' : '') }));
}
/** ¿Guardar este borrador borra el token y la última prueba? (cambió la dirección de una conexión que ya tiene token). */
export function losesToken(saved, draft) {
  return !!saved?.secret_set_at && String(draft?.endpoint_url ?? '').trim() !== String(saved.endpoint_url ?? '').trim();
}
/** ¿Ya hay otra conexión con ese nombre? (sin distinguir mayúsculas ni espacios de los bordes, como el índice de la base). */
export const nameTaken = (list, name, exceptId = null) => list.some(c => c.id !== exceptId && norm(c.name) === norm(name));
/** Texto de un error al escribir (`kind`: 'connection' | 'account'): permiso, duplicado, o null si es otro error. */
export function writeError(e, kind = 'connection') {
  if (isDenied(e)) return NO_PERM;
  if (e?.code === '23505') return kind === 'account' ? DUP_ACCOUNT : DUP_NAME;
  return null;
}
/** Cuentas de una conexión: primero las sin asignar, después por nombre o identificador. */
export function sortAccounts(accounts = [], connectionId) {
  const key = a => norm(a.name || a.external_id);
  return accounts.filter(a => a.connection_id === connectionId).sort((a, b) => (!!a.client_id - !!b.client_id) || key(a).localeCompare(key(b), 'es'));
}

// ---------------------------------------------------------------- acceso a datos
/** Llamada a la Edge Function connections; los errores vuelven con el texto de la función. */
async function fnCall(action, body) {
  const { data, error } = await db.functions.invoke('connections', { body: { action, ...body } });
  if (error) {
    const f = await functionError(error, 'connections');
    const e = new Error(f.message || error.message); e.code = f.status === 403 ? '42501' : '23514'; throw e;
  }
  return data;
}

const realApi = {
  async load() {
    const t = tid();
    const [connections, accounts] = await Promise.all([
      db.from('connection').select('*').eq('tenant_id', t).order('created_at'),
      db.from('connection_account').select('*').eq('tenant_id', t).order('created_at'),
    ]).then(r => r.map(check));
    // Los clientes solo hacen falta para asignar: sin permiso para verlos, la pantalla igual abre.
    let clients = [];
    try { clients = check(await db.from('client').select('id, name, is_internal, archived_at').eq('tenant_id', t).order('name')); } catch (_) { /* sin clientes */ }
    return { connections, accounts, clients };
  },
  async createConnection(x) { return check(await db.from('connection').insert({ provider: x.provider, name: x.name.trim(), endpoint_url: x.endpoint_url.trim() }).select().single()); },
  async updateConnection(id, x) { return check(await db.from('connection').update({ name: x.name.trim(), endpoint_url: x.endpoint_url.trim() }).eq('tenant_id', tid()).eq('id', id).select().single()); },
  async removeConnection(id) { check(await db.from('connection').delete().eq('tenant_id', tid()).eq('id', id).select('id').single()); },
  async setSecret(id, token) { return (await fnCall('set_secret', { connection_id: id, token })).connection; },
  async test(id) { return fnCall('test', { connection_id: id }); },
  async addAccount(x) {
    return check(await db.from('connection_account').insert({ connection_id: x.connection_id, external_id: x.external_id.trim(), name: x.name?.trim() || null, client_id: x.client_id || null }).select().single());
  },
  async setAccountClient(id, client_id) { return check(await db.from('connection_account').update({ client_id: client_id || null }).eq('tenant_id', tid()).eq('id', id).select().single()); },
  async removeAccount(id) { check(await db.from('connection_account').delete().eq('tenant_id', tid()).eq('id', id).select('id').single()); },
};

/** Herramientas de ejemplo para la primera prueba de una conexión de la demo. */
const DEMO_TOOLS = [{ name: 'list_accounts', description: 'Cuentas a las que tiene acceso el token.' }, { name: 'get_report', description: 'Métricas de una cuenta en un rango de fechas.' }];
const CLEARED = { secret_set_at: null, secret_hint: null, last_check_at: null, last_check_ok: null, last_check_message: null, tools: [] };

export const demoApi = {
  async load() {
    await delay(); requirePerm(MANAGE, NO_PERM);
    return { connections: table('connection').list(), accounts: table('connection_account').list(),
      clients: table('client').list().map(c => ({ id: c.id, name: c.name, is_internal: c.is_internal, archived_at: c.archived_at })) };
  },
  async createConnection(x) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const err = Object.values(C.connectionErrors(x))[0]; if (err) fail(err);
    const t = table('connection');
    if (t.rows().length >= C.MAX_CONNECTIONS) fail(MAX_CONN);
    if (nameTaken(t.rows(), x.name)) fail(DUP_NAME, '23505');
    return t.insert({ provider: x.provider, name: x.name.trim(), endpoint_url: x.endpoint_url.trim(), created_by: demoMeId(), ...CLEARED, updated_at: nowIso() });
  },
  async updateConnection(id, x) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const t = table('connection'), cur = t.get(id); if (!cur) fail(GONE, 'P0002');
    const next = { provider: cur.provider, name: x.name, endpoint_url: x.endpoint_url };
    const err = Object.values(C.connectionErrors(next))[0]; if (err) fail(err);
    if (nameTaken(t.rows(), x.name, id)) fail(DUP_NAME, '23505');
    const url = x.endpoint_url.trim();
    // Como en la base: si cambia la dirección, el token guardado y la última prueba dejan de valer.
    return t.update(id, { name: x.name.trim(), endpoint_url: url, ...(url !== cur.endpoint_url ? CLEARED : {}), updated_at: nowIso() });
  },
  async removeConnection(id) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    table('connection').remove(id);
    const acc = table('connection_account'); for (const a of acc.list(a => a.connection_id === id)) acc.remove(a.id);
  },
  /** Como la función: guarda que hay un token y cómo termina. El token en sí no se guarda en ningún lado. */
  async setSecret(id, token) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const err = C.tokenError(token); if (err) fail(err);
    if (!table('connection').get(id)) fail(GONE, 'P0002');
    return table('connection').update(id, { secret_set_at: nowIso(), secret_hint: C.tokenHint(token), last_check_at: null, last_check_ok: null, last_check_message: null });
  },
  async test(id) {
    await delay(600); requirePerm(MANAGE, NO_PERM);
    const cur = table('connection').get(id); if (!cur) fail(GONE, 'P0002');
    if (!cur.secret_set_at) fail(NO_TOKEN);
    const tools = cur.tools?.length ? cur.tools : DEMO_TOOLS, message = C.checkMessage(cur.name, tools);
    return { ok: true, message, connection: table('connection').update(id, { last_check_at: nowIso(), last_check_ok: true, last_check_message: message, tools }) };
  },
  async addAccount(x) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const err = Object.values(C.accountErrors(x))[0]; if (err) fail(err);
    if (!table('connection').get(x.connection_id)) fail(GONE, 'P0002');
    const t = table('connection_account'), mine = t.rows().filter(a => a.connection_id === x.connection_id), ext = x.external_id.trim();
    if (mine.length >= C.MAX_ACCOUNTS) fail(MAX_ACC);
    if (mine.some(a => a.external_id === ext)) fail(DUP_ACCOUNT, '23505');
    return t.insert({ connection_id: x.connection_id, external_id: ext, name: x.name?.trim() || null, client_id: x.client_id || null });
  },
  async setAccountClient(id, client_id) { await delay(120); requirePerm(MANAGE, NO_PERM); return table('connection_account').update(id, { client_id: client_id || null }); },
  async removeAccount(id) { await delay(120); requirePerm(MANAGE, NO_PERM); table('connection_account').remove(id); },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
const STATUS_ICON = { needs_secret: 'key', untested: 'clock', ok: 'circle-check', error: 'alert' };
const emptyAccount = () => ({ external_id: '', name: '', client_id: '' });

function connectionsPage() {
  return {
    ...helpers, PROVIDERS: C.PROVIDERS, STATUS_ICON,
    loaded: false, loading: false, loadError: '', missing: '', gen: 0, loadPromise: null,
    connections: [], accounts: [], clients: [],
    draft: null, snap: '', tried: false, error: '', busy: false,
    token: '', tokenError: '', tokenBusy: false, replacing: false,
    testing: false, testError: '',
    acc: emptyAccount(), accTried: false, accError: '', accBusy: false, rowBusy: '',
    toDelete: null,

    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'connections' && this.canManage && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.connections = []; this.accounts = []; this.clients = []; this.forget();
        this.$refs.confirm?.open && this.$refs.confirm.close(); this.$refs.drawer?.open && this.$refs.drawer.close(); maybeLoad();
      });
      window.addEventListener('gf:data-changed', e => {
        if (e.detail?.source === 'connections') return;
        if (['connection', 'connection_account', 'client'].includes(e.detail?.table)) { if (app().page === 'connections' && this.loaded) this.load(true); else this.loaded = false; }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'connections' && this.loaded) this.load(true); });   // refresco automático del shell
      maybeLoad();
    },

    get canManage() { return app().has(MANAGE); },

    /** Carga (o recarga en silencio: sin esqueletos si ya hay datos). Descarta respuestas viejas. */
    async load(silent = false) {
      const gen = ++this.gen;
      this.loaded = true; this.loading = !silent || !this.connections.length; if (!silent) { this.loadError = ''; this.missing = ''; }
      this.loadPromise = (async () => {
        try {
          const d = await api().load();
          if (gen === this.gen) { Object.assign(this, d); this.loadError = ''; this.missing = ''; }
        } catch (e) {
          if (gen === this.gen) {
            this.missing = this.missingFeature(e, MIGRATION) || '';
            this.loadError = this.missing ? '' : 'No se pudieron cargar las conexiones: ' + (isDenied(e) ? NO_PERM : this.msg(e));
          }
        }
        if (gen === this.gen) this.loading = false;
      })();
      return this.loadPromise;
    },
    async ready() { if (!this.loaded) this.load(); await this.loadPromise; },

    // ---- lectura
    get counts() { return accountCounts(this.accounts); },
    get rows() { const k = this.counts; return this.connections.map(c => ({ ...c, s: connectionSummary(c, k) })); },
    providerOf(id) { return C.providerOf(id); },
    hostOf,
    /** «…a1b2» del token guardado; '' si era tan corto que no deja ver nada. */
    get tokenHint() { const h = this.cur?.secret_hint; return h && h !== '…' ? h : ''; },
    /** La conexión abierta, tal como está guardada (el borrador solo tiene nombre y dirección). */
    get cur() { return this.draft?.id ? this.connections.find(c => c.id === this.draft.id) || null : null; },
    get curSummary() { return this.cur ? connectionSummary(this.cur, this.counts) : null; },
    get provider() { return C.providerOf(this.draft?.provider); },
    get curAccounts() { return this.draft?.id ? sortAccounts(this.accounts, this.draft.id) : []; },
    get curTools() { return Array.isArray(this.cur?.tools) ? this.cur.tools : []; },
    get hasToken() { return !!this.cur?.secret_set_at; },
    get showTokenField() { return !this.hasToken || this.replacing; },
    get atLimit() { return this.connections.length >= C.MAX_CONNECTIONS; },
    choicesFor(a) { return clientChoices(this.clients, a?.client_id || null); },
    lastCheck(c) { return c?.last_check_at ? (c.last_check_message || (c.last_check_ok ? 'La prueba salió bien.' : 'La prueba falló.')) : ''; },

    // ---- panel
    get formDirty() { return !!this.draft && JSON.stringify(this.draft) !== this.snap; },
    /** También cuenta lo que quedó escrito sin enviar (un token pegado, una cuenta a medio cargar). */
    get dirty() { return this.formDirty || !!this.token.trim() || !!this.acc.external_id.trim() || !!this.acc.name.trim(); },
    get errs() { return this.tried && this.draft ? C.connectionErrors(this.draft) : {}; },
    get errCount() { return Object.keys(this.errs).length; },
    get errSummary() { const v = Object.values(this.errs); return v[0] + (v.length > 1 ? ` (y ${v.length - 1} más para revisar)` : ''); },
    get accErrs() { return this.accTried ? C.accountErrors(this.acc) : {}; },
    get willLoseToken() { return losesToken(this.cur, this.draft); },
    showError() { focusFirstError(this.$refs.drawer); },
    /** Borra todo lo escrito en el panel (el token primero). */
    forget() {
      this.token = ''; this.tokenError = ''; this.replacing = false; this.testError = ''; this.error = ''; this.tried = false;
      this.acc = emptyAccount(); this.accTried = false; this.accError = '';
    },
    onClosed() { this.forget(); },
    async closeDrawer() { return closeGuarded(this.$refs.drawer); },
    openDrawer() { const d = this.$refs.drawer; this.forget(); guardDialog(d, () => this.dirty); this.snap = JSON.stringify(this.draft); if (!d.open) d.showModal(); },
    async openCreate(providerId = 'mcp') {
      await this.ready();
      if (!this.canManage) { app().toast('error', NO_PERM, 'Pedile el acceso a quien administra la agencia.'); return; }
      if (this.missing || this.loadError) return;
      if (!C.providerOf(providerId)?.available) return;
      if (this.atLimit) { app().toast('error', 'No se puede sumar otra conexión', MAX_CONN); return; }
      this.draft = { id: null, provider: providerId, name: '', endpoint_url: '' };
      this.openDrawer();
      this.$nextTick(() => document.getElementById('cn-name')?.focus());
    },
    async openConnection(id) {
      await this.ready();
      const c = this.connections.find(c => c.id === id);
      if (!c) { app().toast('error', 'Esa conexión ya no existe', 'Puede que alguien la haya quitado.'); return; }
      this.draft = { id: c.id, provider: c.provider, name: c.name, endpoint_url: c.endpoint_url || '' };
      this.openDrawer();
    },
    /** Reemplaza (o suma) la fila guardada en la lista. */
    put(row) { const i = this.connections.findIndex(c => c.id === row.id); if (i >= 0) this.connections.splice(i, 1, row); else this.connections.push(row); },
    explain(e, kind) { return writeError(e, kind) || this.missingFeature(e, MIGRATION) || this.msg(e); },

    async save() {
      if (!this.draft || this.busy) return;
      this.tried = true; this.error = '';
      if (this.errCount) { this.$nextTick(() => this.showError()); return; }
      const d = this.draft, lost = this.willLoseToken;
      this.busy = true;
      try {
        const row = d.id ? await api().updateConnection(d.id, d) : await api().createConnection(d);
        this.put(row);
        // El panel sigue abierto en la conexión: recién creada falta cargarle el token.
        this.draft = { id: row.id, provider: row.provider, name: row.name, endpoint_url: row.endpoint_url || '' };
        this.snap = JSON.stringify(this.draft); this.tried = false;
        if (lost) { this.replacing = false; this.testError = ''; }
        emitChange('connection', 'connections');
        app().toast('success', d.id ? 'Conexión guardada' : 'Conexión creada', d.id ? (lost ? 'Cambió la dirección: cargá el token de nuevo.' : row.name) : 'Ahora cargá el token para poder probarla.');
        if (!d.id || lost) this.$nextTick(() => document.getElementById('cn-token')?.focus());
      } catch (e) {
        this.error = this.explain(e, 'connection'); app().toast('error', 'No se pudo guardar la conexión', this.error);
      }
      this.busy = false;
    },

    // ---- token: vive en `this.token` solo hasta que se envía
    startReplace() { this.replacing = true; this.tokenError = ''; this.$nextTick(() => document.getElementById('cn-token')?.focus()); },
    cancelReplace() { this.replacing = false; this.token = ''; this.tokenError = ''; },
    async saveToken() {
      if (!this.cur || this.tokenBusy) return;
      this.tokenError = C.tokenError(this.token);
      if (this.tokenError) { this.$nextTick(() => document.getElementById('cn-token')?.focus()); return; }
      const id = this.cur.id, secret = this.token.trim();
      this.token = ''; this.tokenBusy = true;   // se borra del estado antes de esperar la respuesta
      try {
        this.put(await api().setSecret(id, secret));
        this.replacing = false; this.testError = '';
        emitChange('connection', 'connections');
        app().toast('success', 'Token guardado', 'Probá la conexión para ver si el servidor lo acepta.');
      } catch (e) {
        this.tokenError = (this.explain(e, 'connection')) + ' Pegá el token de nuevo.';
        app().toast('error', 'No se pudo guardar el token', this.explain(e, 'connection'));
      }
      this.tokenBusy = false;
    },
    async test() {
      if (!this.cur || this.testing || !this.hasToken) return;
      const id = this.cur.id;
      this.testing = true; this.testError = '';
      try {
        const r = await api().test(id);
        if (r?.connection) this.put(r.connection);
        emitChange('connection', 'connections');
        if (r?.ok) app().toast('success', 'La conexión funciona', r.message); else app().toast('error', 'La prueba falló', r?.message || '');
      } catch (e) { this.testError = this.explain(e, 'connection'); app().toast('error', 'No se pudo probar la conexión', this.testError); }
      this.testing = false;
    },

    // ---- cuentas
    async addAccount() {
      if (!this.cur || this.accBusy) return;
      this.accTried = true; this.accError = '';
      if (Object.keys(this.accErrs).length) { this.$nextTick(() => focusFirstError(this.$refs.accForm)); return; }
      this.accBusy = true;
      try {
        const row = await api().addAccount({ connection_id: this.cur.id, ...this.acc });
        this.accounts.push(row); this.acc = emptyAccount(); this.accTried = false;
        emitChange('connection_account', 'connections');
        this.$nextTick(() => document.getElementById('cn-acc-id')?.focus());
      } catch (e) { this.accError = this.explain(e, 'account'); app().toast('error', 'No se pudo agregar la cuenta', this.accError); }
      this.accBusy = false;
    },
    async setAccountClient(a, clientId) {
      if (this.rowBusy) return;
      const before = a.client_id || null, next = clientId || null;
      if (before === next) return;
      this.rowBusy = a.id;
      const i = this.accounts.findIndex(x => x.id === a.id);
      try {
        const row = await api().setAccountClient(a.id, next);
        if (i >= 0) this.accounts.splice(i, 1, row);
        emitChange('connection_account', 'connections');
      } catch (e) {
        if (i >= 0) this.accounts.splice(i, 1, { ...this.accounts[i] });   // vuelve a dibujar la fila con el cliente que quedó guardado
        app().toast('error', 'No se pudo asignar la cuenta', this.explain(e, 'account'));
      }
      this.rowBusy = '';
    },
    async removeAccount(a) {
      if (this.rowBusy) return;
      this.rowBusy = a.id;
      try {
        await api().removeAccount(a.id);
        this.accounts = this.accounts.filter(x => x.id !== a.id);
        emitChange('connection_account', 'connections');
        app().toast('success', 'Cuenta quitada', a.name || a.external_id);
      } catch (e) { app().toast('error', 'No se pudo quitar la cuenta', this.explain(e, 'account')); }
      this.rowBusy = '';
    },

    // ---- quitar la conexión
    askDelete() { if (!this.cur) return; this.toDelete = { ...this.cur, accounts: this.curAccounts.length }; this.$refs.confirm.showModal(); },
    async confirmDelete() {
      if (this.busy || !this.toDelete) return;
      const c = this.toDelete;
      this.busy = true;
      try {
        await api().removeConnection(c.id);
        this.connections = this.connections.filter(x => x.id !== c.id); this.accounts = this.accounts.filter(a => a.connection_id !== c.id);
        this.forget(); this.snap = JSON.stringify(this.draft);
        this.$refs.confirm.close(); this.$refs.drawer.close();
        emitChange('connection', 'connections'); emitChange('connection_account', 'connections');
        app().toast('success', 'Conexión quitada', c.name);
      } catch (e) { this.$refs.confirm.close(); this.error = this.explain(e, 'connection'); app().toast('error', 'No se pudo quitar la conexión', this.error); }
      this.busy = false;
    },

    // ---- atajos, búsqueda y comandos
    onKey(e) {
      if (app().page !== 'connections' || !this.canManage) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.$refs.drawer?.open && !this.$refs.confirm?.open) { e.preventDefault(); this.save(); return; }
      if (shortcutBlocked(e)) return;
      if (e.key.toLowerCase() === 'c') { e.preventDefault(); this.openCreate(); }
    },
    search(q) {
      if (!q || !this.canManage) return [];
      return this.rows.filter(c => [c.name, c.s.provider, c.s.host].join(' ').toLowerCase().includes(q)).slice(0, 7)
        .map(c => ({ label: c.name, sub: c.s.provider + SEP + c.s.statusText, icon: 'link', run: async () => { if (await app().go('connections')) this.openConnection(c.id); } }));
    },
    commands() { return this.canManage ? [{ label: 'Conectar un servidor MCP', icon: 'plus', run: async () => { if (await app().go('connections')) this.openCreate(); } }] : []; },
  };
}

register({
  id: 'connections', path: 'conexiones', label: 'Conexiones', icon: 'link', group: 'Agencia', order: 93,
  permission: ['agencia:manage'], template: '/views/connections.html', component: connectionsPage,
  search: q => instanceOf('connections')?.search(q) || [], commands: () => instanceOf('connections')?.commands() || [],
});
