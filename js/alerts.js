// Store de alertas (campana). Las reglas están en js/data/alerts.js; en producción las calcula la base (current_alerts)
// y el estado por persona (leída / pospuesta) se guarda en alert_state. Se recalculan al entrar, cada minuto y cuando un
// módulo avisa que cambiaron datos (evento `gf:data-changed`).
// La campana las muestra agrupadas por cliente (js/data/alert-groups.js) y el número rojo cuenta solo las críticas sin leer.
import { app, demo, db, check, helpers, instanceOf } from './core.js';
import { computeAlerts, CATEGORIES, categoryOf } from './data/alerts.js';
import { groupAlerts, missingRefs, emptyIndex, REF_TABLES } from './data/alert-groups.js';
import { demoDb, demoMeId, demoPerms, demoToday } from './demo/db.js';

const demoState = new Map();   // event_key → { read_at, snoozed_until }
const MUTE_KEY = 'gf:alerts-muted';
// Índice para saber de qué cliente es cada alerta (fuera del store: Alpine no necesita observarlo; `refsVersion` avisa cuándo cambió).
let refIdx = emptyIndex();
/** Mismas filas en la demo y en la base: { tabla: [{ id, client_id, … }] } solo para los ids que faltan. */
const refsApi = {
  async fetch(need, tid) {
    const out = {};
    await Promise.all(Object.entries(need).filter(([, ids]) => ids.size).map(async ([k, ids]) => {
      const [table, cols] = REF_TABLES[k];
      try { out[k] = check(await db.from(table).select(cols).eq('tenant_id', tid).in('id', [...ids])) || []; } catch (_) { out[k] = []; }
    }));
    return out;
  },
};
const demoRefsApi = {
  async fetch(need) {
    const src = { project: demoDb.projects, invoice: demoDb.invoice, task: demoDb.task, deal: demoDb.deal, proposal: demoDb.proposal, content: demoDb.content_item, client: demoDb.clients };
    return Object.fromEntries(Object.entries(need).map(([k, ids]) => [k, (src[k] || []).filter(r => ids.has(r.id))]));
  },
};
/** Nombre corto de cada categoría para «Silenciar …» desde un grupo de la campana. */
const CAT_SHORT = { burn: 'consumo de horas', billing: 'facturación', contracts: 'contratos y ajustes', work: 'tareas y horas', clients: 'onboarding',
  sales: 'comercial', content: 'contenidos', capacity: 'capacidad' };

/** A qué módulo lleva cada tipo de entidad y con qué método del módulo se abre (docs/MODULES.md). También lo usan los links directos (shell.js). */
export const TARGETS = {
  project: { module: 'projects', method: 'openProject', label: 'el proyecto' },
  client: { module: 'clients', method: 'openClient', label: 'el cliente' },
  invoice: { module: 'invoices', method: 'openInvoice', label: 'la factura' },
  task: { module: 'tasks', method: 'openTask', label: 'la tarea' },
  time: { module: 'time', method: null, label: 'Horas' },
  deal: { module: 'crm', method: 'openDeal', label: 'la oportunidad' },
  proposal: { module: 'proposals', method: 'openProposal', label: 'la propuesta' },
  content: { module: 'content', method: 'openItem', label: 'el contenido' },
  capacity: { module: 'capacity', method: 'focusMember', label: 'la planificación' },
  timesheet: { module: 'time', method: 'openTimesheet', label: 'la semana' },
  member: { module: 'team', method: 'openPerson', label: 'la ficha' },
  strategy: { module: 'strategy', method: 'openStrategy', label: 'la estrategia' },   // «#/estrategia/<cliente>»: el editor de ese cliente (al cargar y al cambiar el hash)
};
const ICONS = { burn_warn: 'clock', burn_over: 'clock', budget_over: 'gauge', deliverables_behind: 'list-check', invoice_overdue: 'receipt-due', period_unbilled: 'receipt',
  contract_ending: 'calendar', fee_adjust_due: 'trending-up', task_overdue: 'tasks', task_ai_review: 'sparkles', ai_notice_failing: 'alert', timesheet_missing: 'timer', onboarding_stuck: 'building',
  deal_stale: 'funnel', deal_close_overdue: 'funnel', proposal_expiring: 'file-text', proposal_viewed: 'eye', proposal_accepted: 'circle-check', proposal_changes: 'message', content_waiting_client: 'calendar-check',
  content_changes: 'message', content_due: 'calendar', overallocated: 'users',
  timesheet_review: 'calendar-check', timesheet_rejected: 'timer', task_mention: 'message' };
const RULE_LABELS = { burn_warn: 'Consumo de horas', burn_over: 'Horas superadas', budget_over: 'Presupuesto de horas', deliverables_behind: 'Entregables', invoice_overdue: 'Cobranza',
  period_unbilled: 'Facturación', contract_ending: 'Contrato', fee_adjust_due: 'Ajuste de fee', task_overdue: 'Tarea', timesheet_missing: 'Horas', onboarding_stuck: 'Onboarding',
  deal_stale: 'Comercial', deal_close_overdue: 'Comercial', proposal_expiring: 'Propuesta', proposal_viewed: 'Propuesta', proposal_accepted: 'Propuesta', proposal_changes: 'Propuesta', content_waiting_client: 'Contenidos',
  content_changes: 'Contenidos', content_due: 'Contenidos', overallocated: 'Capacidad',
  timesheet_review: 'Horas para aprobar', timesheet_rejected: 'Horas', task_mention: 'Mención' };

/** Escala de severidad única (campana, Inicio y alertas). */
export const SEV_LABELS = { critical: 'Crítica', warning: 'Aviso', info: 'Info' };

export function createAlerts() {
  return {
    ...helpers,
    all: [], loading: false, error: '', timer: null, categories: CATEGORIES, expanded: {}, refsVersion: 0,
    muted: (() => { try { return JSON.parse(localStorage.getItem(MUTE_KEY) || '[]'); } catch (_) { return []; } })(),

    init() {
      window.addEventListener('gf:context', () => { refIdx = emptyIndex(); this.expanded = {}; this.refresh(); });
      window.addEventListener('gf:data-changed', () => this.refresh());
      window.addEventListener('gf:refresh', e => { if (e.detail?.reason === 'back') this.refresh(); });   // volvió a la pestaña: no esperar al minuto
      clearInterval(this.timer); this.timer = setInterval(() => this.refresh(), 60_000);
    },
    /** Alertas visibles: sin las pospuestas ni las de categorías silenciadas (las críticas se ven siempre). */
    get items() {
      const now = new Date().toISOString();
      return this.all.filter(a => !(a.snoozed_until && a.snoozed_until > now) && (a.severity === 'critical' || !this.muted.includes(categoryOf(a.rule))));
    },
    get unread() { return this.items.filter(a => !a.read_at); },
    get count() { return this.unread.length; },
    /** Lo único que va en rojo en la campana: las críticas sin leer. El resto se cuenta en el panel, en neutro. */
    get critical() { return this.unread.filter(a => a.severity === 'critical'); },
    /** Alertas agrupadas por cliente (o por la entidad), la más grave arriba (js/data/alert-groups.js). */
    get groups() { this.refsVersion; return groupAlerts(this.items, refIdx); },
    isOpen(g) { return g.items.length === 1 || !!this.expanded[g.key]; },
    toggleGroup(g) { this.expanded = { ...this.expanded, [g.key]: !this.expanded[g.key] }; },
    /** Completa el índice de clientes de las alertas (dos vueltas: tarea → proyecto y propuesta → oportunidad, y después los nombres). */
    async loadRefs() {
      const api = demo ? demoRefsApi : refsApi, tid = app()?.tenant?.id;
      for (let round = 0; round < 3; round++) {
        const need = missingRefs(this.all, refIdx);
        if (!Object.values(need).some(x => x.size)) break;
        const rows = await api.fetch(need, tid);
        for (const [k, ids] of Object.entries(need)) for (const id of ids) refIdx[k].set(id, (rows[k] || []).find(r => r.id === id) || {});
      }
      this.refsVersion++;
    },

    async refresh() {
      if (app()?.view !== 'app') { this.all = []; return; }
      this.loading = true;
      try {
        if (demo) {
          const list = computeAlerts(demoDb, { id: demoMeId(), permissions: demoPerms() }, { today: demoToday(), config: demoDb.settings.alert_config });
          this.all = list.map(a => ({ ...a, id: a.event_key, ...(demoState.get(a.event_key) || {}) }));
        } else {
          this.all = (check(await db.rpc('current_alerts')) || []).map(a => ({ ...a, id: a.event_key }));
        }
        this.error = '';
        await this.loadRefs().catch(() => {});   // sin el índice se agrupa por entidad: la campana sigue andando
      } catch (e) { this.error = this.msg(e); }
      this.loading = false;
    },

    async setState(a, patch) {
      Object.assign(a, patch);
      if (demo) { demoState.set(a.event_key, { ...(demoState.get(a.event_key) || {}), ...patch }); return; }
      try { check(await db.rpc('set_alert_state', { p_event_key: a.event_key, p_read: !!a.read_at, p_snoozed_until: a.snoozed_until || null })); }
      catch (e) { app().toast('error', 'No se pudo guardar el estado de la alerta', this.msg(e)); }
    },
    markRead(a) { return this.setState(a, { read_at: new Date().toISOString() }); },
    async markAll() { for (const a of this.unread) await this.markRead(a); },
    snooze(a, hours = 24) { return this.setState(a, { snoozed_until: new Date(Date.now() + hours * 36e5).toISOString(), read_at: new Date().toISOString() }); },
    async markGroup(g) { for (const a of g.items.filter(x => !x.read_at)) await this.markRead(a); },
    async snoozeGroup(g, hours = 24) {
      for (const a of [...g.items]) await this.snooze(a, hours);
      app().toast('info', 'Pospusiste ' + this.plural(g.items.length, 'alerta', 'alertas') + ' de ' + g.label, 'Vuelven mañana si siguen pendientes.');
    },
    /** Categorías que se pueden silenciar desde un grupo: las de sus alertas no críticas (las críticas se ven siempre). */
    groupCats(g) {
      const keys = [...new Set(g.items.filter(a => a.severity !== 'critical').map(a => categoryOf(a.rule)))].filter(k => !this.isMuted(k));
      return keys.map(key => ({ key, short: CAT_SHORT[key] || key }));
    },
    muteFromGroup(key) {
      if (!this.isMuted(key)) this.toggleMute(key);
      app().toast('info', 'Silenciaste las alertas de ' + (CAT_SHORT[key] || key), 'Las críticas te siguen llegando. Las volvés a activar en «Mis alertas».');
    },

    isMuted(key) { return this.muted.includes(key); },
    toggleMute(key) {
      this.muted = this.isMuted(key) ? this.muted.filter(k => k !== key) : [...this.muted, key];
      try { localStorage.setItem(MUTE_KEY, JSON.stringify(this.muted)); } catch (_) {}
    },

    icon(a) { return ICONS[a.rule] || 'bell'; },
    label(a) { return RULE_LABELS[a.rule] || 'Alerta'; },
    /** Una sola escala de severidad en toda la app: Crítica / Aviso / Info. */
    sevLabel(sev) { return SEV_LABELS[sev] || 'Info'; },
    target(a) { return TARGETS[a?.entity_type] || null; },
    /** Va a la pantalla de la alerta y abre la entidad (si el módulo lo permite). */
    open(a) {
      const t = this.target(a); this.markRead(a);
      document.getElementById('notif-pop')?.querySelector('[aria-expanded="true"]')?.click();
      if (!t) return;
      app().go(t.module);
      if (t.method) setTimeout(() => instanceOf(t.module)?.[t.method]?.(a.entity_id), 50);
    },
    /** Abre la campana. Después del clic que la pidió (si no, el «clic afuera» del popover la vuelve a cerrar en el mismo evento). */
    openPanel() { setTimeout(() => { const b = document.querySelector('#notif-pop > button'); if (b?.getAttribute('aria-expanded') !== 'true') b?.click(); }); },
    /** Desde Inicio: un grupo de una alerta la abre; uno de varias abre la campana con ese grupo desplegado. */
    openGroup(g) {
      if (g.items.length === 1) return this.open(g.top);
      this.expanded = { ...this.expanded, [g.key]: true };
      this.openPanel();
    },
    groupIcon(g) { return g.kind === 'client' || g.kind === 'company' ? 'building' : this.icon(g.top); },
  };
}
