// Consola de desarrollo: reportes de error de los usuarios y logs de la app, de TODAS las empresas.
// Solo aparece para las cuentas de app_developer (migración 20261102000100_dev_console.sql). La base lo vuelve a validar:
// la RLS de bug_report y app_log solo deja leer a is_app_developer(), y los cambios pasan por funciones que lo verifican.
import { demo, db, check, helpers, register, guardDialog, closeGuarded } from '../core.js';
import { delay, clone } from '../demo/db.js';

const app = () => Alpine.store('app');
const MIGRATION = '20261102000100_dev_console.sql';
const LIMIT = 300;
export const STATUSES = [['new', 'Nuevo'], ['in_progress', 'En curso'], ['resolved', 'Resuelto'], ['discarded', 'Descartado']];
const LEVELS = { error: 'Error', warn: 'Aviso', info: 'Info' };

const realApi = {
  async reports() { return check(await db.from('bug_report').select('*').order('created_at', { ascending: false }).limit(LIMIT)); },
  async logs() { return check(await db.from('app_log').select('*').order('created_at', { ascending: false }).limit(LIMIT)); },
  async update(id, status, note) { return check(await db.rpc('dev_update_bug_report', { p_id: id, p_status: status, p_note: note || null })); },
  async clearLogs(before) { return check(await db.rpc('dev_clear_logs', { p_before: before })); },
};

// ---- demo en memoria
const ago = m => new Date(Date.now() - m * 60_000).toISOString();
let dm = null;
const demoState = () => dm ||= {
  reports: [
    { id: 'b1', created_at: ago(14), updated_at: ago(14), reporter_name: 'Martina Cosa', reporter_email: 'martina@impulso.digital', tenant_name: 'Impulso Digital', page: 'invoices', status: 'new', dev_note: null,
      message: 'Quise registrar el cobro de la factura de TechNova y me salió «No se pudo guardar». Lo intenté dos veces.',
      context: { url: '/#/facturacion', module: 'Facturación', role: 'Administración y finanzas', ua: 'Mozilla/5.0 (Android 14) Chrome/141', viewport: '412×915', online: true,
        errors: [{ at: ago(15), level: 'warn', source: 'toast', message: 'No se pudo guardar: el cobro supera el saldo de la factura', page: 'invoices' }] } },
    { id: 'b2', created_at: ago(60 * 26), updated_at: ago(60 * 3), reporter_name: 'Valentina Ruiz', reporter_email: 'valentina@impulso.digital', tenant_name: 'Impulso Digital', page: 'proposals', status: 'in_progress',
      dev_note: 'Se reproduce con propuestas de más de 12 ítems.', message: 'El PDF de la propuesta de Paid acquisition sale cortado en la segunda página.', context: { url: '/#/propuestas', module: 'Propuestas', viewport: '1440×900', errors: [] } },
    { id: 'b3', created_at: ago(60 * 24 * 5), updated_at: ago(60 * 24 * 4), reporter_name: 'Diego Sosa', reporter_email: 'diego@otra-agencia.com', tenant_name: 'Otra Agencia SRL', page: 'time', status: 'resolved',
      dev_note: 'Arreglado: el filtro «Mis horas» no se limpiaba al cambiar de persona.', message: 'En Horas no me aparecen las mías.', context: { url: '/#/horas', errors: [] } },
  ],
  logs: [
    { id: 5, created_at: ago(15), level: 'warn', source: 'toast', message: 'No se pudo guardar: el cobro supera el saldo de la factura', page: 'invoices', user_name: 'Martina Cosa', tenant_name: 'Impulso Digital', detail: { url: '/#/facturacion' } },
    { id: 4, created_at: ago(42), level: 'error', source: 'js', message: "TypeError: Cannot read properties of undefined (reading 'name')", page: 'proposals', user_name: 'Valentina Ruiz', tenant_name: 'Impulso Digital',
      detail: { file: '/js/modules/proposals.js', line: 211, col: 34, stack: "TypeError: Cannot read properties of undefined (reading 'name')\n    at proposalPage.pdfRows (proposals.js:211:34)" } },
    { id: 3, created_at: ago(60 * 3), level: 'error', source: 'promise', message: 'Failed to fetch', page: 'time', user_name: 'Diego Sosa', tenant_name: 'Otra Agencia SRL', detail: { code: null } },
    { id: 2, created_at: ago(60 * 30), level: 'warn', source: 'resource', message: 'No cargó https://example.com/logo.png', page: 'agency', user_name: 'Sofía Ibarra', tenant_name: 'Impulso Digital', detail: {} },
    { id: 1, created_at: ago(60 * 50), level: 'info', source: 'js', message: 'Sesión renovada', page: '', user_name: 'Sofía Ibarra', tenant_name: 'Impulso Digital', detail: {} },
  ],
};
const demoApi = {
  async reports() { await delay(200); return clone(demoState().reports); },
  async logs() { await delay(150); return clone(demoState().logs); },
  async update(id, status, note) {
    await delay(); const r = demoState().reports.find(x => x.id === id); if (!r) throw new Error('El reporte no existe');
    Object.assign(r, { status, dev_note: (note || '').trim() || null, updated_at: new Date().toISOString() }); return clone(r);
  },
  async clearLogs(before) {
    await delay(); const s = demoState(), keep = s.logs.filter(l => before && l.created_at >= before); const n = s.logs.length - keep.length; s.logs = keep; return n;
  },
};
const api = () => demo ? demoApi : realApi;

function devPage() {
  return {
    ...helpers, STATUSES, LEVELS,
    tab: 'reports', loaded: false, loading: false, error: '', busy: false,
    reports: [], logs: [], status: 'open', q: '', level: 'all', open: null,
    cur: null, edit: { status: 'new', note: '' }, editError: '',

    init() {
      // se carga apenas entra un desarrollador (no solo al abrir la consola) para mostrar en el menú cuántos reportes nuevos hay
      const maybeLoad = () => { if (app().view === 'app' && app().isDev && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad); this.$watch('$store.app.isDev', maybeLoad);
      window.addEventListener('gf:context', () => { this.loaded = false; this.reports = []; this.logs = []; Alpine.store('counts').devNew = null; maybeLoad(); });
      window.addEventListener('gf:bug-reported', () => { if (app().isDev) { this.loaded = false; maybeLoad(); } });
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'dev' && this.loaded) this.load(); });   // refresco automático del shell
      maybeLoad();
    },
    async load() {
      this.loaded = true; this.loading = true; this.error = '';
      try {
        const [r, l] = await Promise.all([api().reports(), api().logs()]);
        this.reports = r; this.logs = l; this.syncBadge();
      } catch (e) { this.error = this.missingFeature(e, MIGRATION) || 'No se pudo cargar la consola: ' + this.msg(e); }
      this.loading = false;
    },
    syncBadge() { const n = this.reports.filter(r => r.status === 'new').length; Alpine.store('counts').devNew = n || null; },

    // ---- métricas
    get stats() {
      const day = Date.now() - 864e5, by = s => this.reports.filter(r => r.status === s).length;
      return { new: by('new'), in_progress: by('in_progress'), resolved: by('resolved'),
        errors24: this.logs.filter(l => l.level === 'error' && new Date(l.created_at) > day).length,
        users24: new Set(this.logs.filter(l => new Date(l.created_at) > day).map(l => l.auth_user_id || l.user_name)).size };
    },

    // ---- reportes
    statusLabel(s) { return (STATUSES.find(x => x[0] === s) || [s, s])[1]; },
    statusClass(s) { return { new: 'warn', in_progress: '', resolved: 'ok', discarded: 'muted' }[s] || ''; },
    get filteredReports() {
      const q = this.q.trim().toLowerCase();
      return this.reports.filter(r => (this.status === 'all' || (this.status === 'open' ? ['new', 'in_progress'].includes(r.status) : r.status === this.status))
        && (!q || [r.message, r.reporter_name, r.reporter_email, r.tenant_name, r.page, r.dev_note].some(v => (v || '').toLowerCase().includes(q))));
    },
    openReport(r) {
      this.cur = r; this.edit = { status: r.status, note: r.dev_note || '' }; this.editError = '';
      guardDialog(this.$refs.drawer, () => this.editDirty); this.$refs.drawer.showModal();
    },
    closeReport() { return closeGuarded(this.$refs.drawer); },
    get editDirty() { return this.cur && (this.edit.status !== this.cur.status || (this.edit.note || '').trim() !== (this.cur.dev_note || '')); },
    async saveReport() {
      if (!this.cur || this.busy || !this.editDirty) return;
      this.busy = true; this.editError = '';
      try {
        const row = await api().update(this.cur.id, this.edit.status, this.edit.note.trim());
        const i = this.reports.findIndex(x => x.id === row.id); if (i >= 0) this.reports.splice(i, 1, row);
        this.cur = row; this.edit = { status: row.status, note: row.dev_note || '' }; this.syncBadge();
        app().toast('success', 'Reporte actualizado', this.statusLabel(row.status));
      } catch (e) { this.editError = this.missingFeature(e, MIGRATION) || this.msg(e); app().toast('error', 'No se pudo actualizar el reporte', this.editError); }
      this.busy = false;
    },
    async quickStatus(r, status) { this.cur = r; this.edit = { status, note: r.dev_note || '' }; await this.saveReport(); },
    errorsOf(r) { return Array.isArray(r?.context?.errors) ? r.context.errors : []; },
    contextRest(r) { const { errors, ...rest } = r?.context || {}; return rest; },
    json(v) { try { return JSON.stringify(v, null, 2); } catch (_) { return String(v); } },
    copyReport(r) {
      const txt = `Reporte ${r.id}\n${r.reporter_name || ''} <${r.reporter_email || ''}> · ${r.tenant_name || 'sin empresa'}\n${new Date(r.created_at).toLocaleString()}\n\n${r.message}\n\nContexto:\n${this.json(r.context)}`;
      navigator.clipboard?.writeText(txt).then(() => app().toast('success', 'Copiado', 'El reporte quedó en el portapapeles.'), () => app().toast('error', 'No se pudo copiar'));
    },

    // ---- logs
    get filteredLogs() {
      const q = this.q.trim().toLowerCase();
      return this.logs.filter(l => (this.level === 'all' || l.level === this.level)
        && (!q || [l.message, l.source, l.page, l.user_name, l.tenant_name].some(v => (v || '').toLowerCase().includes(q))));
    },
    levelClass(l) { return { error: 'bad', warn: 'warn', info: '' }[l] || ''; },
    toggleLog(l) { this.open = this.open === l.id ? null : l.id; },
    async clearLogs(days) {
      const msg = days ? `¿Borrar los logs de hace más de ${days} días?` : '¿Borrar TODOS los logs? No se puede deshacer.';
      if (!confirm(msg)) return;
      this.busy = true;
      try {
        const n = await api().clearLogs(days ? new Date(Date.now() - days * 864e5).toISOString() : null);
        app().toast('success', n ? this.plural(n, 'log borrado', 'logs borrados') : 'No había logs para borrar');
        this.logs = await api().logs();
      } catch (e) { app().toast('error', 'No se pudieron borrar los logs', this.missingFeature(e, MIGRATION) || this.msg(e)); }
      this.busy = false;
    },
    when(ts) { return ts ? new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''; },
    commands() { return []; },
  };
}

register({
  id: 'dev', path: 'dev', label: 'Consola de desarrollo', icon: 'terminal', group: 'Desarrollo', order: 99, devOnly: true,
  template: '/views/dev.html', component: devPage,
  badge: () => Alpine.store('counts').devNew,
  commands: () => app().isDev ? [{ label: 'Consola de desarrollo: reportes nuevos', icon: 'bug', run: () => app().go('dev') }] : [],
});
