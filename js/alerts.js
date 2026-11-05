// Store de alertas (campana). Las reglas están en js/data/alerts.js; en producción las calcula la base (current_alerts)
// y el estado por persona (leída / pospuesta) se guarda en alert_state. Se recalculan al entrar, cada minuto y cuando un
// módulo avisa que cambiaron datos (evento `gf:data-changed`).
import { demo, db, check, helpers, instanceOf } from './core.js';
import { computeAlerts, CATEGORIES, categoryOf } from './data/alerts.js';
import { demoDb, demoMeId, demoPerms, demoToday } from './demo/db.js';

const app = () => Alpine.store('app');
const demoState = new Map();   // event_key → { read_at, snoozed_until }
const MUTE_KEY = 'gf:alerts-muted';

/** A qué módulo lleva cada tipo de entidad y con qué método del módulo se abre (docs/MODULES.md). */
const TARGETS = {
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
};
const ICONS = { burn_warn: 'clock', burn_over: 'alert', budget_over: 'alert', invoice_overdue: 'receipt', period_unbilled: 'receipt',
  contract_ending: 'calendar', fee_adjust_due: 'trending-up', task_overdue: 'tasks', timesheet_missing: 'timer', onboarding_stuck: 'building',
  deal_stale: 'funnel', deal_close_overdue: 'funnel', proposal_expiring: 'file-text', proposal_viewed: 'eye', proposal_accepted: 'thumbs-up', proposal_changes: 'message', content_waiting_client: 'calendar-check',
  content_changes: 'message', content_due: 'alert', overallocated: 'gauge',
  timesheet_review: 'calendar-check', timesheet_rejected: 'timer', task_mention: 'message' };
const RULE_LABELS = { burn_warn: 'Consumo de horas', burn_over: 'Horas superadas', budget_over: 'Presupuesto de horas', invoice_overdue: 'Cobranza',
  period_unbilled: 'Facturación', contract_ending: 'Contrato', fee_adjust_due: 'Ajuste de fee', task_overdue: 'Tarea', timesheet_missing: 'Horas', onboarding_stuck: 'Onboarding',
  deal_stale: 'Comercial', deal_close_overdue: 'Comercial', proposal_expiring: 'Propuesta', proposal_viewed: 'Propuesta', proposal_accepted: 'Propuesta', proposal_changes: 'Propuesta', content_waiting_client: 'Contenidos',
  content_changes: 'Contenidos', content_due: 'Contenidos', overallocated: 'Capacidad',
  timesheet_review: 'Horas para aprobar', timesheet_rejected: 'Horas', task_mention: 'Mención' };

/** Escala de severidad única (campana, Inicio y alertas). */
export const SEV_LABELS = { critical: 'Crítica', warning: 'Aviso', info: 'Info' };

export function createAlerts() {
  return {
    ...helpers,
    all: [], loading: false, error: '', timer: null, categories: CATEGORIES,
    muted: (() => { try { return JSON.parse(localStorage.getItem(MUTE_KEY) || '[]'); } catch (_) { return []; } })(),

    init() {
      window.addEventListener('gf:context', () => this.refresh());
      window.addEventListener('gf:data-changed', () => this.refresh());
      clearInterval(this.timer); this.timer = setInterval(() => this.refresh(), 60_000);
    },
    /** Alertas visibles: sin las pospuestas ni las de categorías silenciadas (las críticas se ven siempre). */
    get items() {
      const now = new Date().toISOString();
      return this.all.filter(a => !(a.snoozed_until && a.snoozed_until > now) && (a.severity === 'critical' || !this.muted.includes(categoryOf(a.rule))));
    },
    get unread() { return this.items.filter(a => !a.read_at); },
    get count() { return this.unread.length; },
    get critical() { return this.unread.filter(a => a.severity === 'critical'); },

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
    openPanel() { document.querySelector('#notif-pop > button')?.click(); },
  };
}
