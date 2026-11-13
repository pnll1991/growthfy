// Backoffice del producto (admin.html): métricas de todo Growthfy, agencias, usuarios y correos, visitas, reportes de error y logs.
// Solo para las cuentas de app_developer: la base lo valida en cada función bo_* (migración 20261113000100_backoffice.sql) y en la RLS de
// bug_report / app_log. Real: RPC con la sesión de Supabase (la misma del producto: si ya estás adentro, entrás directo).
// Demo (?demo): js/admin/demo.js, sin base de datos.
import { cfg, demo, db, configured, check, store, helpers, downloadFile } from '../core.js';
import { demoApi } from './demo.js';
import { AGENCY_STATUS, agencyStatus, statusLabel, statusTone, pctDelta, filterAgencies, filterUsers, sortRows, chartSvg, total, toCsv, attentionItems, ratio, daysSince } from './model.js';
import { startMotion } from '../motion.js';
import { prettyJson, reportText } from '../data/text.js';
import { loadAlpine } from '../alpine.js';

const Alpine = await loadAlpine();

const MIGRATION = '20261113000100_backoffice.sql';
const LIMIT = 300;
const STATUSES = [['new', 'Nuevo'], ['in_progress', 'En curso'], ['resolved', 'Resuelto'], ['discarded', 'Descartado']];
const LEVELS = { error: 'Error', warn: 'Aviso', info: 'Info' };
const SECTIONS = [
  { id: 'overview', label: 'Resumen', icon: 'home', group: 'Producto' },
  { id: 'agencies', label: 'Agencias', icon: 'building', group: 'Producto' },
  { id: 'users', label: 'Usuarios y correos', icon: 'mail', group: 'Producto' },
  { id: 'traffic', label: 'Visitas', icon: 'globe', group: 'Producto' },
  { id: 'bugs', label: 'Reportes de error', icon: 'bug', group: 'Soporte' },
  { id: 'logs', label: 'Registro de errores', icon: 'terminal', group: 'Soporte' },
  { id: 'admins', label: 'Administradores', icon: 'key', group: 'Sistema' },
];
const DEVICES = { desktop: 'Computadora', mobile: 'Celular', tablet: 'Tablet', desconocido: 'Sin datos' };
const SORTS = { agencies: ['created_at', 'desc'], users: ['created_at', 'desc'] };

const rpc = async (fn, args) => check(await db.rpc(fn, args));
const realApi = {
  overview: days => rpc('bo_overview', { p_days: days }),
  agencies: () => rpc('bo_agencies'),
  agency: id => rpc('bo_agency', { p_id: id }),
  setNote: (id, note) => rpc('bo_set_note', { p_tenant: id, p_note: note }),
  users: () => rpc('bo_users'),
  traffic: days => rpc('bo_traffic', { p_days: days }),
  admins: () => rpc('bo_admins'),
  addAdmin: email => rpc('bo_add_admin', { p_email: email }),
  removeAdmin: email => rpc('bo_remove_admin', { p_email: email }),
  async reports() { return check(await db.from('bug_report').select('*').order('created_at', { ascending: false }).limit(LIMIT)); },
  async logs() { return check(await db.from('app_log').select('*').order('created_at', { ascending: false }).limit(LIMIT)); },
  updateReport: (id, status, note) => rpc('dev_update_bug_report', { p_id: id, p_status: status, p_note: note || null }),
  clearLogs: before => rpc('dev_clear_logs', { p_before: before }),
};
const api = demo ? demoApi : realApi;

const sectionFromHash = () => { const s = (location.hash.replace(/^#\/?/, '').split(/[/?]/)[0]) || 'overview'; return SECTIONS.some(x => x.id === s) ? s : 'overview'; };
const stamp = () => new Date().toISOString().slice(0, 10);
const fmtDay = d => new Date(d + 'T12:00:00').toLocaleDateString(cfg.LOCALE || 'es-AR', { weekday: 'short', day: 'numeric', month: 'short' });

Alpine.data('admin', () => ({
  ...helpers,
  SECTIONS, STATUSES, LEVELS, AGENCY_STATUS, DEVICES, demo,
  STATUS_HELP: { new: 'Creada en los últimos 7 días', active: 'Alguien ingresó en los últimos 14 días', at_risk: 'Entre 15 y 45 días sin entrar', inactive: 'Más de 45 días sin entrar', never: 'Nadie ingresó todavía' },
  view: 'loading', section: sectionFromHash(), busy: false, error: '', toastMsg: null, navOpen: false,
  theme: store.get('theme', 'system'), login: { email: '', password: '', error: '' }, me: '',
  days: 30,
  // datos por sección (se cargan al abrirla)
  data: { overview: null, agencies: null, users: null, traffic: null, bugs: null, logs: null, admins: null },
  loading: {}, errors: {},
  // filtros
  aq: '', astatus: 'all', asort: SORTS.agencies[0], adir: SORTS.agencies[1],
  uq: '', ukind: 'all', usort: SORTS.users[0], udir: SORTS.users[1],
  bq: '', bstatus: 'open', lq: '', llevel: 'all', openLog: null,
  // agencia abierta
  ag: null, agLoading: false, agError: '', noteDraft: '', noteBusy: false,
  // reporte abierto
  rep: null, repEdit: { status: 'new', note: '' }, repError: '',
  newAdmin: '', adminError: '',

  // ---------------------------------------------------------------- arranque y sesión
  async boot() {
    document.title = 'Backoffice · ' + (cfg.APP_NAME || 'Growthfy');
    this.applyTheme();
    addEventListener('hashchange', () => { this.section = sectionFromHash(); this.navOpen = false; this.ensure(); });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.applyTheme());
    if (demo) { this.me = 'paolo@growthfy.app'; this.view = 'app'; return this.ensure(); }
    if (!configured) { this.view = 'nobackend'; return; }
    const { data } = await db.auth.getSession();
    if (data.session) await this.enter(data.session.user); else this.view = 'login';
  },
  async enter(user) {
    try {
      const ok = !!check(await db.rpc('is_app_developer'));
      this.me = user.email || '';
      this.view = ok ? 'app' : 'denied';
      if (ok) await this.ensure();
    } catch (e) { this.view = 'denied'; }
  },
  async signIn() {
    this.busy = true; this.login.error = '';
    try {
      check(await db.auth.signInWithPassword({ email: this.login.email.trim(), password: this.login.password }));
      this.login.password = '';
      await this.enter((await db.auth.getSession()).data.session.user);
    } catch (e) { this.login.error = /invalid login/i.test(this.msg(e)) ? 'El email o la contraseña no son correctos.' : /fetch|network/i.test(this.msg(e)) ? 'No hay conexión con el servidor.' : this.msg(e); }
    this.busy = false;
  },
  async signOut() { if (db) await db.auth.signOut(); this.data = { overview: null, agencies: null, users: null, traffic: null, bugs: null, logs: null, admins: null }; this.view = 'login'; },

  // ---------------------------------------------------------------- tema
  setTheme(t) { this.theme = t; store.set('theme', t); this.applyTheme(); },
  applyTheme() {
    const dark = this.theme === 'dark' || (this.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
    document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', dark ? 'dark' : 'light');
  },

  // ---------------------------------------------------------------- carga
  go(id, extra) { if (extra) Object.assign(this, extra); location.hash = '#/' + id; },
  async ensure() {
    if (this.view !== 'app') return;
    const s = this.section;
    if (s === 'overview') { await Promise.all([this.load('overview'), this.load('agencies', true), this.load('bugs', true)]); }
    else if (s === 'bugs' || s === 'logs') { await Promise.all([this.load('bugs'), this.load('logs')]); }
    else await this.load(s);
  },
  /** Carga una sección (una sola vez; `quiet` no muestra el error). */
  async load(key, quiet = false, force = false) {
    if (this.data[key] && !force) return;
    if (this.loading[key]) return;
    this.loading[key] = true; if (!quiet) this.errors[key] = '';
    try { this.data[key] = await api[{ bugs: 'reports' }[key] || key](['overview', 'traffic'].includes(key) ? this.days : undefined); }
    catch (e) { this.errors[key] = this.missingFeature(e, MIGRATION) || 'No se pudo cargar: ' + this.msg(e); }
    this.loading[key] = false;
  },
  async reload() { const s = this.section; const keys = s === 'overview' ? ['overview', 'agencies', 'bugs'] : s === 'bugs' || s === 'logs' ? ['bugs', 'logs'] : [s]; await Promise.all(keys.map(k => this.load(k, false, true))); this.toast('Datos actualizados'); },
  async setDays(n) { this.days = n; this.data.overview = null; this.data.traffic = null; await this.ensure(); },
  toast(text) { this.toastMsg = text; clearTimeout(this._t); this._t = setTimeout(() => (this.toastMsg = null), 3200); },

  // ---------------------------------------------------------------- navegación
  get groups() { const g = []; for (const s of SECTIONS) { let x = g.find(y => y.name === s.group); if (!x) g.push(x = { name: s.group, items: [] }); x.items.push(s); } return g; },
  get title() { return SECTIONS.find(s => s.id === this.section)?.label || ''; },
  badge(id) { return id === 'bugs' ? (this.bugsNew || null) : null; },
  get bugsNew() { return (this.data.bugs || []).filter(r => r.status === 'new').length; },

  // ---------------------------------------------------------------- resumen
  get ov() { return this.data.overview; },
  delta(cur, prev) { const d = pctDelta(cur, prev); return d == null ? '' : (d > 0 ? '+' : '') + d + '\u00a0%'; },   // en el pie, en la misma línea que el dato
  deltaTitle(cur, prev) { const d = this.delta(cur, prev); return d && d + ' vs. período anterior'; },
  deltaTone(cur, prev) { const d = pctDelta(cur, prev); return d == null || d === 0 ? '' : d > 0 ? 'up' : 'down'; },
  get attention() { return this.ov ? attentionItems(this.ov, this.data.agencies || []) : []; },
  chart(series, kind = 'bars', unit = '') { return chartSvg(series || [], { kind, fmtDay, unit }); },
  total, ratio,
  /** Pico diario de la serie (el total ya lo da el KPI de arriba). */
  peak: series => Math.max(0, ...(series || []).map(x => Number(x.n) || 0)),
  /** «2 reportes nuevos…» → ['2', ' reportes nuevos…']: la cantidad va en negrita. */
  lead: text => { const m = /^(\d[\d.]*)(.*)$/s.exec(text || ''); return m ? [m[1], m[2]] : ['', text || '']; },
  get funnel() {
    const f = this.data.traffic?.funnel; if (!f) return [];
    return [['Visitantes sin sesión', f.visitors], ['Cuentas creadas', f.accounts], ['Email confirmado', f.confirmed], ['Agencias creadas', f.agencies]]
      .map(([label, n], i, a) => ({ label, n, pct: i ? ratio(n, a[i - 1][1]) : 100, width: a[0][1] ? Math.max(2, Math.min(100, Math.round((n / a[0][1]) * 100))) : 0 }));
  },
  statusCounts() { const c = Object.fromEntries(AGENCY_STATUS.map(s => [s[0], 0])); for (const a of this.data.agencies || []) c[agencyStatus(a)]++; return c; },

  // ---------------------------------------------------------------- agencias
  statusOf: a => agencyStatus(a), statusLabel, statusTone,
  get agencyRows() { return sortRows(filterAgencies(this.data.agencies || [], { q: this.aq, status: this.astatus }), this.asort, this.adir); },
  sortAgencies(key) { this.adir = this.asort === key && this.adir === 'desc' ? 'asc' : 'desc'; this.asort = key; },
  sortUsers(key) { this.udir = this.usort === key && this.udir === 'desc' ? 'asc' : 'desc'; this.usort = key; },
  ariaSort(cur, dir, key) { return cur === key ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'; },
  lastSeen(ts) { const d = daysSince(ts); return d == null ? 'Nunca' : d === 0 ? 'Hoy' : d === 1 ? 'Ayer' : `Hace ${d} días`; },
  async openAgency(a) {
    this.ag = null; this.agError = ''; this.agLoading = true; this.$refs.agDrawer.showModal();
    try { this.ag = await api.agency(a.id); this.noteDraft = this.ag.note?.note || ''; }
    catch (e) { this.agError = this.missingFeature(e, MIGRATION) || this.msg(e); }
    this.agLoading = false;
  },
  closeAgency() { this.$refs.agDrawer.close(); },
  get noteDirty() { return (this.noteDraft || '').trim() !== (this.ag?.note?.note || ''); },
  async saveNote() {
    if (!this.ag || this.noteBusy || !this.noteDirty) return;
    this.noteBusy = true;
    try {
      const n = await api.setNote(this.ag.id, this.noteDraft); this.ag.note = n; this.noteDraft = n?.note || '';
      const row = (this.data.agencies || []).find(x => x.id === this.ag.id); if (row) row.has_note = !!n;
      this.toast(n ? 'Nota guardada' : 'Nota borrada');
    } catch (e) { this.toast(this.msg(e)); }
    this.noteBusy = false;
  },
  agencyBugs(a) { this.closeAgency(); this.bq = a.name; this.bstatus = 'all'; this.go('bugs'); },
  exportAgencies() {
    const rows = this.agencyRows;
    downloadFile(`growthfy-agencias-${stamp()}.csv`, toCsv(rows, [['name', 'Agencia'], ['owner_name', 'Dueño/a'], ['owner_email', 'Email'], ['created_at', 'Alta', r => r.created_at?.slice(0, 10)],
      ['status', 'Estado', r => statusLabel(agencyStatus(r))], ['members', 'Personas'], ['clients', 'Clientes'], ['projects', 'Proyectos activos'], ['invoices', 'Facturas'], ['time_entries', 'Horas cargadas (registros)'],
      ['last_login_at', 'Último ingreso', r => r.last_login_at?.slice(0, 10)], ['open_bugs', 'Reportes abiertos']]));
    this.toast(`${rows.length} agencias exportadas`);
  },

  // ---------------------------------------------------------------- usuarios
  get userRows() { return sortRows(filterUsers(this.data.users || [], { q: this.uq, kind: this.ukind }), this.usort, this.udir); },
  userCount(kind) { return filterUsers(this.data.users || [], { kind }).length; },
  exportUsers() {
    const rows = this.userRows;
    downloadFile(`growthfy-usuarios-${stamp()}.csv`, toCsv(rows, [['email', 'Email'], ['name', 'Nombre'], ['tenant_name', 'Agencia'], ['role', 'Rol'], ['created_at', 'Alta', r => r.created_at?.slice(0, 10)],
      ['last_sign_in_at', 'Último ingreso', r => r.last_sign_in_at?.slice(0, 10)], ['confirmed', 'Email confirmado', r => (r.confirmed ? 'sí' : 'no')]]));
    this.toast(`${rows.length} usuarios exportados`);
  },
  async copyEmails() {
    const list = this.userRows.map(u => u.email).filter(Boolean).join(', ');
    try { await navigator.clipboard.writeText(list); this.toast(`${this.userRows.length} correos copiados`); } catch (_) { this.toast('No se pudo copiar'); }
  },

  // ---------------------------------------------------------------- visitas
  get tr() { return this.data.traffic; },
  pageName(p) { return p === '(inicio)' ? 'Ingreso (login y alta)' : p; },

  // ---------------------------------------------------------------- reportes
  statusText(s) { return (STATUSES.find(x => x[0] === s) || [s, s])[1]; },
  statusClass(s) { return { new: 'warn', in_progress: 'info', resolved: 'ok', discarded: 'muted' }[s] || ''; },
  get reportRows() {
    const q = this.bq.trim().toLowerCase(), rs = this.data.bugs || [];
    return rs.filter(r => (this.bstatus === 'all' || (this.bstatus === 'open' ? ['new', 'in_progress'].includes(r.status) : r.status === this.bstatus))
      && (!q || [r.message, r.reporter_name, r.reporter_email, r.tenant_name, r.page, r.dev_note].some(v => (v || '').toLowerCase().includes(q))));
  },
  openReport(r) { this.rep = r; this.repEdit = { status: r.status, note: r.dev_note || '' }; this.repError = ''; this.$refs.repDrawer.showModal(); },
  closeReport() { this.$refs.repDrawer.close(); },
  get repDirty() { return this.rep && (this.repEdit.status !== this.rep.status || (this.repEdit.note || '').trim() !== (this.rep.dev_note || '')); },
  async saveReport(statusOverride) {
    if (!this.rep || this.busy) return;
    if (statusOverride) this.repEdit.status = statusOverride;
    if (!this.repDirty) return;
    this.busy = true; this.repError = '';
    try {
      const row = await api.updateReport(this.rep.id, this.repEdit.status, this.repEdit.note.trim());
      const i = this.data.bugs.findIndex(x => x.id === row.id); if (i >= 0) this.data.bugs.splice(i, 1, row);
      this.rep = row; this.repEdit = { status: row.status, note: row.dev_note || '' }; this.toast('Reporte actualizado');
      this.data.overview = null;
    } catch (e) { this.repError = this.missingFeature(e, MIGRATION) || this.msg(e); }
    this.busy = false;
  },
  errorsOf(r) { return Array.isArray(r?.context?.errors) ? r.context.errors : []; },
  json: prettyJson,
  async copyReport(r) {
    const txt = reportText(r);
    try { await navigator.clipboard.writeText(txt); this.toast('Reporte copiado'); } catch (_) { this.toast('No se pudo copiar'); }
  },

  // ---------------------------------------------------------------- logs
  get logRows() {
    const q = this.lq.trim().toLowerCase();
    return (this.data.logs || []).filter(l => (this.llevel === 'all' || l.level === this.llevel) && (!q || [l.message, l.source, l.page, l.user_name, l.tenant_name].some(v => (v || '').toLowerCase().includes(q))));
  },
  levelClass: l => ({ error: 'bad', warn: 'warn', info: '' })[l] || '',
  toggleLog(l) { this.openLog = this.openLog === l.id ? null : l.id; },
  async clearLogs(days) {
    if (!confirm(days ? `¿Borrar los logs de hace más de ${days} días?` : '¿Borrar TODOS los logs? No se puede deshacer.')) return;
    this.busy = true;
    try {
      const n = await api.clearLogs(days ? new Date(Date.now() - days * 864e5).toISOString() : null);
      this.toast(n ? this.plural(n, 'log borrado', 'logs borrados') : 'No había logs para borrar'); this.data.logs = await api.logs();
    } catch (e) { this.toast(this.missingFeature(e, MIGRATION) || this.msg(e)); }
    this.busy = false;
  },
  when(ts) { return ts ? new Date(ts).toLocaleString(cfg.LOCALE || 'es-AR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''; },
  fullDate(ts) { return ts ? new Date(ts).toLocaleDateString(cfg.LOCALE || 'es-AR', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'; },

  // ---------------------------------------------------------------- administradores
  async addAdmin() {
    this.adminError = ''; if (!this.newAdmin.trim()) return;
    this.busy = true;
    try { await api.addAdmin(this.newAdmin); this.newAdmin = ''; this.data.admins = await api.admins(); this.toast('Administrador agregado'); }
    catch (e) { this.adminError = this.missingFeature(e, MIGRATION) || this.msg(e); }
    this.busy = false;
  },
  async removeAdmin(a) {
    if (!confirm(`¿Sacar el acceso al backoffice de ${a.email}?`)) return;
    this.busy = true; this.adminError = '';
    try { await api.removeAdmin(a.email); this.data.admins = await api.admins(); this.toast('Acceso quitado'); }
    catch (e) { this.adminError = this.missingFeature(e, MIGRATION) || this.msg(e); }
    this.busy = false;
  },
}));

Alpine.start();
startMotion();
