// Módulo Gastos: freelancers, herramientas, pauta y otros gastos, por mes. Los gastos pagados por cuenta del cliente (`pass_through` en la base:
// pauta u otro gasto que la agencia paga y le corresponde al cliente) no cuentan como costo ni ingreso de la agencia; los re-facturables aparecen en Facturación → «Por facturar».
// Contrato: docs/DATA-MODEL.md → expense, fx_rate.
import { cfg, demo, db, check, helpers, register, instanceOf, LABELS, CURRENCIES, guardDialog, closeGuarded, focusFirstError } from '../core.js';
import { table, requirePerm, delay, fail, demoSettings } from '../demo/db.js';
import * as A from '../data/agency.js';

const app = () => Alpine.store('app');
const VIEW = 'gastos:view', MANAGE = 'gastos:manage';
const NO_PERM = 'No tenés permiso para cargar gastos.';
const LOCKED = 'Este gasto está en una factura: no se puede editar ni eliminar.';
const base = () => cfg.CURRENCY || 'ARS';
const changed = () => window.dispatchEvent(new CustomEvent('gf:data-changed', { detail: { table: 'expense', source: 'expenses' } }));

// ---------------------------------------------------------------- funciones puras (tests/billing.test.mjs)
/** Importe escrito por una persona → centavos («9.000» = nueve mil, «1.234,5», «1234.5»). null si no se entiende. */
export function readMoney(v) {
  if (typeof v === 'number') return A.toCents(v);
  const s = String(v ?? '').trim().replace(/[^\d,.-]/g, '');
  if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) return A.toCents(s.replace(/\./g, ''));
  return A.toCents(s);
}
/** Validación de un gasto por campo (los mismos textos en la demo y en la pantalla): { kind, description, date, amount, currency, fx, project, client }. */
export function expenseFieldErrors(x, { projects = [], baseCurrency = 'ARS' } = {}) {
  const e = {};
  if (!LABELS.expenseKind[x.kind]) e.kind = 'Elegí el tipo de gasto.';
  const d = String(x.description || '').trim();
  if (d.length < 2) e.description = 'Escribí qué se pagó (al menos 2 caracteres).';
  else if (d.length > 200) e.description = 'La descripción es demasiado larga (máximo 200 caracteres).';
  if (!x.date) e.date = 'Elegí la fecha del gasto.';
  if (x.amount_cents == null || x.amount_cents === '') e.amount = 'Revisá el importe: escribilo con números (p. ej. 1.234,56).';
  else if (!(Number(x.amount_cents) > 0)) e.amount = 'El importe tiene que ser mayor a cero.';
  if (!/^[A-Z]{3}$/.test(x.currency || '')) e.currency = 'Elegí la moneda.';
  if (x.currency !== baseCurrency && !(Number(x.fx_rate) > 0)) e.fx = `Falta el tipo de cambio de ${x.currency} para esa fecha: cargalo a mano.`;
  if (x.project_id) {
    const p = projects.find(p => p.id === x.project_id);
    if (!p) e.project = 'El proyecto elegido ya no existe.';
    else if (x.client_id && p.client_id !== x.client_id) e.project = 'El proyecto no es de ese cliente.';
  }
  if (x.pass_through && !x.client_id) e.client = 'Un gasto pagado por cuenta del cliente necesita un cliente: elegí cuál.';
  else if (x.rebillable && !x.client_id) e.client = 'Para re-facturarlo, elegí a qué cliente.';
  return e;
}
/** Validación de un gasto. Devuelve el primer mensaje o ''. */
export const expenseError = (x, opts) => Object.values(expenseFieldErrors(x, opts))[0] || '';
/**
 * Totales de una lista de gastos: por moneda (sin mezclar) y convertidos a `to` con las cotizaciones del día de cada gasto.
 * Devuelve { byCurrency: [{ currency, cents }], converted, agency, passThrough, missing: [monedas sin cotización] }.
 */
export function expenseTotals(list, to, { rates = [], base = 'ARS' } = {}) {
  const m = new Map(); let converted = 0, agency = 0, passThrough = 0; const missing = new Set();
  for (const x of list) {
    const c = Number(x.amount_cents) || 0;
    m.set(x.currency, (m.get(x.currency) || 0) + c);
    const v = A.convert(c, x.currency, to, { rates, date: x.date, base });
    if (v == null) { missing.add(x.currency); continue; }
    converted += v; if (x.pass_through) passThrough += v; else agency += v;
  }
  const byCurrency = [...m].map(([currency, cents]) => ({ currency, cents })).sort((a, b) => b.cents - a.cents);
  return { byCurrency, converted, agency, passThrough, missing: [...missing] };
}

// ---------------------------------------------------------------- acceso a datos
const tid = () => app().tenant.id;
const COLS = ['client_id', 'project_id', 'kind', 'description', 'supplier', 'date', 'amount_cents', 'currency', 'fx_rate', 'pass_through', 'rebillable'];
const pick = x => Object.fromEntries(COLS.map(k => [k, x[k] ?? null]));

const realApi = {
  async load() {
    const t = tid(), q = (name, cols = '*') => db.from(name).select(cols).eq('tenant_id', t);
    const [expenses, clients, projects, rates, invoices] = await Promise.all([
      q('expense').order('date', { ascending: false }),
      q('client', 'id, name, is_internal, archived_at').order('name'),
      q('project', 'id, client_id, name, kind, status, archived_at').order('name'),
      q('fx_rate', 'currency, on_date, rate').order('on_date'),
      app().has('facturacion:view') ? q('invoice', 'id, number, status') : Promise.resolve({ data: [], error: null }),
    ]).then(r => r.map(check));
    return { expenses, clients, projects, rates, invoices };
  },
  async save(x) {
    const t = tid(), v = pick(x);
    if (x.id) return check(await db.from('expense').update(v).eq('tenant_id', t).eq('id', x.id).is('invoice_id', null).select().single());
    return check(await db.from('expense').insert({ ...v, tenant_id: t }).select().single());
  },
  async remove(id) { check(await db.from('expense').delete().eq('tenant_id', tid()).eq('id', id).is('invoice_id', null).select('id').single()); },
};

const demoApi = {
  async load() {
    await delay();
    return { expenses: table('expense').list(), clients: table('client').list(), projects: table('project').list(), rates: table('fx_rate').list(),
      invoices: table('invoice').list().map(i => ({ id: i.id, number: i.number, status: i.status })) };
  },
  async save(x) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const err = expenseError(x, { projects: table('project').rows(), baseCurrency: demoSettings().currency }); if (err) fail(err);
    const v = { ...pick(x), description: x.description.trim(), supplier: x.supplier?.trim() || null, fx_rate: x.currency === demoSettings().currency ? 1 : Number(x.fx_rate) };
    if (x.id) {
      const cur = table('expense').get(x.id); if (!cur) fail('No existe o no tenés acceso.', 'P0002');
      if (cur.invoice_id) fail(LOCKED);
      return table('expense').update(x.id, v);
    }
    return table('expense').insert({ ...v, invoice_id: null });
  },
  async remove(id) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const cur = table('expense').get(id); if (!cur) fail('No existe o no tenés acceso.', 'P0002');
    if (cur.invoice_id) fail(LOCKED);
    table('expense').remove(id);
  },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
const PASS = [{ key: '', label: 'Todos' }, { key: 'agency', label: 'De la agencia' }, { key: 'pass', label: 'Por cuenta del cliente' }];
/** Un único texto para la marca «pagado por cuenta del cliente» (checkbox, ayuda y página). */
const PASS_HELP = 'Lo pagó la agencia por cuenta del cliente: no cuenta como costo ni ingreso. Marcá «Se le re-factura» si se lo vas a cobrar.';
const fxText = r => (r == null ? '' : String(r).replace('.', ','));

function expensesPage() {
  return {
    ...helpers, cfg, LABELS, CURRENCIES, PASS, PASS_HELP,
    loaded: false, loading: false, loadError: '', busy: false, gen: 0, loadPromise: null,
    expenses: [], clients: [], projects: [], rates: [], invoices: [],
    month: '', q: '', fKind: '', fClient: '', fProject: '', fPass: '', showFilters: false,
    draft: null, snap: '', tried: false, error: '', toDelete: null,

    init() {
      this.month = app().today.slice(0, 7);
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'expenses' && app().has(VIEW) && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => { this.loaded = false; this.expenses = []; this.$refs.drawer?.open && this.$refs.drawer.close(); maybeLoad(); });
      window.addEventListener('gf:data-changed', e => {
        if (e.detail?.source === 'expenses') return;
        if (['expense', 'invoice', 'invoice_line', 'client', 'project', 'fx_rate', 'tenant_settings'].includes(e.detail?.table)) { this.loaded = false; maybeLoad(); }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'expenses' && this.loaded) this.load(); });   // refresco automático del shell
      maybeLoad();
    },

    readAmount: readMoney,
    /** Símbolo de la moneda para etiquetas («$», «US$»); nunca el código pelado. */
    curLabel(c) { return { ARS: '$', USD: 'US$', EUR: '€' }[c] || c; },
    get canView() { return app().has(VIEW); },
    get canManage() { return app().has(MANAGE); },
    get reportCur() { return cfg.REPORT_CURRENCY || base(); },

    async load() {
      const gen = ++this.gen;
      this.loaded = true; this.loading = true; this.loadError = '';
      this.loadPromise = (async () => {
        try { const d = await api().load(); if (gen === this.gen) Object.assign(this, d); }
        catch (e) { if (gen === this.gen) this.loadError = 'No se pudieron cargar los gastos: ' + this.msg(e); }
        if (gen === this.gen) this.loading = false;
      })();
      return this.loadPromise;
    },
    async ready() { if (!this.loaded) this.load(); await this.loadPromise; },

    // ---- lectura
    client(id) { return this.clients.find(c => c.id === id); },
    project(id) { return this.projects.find(p => p.id === id); },
    invoice(id) { return this.invoices.find(i => i.id === id); },
    whereText(x) { return [this.client(x.client_id)?.name, this.project(x.project_id)?.name].filter(Boolean).join(' · '); },
    invoiceText(x) {
      const inv = this.invoice(x.invoice_id);
      if (!inv) return 'Re-facturado';
      return inv.number != null ? 'Re-facturado #' + String(inv.number).padStart(4, '0') : 'En un borrador';
    },
    get clientOptions() { return this.clients.filter(c => !c.archived_at); },
    get filterProjects() { return this.projects.filter(p => !this.fClient || p.client_id === this.fClient); },
    get monthLabel() { if (!this.month) return 'Todos los meses'; const s = new Intl.DateTimeFormat('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(A.dayNum(this.month + '-01') * 864e5).replace(' de ', ' '); return s[0].toUpperCase() + s.slice(1); },
    get monthOptions() {
      const cur = app().today.slice(0, 7), set = new Set(this.expenses.map(x => String(x.date).slice(0, 7)));
      for (let i = 0; i < 12; i++) set.add(A.addMonths(cur + '-01', -i).slice(0, 7));
      if (this.month) set.add(this.month);
      const fmt = new Intl.DateTimeFormat('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      return [...set].sort().reverse().map(m => { const t = fmt.format(A.dayNum(m + '-01') * 864e5).replace(' de ', ' '); return { key: m, label: t[0].toUpperCase() + t.slice(1) }; });
    },
    get prevMonthCount() { if (!this.month) return 0; const p = A.addMonths(this.month + '-01', -1).slice(0, 7); return this.expenses.filter(x => String(x.date).slice(0, 7) === p).length; },
    shiftMonth(n) { this.month = A.addMonths((this.month || app().today.slice(0, 7)) + '-01', n).slice(0, 7); },
    get inMonth() { return this.expenses.filter(x => !this.month || String(x.date).slice(0, 7) === this.month); },
    get shown() {
      const q = this.q.trim().toLowerCase();
      return this.inMonth.filter(x => {
        if (this.fKind && x.kind !== this.fKind) return false;
        if (this.fClient && x.client_id !== this.fClient) return false;
        if (this.fProject && x.project_id !== this.fProject) return false;
        if (this.fPass === 'pass' && !x.pass_through) return false;
        if (this.fPass === 'agency' && x.pass_through) return false;
        return !q || [x.description, x.supplier, this.whereText(x), this.lbl('expenseKind', x.kind)].join(' ').toLowerCase().includes(q);
      }).sort((a, b) => b.date.localeCompare(a.date) || String(b.created_at).localeCompare(String(a.created_at)));
    },
    get totals() { return expenseTotals(this.shown, this.reportCur, { rates: this.rates, base: base() }); },
    get filterCount() { return [this.fKind, this.fClient, this.fProject, this.fPass].filter(Boolean).length; },
    get kindChoices() { return [{ id: '', label: 'Todos los tipos' }, ...Object.entries(LABELS.expenseKind).map(([id, label]) => ({ id, label }))]; },
    get clientChoices() { return [{ id: '', label: 'Todos los clientes' }, ...this.clientOptions.map(c => ({ id: c.id, label: c.name }))]; },
    get projectChoices() { return [{ id: '', label: 'Todos los proyectos' }, ...this.filterProjects.map(p => ({ id: p.id, label: p.name }))]; },
    get filtersActive() { return !!(this.q || this.filterCount); },
    clearFilters() { this.q = ''; this.fKind = ''; this.fClient = ''; this.fProject = ''; this.fPass = ''; },
    onFilterClient() { if (this.fProject && this.project(this.fProject)?.client_id !== this.fClient) this.fProject = ''; },

    // ---- edición
    get locked() { return !!this.draft?.invoice_id; },
    get dirty() { return !!this.draft && JSON.stringify(this.draft) !== this.snap; },
    get lockInvoice() { return this.invoice(this.draft?.invoice_id); },
    /** Texto del aviso de un gasto que ya está en una factura (borrador o emitida). */
    get lockText() {
      const inv = this.lockInvoice, who = this.client(this.draft?.client_id)?.name;
      if (!inv) return 'Este gasto ya está en una factura: no se puede editar ni eliminar.';
      if (inv.number == null) return `Este gasto está en el borrador de factura${who ? ' de ' + who : ''}: para editarlo, sacalo de ese borrador.`;
      return `Ya se re-facturó en la #${String(inv.number).padStart(4, '0')}: no se puede editar ni eliminar. Si hay que corregirlo, anulá esa factura primero.`;
    },
    get lockButton() { const inv = this.lockInvoice; return !inv ? 'Ver la factura' : inv.number == null ? 'Ver el borrador' : 'Ver factura #' + String(inv.number).padStart(4, '0'); },
    /** Errores por campo (se recalculan mientras se escribe, una vez que se intentó guardar). */
    get errs() { return this.tried && this.draft && this.editable ? expenseFieldErrors(this.toRow(), { projects: this.projects, baseCurrency: base() }) : {}; },
    get errCount() { return Object.keys(this.errs).length; },
    get errSummary() { const v = Object.values(this.errs); return v[0] + (v.length > 1 ? ` (y ${v.length - 1} más para revisar)` : ''); },
    showError() { focusFirstError(this.$refs.drawer); },
    async closeDrawer() { return closeGuarded(this.$refs.drawer); },
    openDrawer() { const d = this.$refs.drawer; guardDialog(d, () => this.dirty && this.editable); this.snap = JSON.stringify(this.draft); this.tried = false; this.error = ''; d.showModal(); },
    get editable() { return this.canManage && !this.locked; },
    get draftProjects() { return this.projects.filter(p => p.client_id === this.draft?.client_id && (!p.archived_at || p.id === this.draft?.project_id)); },
    get draftIsFx() { return !!this.draft && this.draft.currency !== base(); },
    get draftConverted() {
      if (!this.draftIsFx) return null;
      const c = readMoney(this.draft.amount), r = Number(String(this.draft.fx).replace(',', '.'));
      return c != null && r > 0 ? Math.round(c * r) : null;
    },
    async openCreate({ client_id = '', project_id = '' } = {}) {
      await this.ready();
      if (!this.canManage) { app().toast('error', NO_PERM, 'Pedile a quien administra la agencia el permiso de gastos.'); return; }
      const p = project_id ? this.project(project_id) : null;
      const date = app().today;
      this.draft = { id: null, kind: 'freelancer', description: '', supplier: '', date, amount: '', currency: base(), fx: '1', fxTouched: false,
        client_id: client_id || p?.client_id || '', project_id: p?.id || '', pass_through: false, rebillable: false, invoice_id: null, kindTouched: false };
      this.openDrawer();
      this.$nextTick(() => document.getElementById('exp-desc')?.focus());
    },
    openExpense(x) {
      this.draft = { id: x.id, kind: x.kind, description: x.description, supplier: x.supplier || '', date: x.date,
        amount: ((Number(x.amount_cents) || 0) / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), currency: x.currency,
        fx: fxText(x.fx_rate), fxTouched: true, client_id: x.client_id || '', project_id: x.project_id || '', pass_through: !!x.pass_through, rebillable: !!x.rebillable,
        invoice_id: x.invoice_id || null, kindTouched: true };
      this.openDrawer();
    },
    setKind(k) {
      const d = this.draft; d.kind = k;
      // La pauta suele pagarse por cuenta del cliente: se propone pass-through y re-facturable (se puede destildar).
      if (!d.id && !d.kindTouched) { d.pass_through = k === 'ad_spend'; d.rebillable = k === 'ad_spend'; }
    },
    refreshFx() {
      const d = this.draft; if (d.fxTouched) return;
      d.fx = d.currency === base() ? '1' : fxText(A.rateOn(this.rates, d.currency, d.date, base()));
    },
    onClient(id) { const d = this.draft; d.client_id = id; if (d.project_id && this.project(d.project_id)?.client_id !== id) d.project_id = ''; if (!id) { d.pass_through = false; d.rebillable = false; } },
    toRow() {
      const d = this.draft;
      return { id: d.id, kind: d.kind, description: d.description.trim(), supplier: d.supplier.trim() || null, date: d.date, amount_cents: readMoney(d.amount), currency: d.currency,
        fx_rate: d.currency === base() ? 1 : Number(String(d.fx).replace(',', '.')), client_id: d.client_id || null, project_id: d.project_id || null,
        pass_through: d.pass_through, rebillable: d.rebillable };
    },
    explain(e) {
      if (e?.code === '42501' || /row-level security|permission denied/i.test(e?.message || '')) return NO_PERM;
      if (e?.code === 'PGRST116' && this.draft?.id) return LOCKED;
      return this.msg(e);
    },
    async save() {
      if (!this.editable || this.busy) return;
      const row = this.toRow();
      this.tried = true; this.error = '';
      if (this.errCount) { this.$nextTick(() => this.showError()); return; }
      this.busy = true;
      try {
        await api().save(row);
        this.snap = JSON.stringify(this.draft); this.$refs.drawer.close(); changed();
        app().toast('success', row.id ? 'Gasto actualizado' : 'Gasto cargado', `${row.description} · ${this.fmtCents(row.amount_cents, row.currency)}`);
        if (String(row.date).slice(0, 7) !== this.month && this.month) this.month = row.date.slice(0, 7);
        await this.load();
      } catch (e) { this.error = this.explain(e); app().toast('error', 'No se pudo guardar el gasto', this.error); }
      this.busy = false;
    },
    askDelete() { this.toDelete = this.draft; this.$refs.confirm.showModal(); },
    async confirmDelete() {
      this.busy = true;
      try {
        await api().remove(this.toDelete.id);
        this.$refs.confirm.close(); this.snap = JSON.stringify(this.draft); this.$refs.drawer.close(); changed(); app().toast('success', 'Gasto eliminado', this.toDelete.description); await this.load();
      } catch (e) { this.$refs.confirm.close(); this.error = this.explain(e); app().toast('error', 'No se pudo eliminar el gasto', this.error); }
      this.busy = false;
    },
    async goInvoice(x) {
      if (!x.invoice_id || !app().has('facturacion:view')) return;
      if (await app().go('invoices')) instanceOf('invoices')?.openInvoice(x.invoice_id);
    },

    // ---- atajos, búsqueda y comandos
    onKey(e) {
      if (app().page !== 'expenses' || !this.canView) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.$refs.drawer.open) { e.preventDefault(); this.save(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]') || e.target.closest('input, textarea, select, [contenteditable]')) return;
      if (e.key === '/') { e.preventDefault(); this.$refs.search?.focus(); }
      else if (e.key.toLowerCase() === 'c' && this.canManage) { e.preventDefault(); this.openCreate(); }
      else if (e.key === '[') this.shiftMonth(-1);
      else if (e.key === ']') this.shiftMonth(1);
    },
    search(q) {
      if (!q || !this.canView) return [];
      return this.expenses.filter(x => [x.description, x.supplier].join(' ').toLowerCase().includes(q)).slice(0, 7)
        .map(x => ({ label: x.description, sub: `${this.fmtShort(x.date, true)} · ${this.fmtCents(x.amount_cents, x.currency)}`, icon: 'wallet',
          run: async () => { if (await app().go('expenses')) { this.month = x.date.slice(0, 7); this.openExpense(x); } } }));
    },
    commands() { return this.canManage ? [{ label: 'Cargar un gasto', icon: 'wallet', run: async () => { if (await app().go('expenses')) this.openCreate(); } }] : []; },
  };
}

register({
  id: 'expenses', path: 'gastos', label: 'Gastos', icon: 'wallet', group: 'Finanzas', order: 70,
  permission: ['gastos:view'], template: '/views/expenses.html', component: expensesPage,
  search: q => instanceOf('expenses')?.search(q) || [], commands: () => instanceOf('expenses')?.commands() || [],
});
