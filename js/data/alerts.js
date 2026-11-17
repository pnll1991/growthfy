// Reglas de alertas de Growthfy: funciones puras (docs/DATA-MODEL.md → «Alertas»). La demo las corre en el navegador;
// en producción las calcula la base (current_alerts) con las mismas reglas. Las alertas no se guardan: se recalculan
// y cada una tiene un `event_key` estable para recordar si la persona la leyó o la pospuso (alert_state).
import * as A from './agency.js';
import { alertSnippet, ddmm } from './timesheets.js';

export const DEFAULT_CONFIG = { burn_warn_pct: 80, burn_crit_pct: 100, invoice_overdue_grace_days: 0, timesheet_missing_days: 2, contract_notice_days: 30, adjust_notice_days: 15 };

/**
 * ¿El ajuste de fee de este proyecto ya se aplicó? Sí cuando hay una fila de `project_fee` con `effective_on` en el mes de `next_adjust_on` o después
 * (docs/DATA-MODEL.md → «Alerta fee_adjust_due»). Sirve para no marcar como vencido un ajuste que ya está en el historial.
 */
export function adjustApplied(p, fees = []) {
  if (!p?.next_adjust_on) return false;
  const per = A.periodOf(p.next_adjust_on);
  return fees.some(f => f.project_id === p.id && f.effective_on && A.periodOf(f.effective_on) >= per);
}

/** Categorías (para silenciar en «Mis alertas»). */
export const CATEGORIES = [
  { key: 'burn', label: 'Consumo de horas de proyectos mensuales y puntuales', rules: ['burn_warn', 'burn_over', 'budget_over'] },
  { key: 'deliverables', label: 'Entregables atrasados de proyectos mensuales y puntuales', rules: ['deliverables_behind'] },
  { key: 'billing', label: 'Facturas vencidas y meses sin facturar', rules: ['invoice_overdue', 'period_unbilled'] },
  { key: 'contracts', label: 'Contratos por vencer y ajustes de fee', rules: ['contract_ending', 'fee_adjust_due'] },
  { key: 'work', label: 'Tareas vencidas, menciones y horas (sin cargar, para aprobar o rechazadas)', rules: ['task_overdue', 'timesheet_missing', 'task_mention', 'timesheet_review', 'timesheet_rejected', 'task_ai_failed', 'task_ai_done'] },
  { key: 'clients', label: 'Onboarding de clientes demorado', rules: ['onboarding_stuck'] },
  { key: 'sales', label: 'Oportunidades sin seguimiento y propuestas por vencer, aceptadas o con cambios pedidos', rules: ['deal_stale', 'deal_close_overdue', 'proposal_expiring', 'proposal_viewed', 'proposal_accepted', 'proposal_changes'] },
  { key: 'content', label: 'Contenidos esperando al cliente, con cambios o por publicar', rules: ['content_waiting_client', 'content_changes', 'content_due'] },
  { key: 'capacity', label: 'Personas con más horas planificadas que su capacidad', rules: ['overallocated'] },
];
/** Reglas que dependen de las horas cargadas: no se calculan si la agencia apagó el módulo Horas. */
export const HOURS_RULES = ['burn_warn', 'burn_over', 'budget_over', 'timesheet_missing', 'timesheet_review', 'timesheet_rejected'];
/** ¿La agencia usa el módulo? (`enabled_modules` null = todos). */
export const moduleOn = (settings, id) => !settings?.enabled_modules || settings.enabled_modules.includes(id);
/** Los entregables avisan recién con el plazo por la mitad: antes es normal no haber entregado nada. */
export const DELIVERABLES_MIN_ELAPSED = 50;
export const categoryOf = rule => CATEGORIES.find(c => c.rules.includes(rule))?.key || 'work';

/**
 * Calcula las alertas visibles para una persona.
 * data: { projects, project_fee, time_entry, task, invoice, invoice_line, clients, onboarding_item, members,
 *         deal, proposal, content_item, allocation, settings, timesheet, task_comment, project_deliverable, deliverable_log }   (las listas que falten se toman como vacías)
 * Con el módulo Horas apagado (settings.enabled_modules) no salen las reglas de HOURS_RULES.
 * who:  { id, permissions }
 * Devuelve [{ event_key, rule, severity: info|warning|critical, title, detail, entity_type, entity_id, created_at }] (más graves primero).
 */
export function computeAlerts(data, who, { today, config = {} } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config }, perms = new Set(who.permissions || []), me = who.id;
  const has = p => perms.has(p);
  const clientsById = new Map((data.clients || []).map(c => [c.id, c]));
  const internal = p => clientsById.get(p.client_id)?.is_internal;
  const out = [];
  const push = a => out.push({ created_at: today, ...a });
  const period = A.periodOf(today), prev = A.addMonths(period, -1);
  const entries = data.time_entry || [], fees = data.project_fee || [];
  const projectAudience = p => p.owner_id === me || has('proyectos:manage');
  const cname = p => clientsById.get(p.client_id)?.name || '';
  const hoursOn = moduleOn(data.settings, 'time');
  const deliverables = data.project_deliverable || [], dlogs = data.deliverable_log || [];

  for (const p of data.projects || []) {
    if (p.archived_at || internal(p) || p.status !== 'active') continue;
    if (hoursOn && p.kind === 'retainer' && A.retainerRunsIn(p, period) && projectAudience(p)) {
      const r = A.retainerPeriod(p, period, entries, { today, fees, warnPct: cfg.burn_warn_pct, critPct: cfg.burn_crit_pct });
      const detail = `${cname(p)} · ${hrs(r.used)}\u00a0de\u00a0${hrs(r.available)} · ${Math.round(r.burn_pct)}\u00a0% · mes al\u00a0${Math.round(r.elapsed_pct)}\u00a0%`;   // espacios duros: la cifra no se separa de su unidad
      if (r.pace === 'over') push({ event_key: `burn_over:${p.id}:${period}`, rule: 'burn_over', severity: 'critical', title: `«${p.name}» superó las horas del mes`, detail, entity_type: 'project', entity_id: p.id });
      else if (r.pace === 'warn') push({ event_key: `burn_warn:${p.id}:${period}`, rule: 'burn_warn', severity: 'warning', title: `«${p.name}» consume horas más rápido de lo previsto`, detail, entity_type: 'project', entity_id: p.id });
    }
    if (hoursOn && p.kind === 'one_off' && p.hours_budget_minutes && projectAudience(p)) {
      const b = A.oneOffBudget(p, entries, { warnPct: cfg.burn_warn_pct, critPct: cfg.burn_crit_pct });
      if (b.pace !== 'ok') push({ event_key: `budget_over:${p.id}`, rule: 'budget_over', severity: b.pace === 'over' ? 'critical' : 'warning',
        title: b.pace === 'over' ? `«${p.name}» pasó el presupuesto de horas` : `«${p.name}» está cerca del presupuesto de horas`,
        detail: `${cname(p)} · ${hrs(b.used)}\u00a0de\u00a0${hrs(b.budget)} · ${Math.round(b.burn_pct)}\u00a0%`, entity_type: 'project', entity_id: p.id });
    }
    if (p.kind === 'retainer' && p.end_on && projectAudience(p)) {
      const days = A.dayNum(p.end_on) - A.dayNum(today);
      if (days >= 0 && days <= cfg.contract_notice_days) push({ event_key: `contract_ending:${p.id}`, rule: 'contract_ending', severity: 'warning',
        title: `«${p.name}» vence en\u00a0${days}\u00a0${days === 1 ? 'día' : 'días'}`, detail: `${cname(p)} · contrato: renovar\u00a0o\u00a0cerrar`, entity_type: 'project', entity_id: p.id });
    }
    if (p.kind === 'retainer' && p.adjust_index !== 'none' && p.next_adjust_on && projectAudience(p) && !adjustApplied(p, fees)) {
      const days = A.dayNum(p.next_adjust_on) - A.dayNum(today);
      if (days <= cfg.adjust_notice_days) push({ event_key: `fee_adjust_due:${p.id}:${p.next_adjust_on}`, rule: 'fee_adjust_due', severity: 'warning',
        title: days < 0 ? `El ajuste del fee de «${p.name}» está atrasado` : `Toca ajustar el fee de «${p.name}»`,
        detail: `${cname(p)} · ${days < 0 ? 'debía aplicarse hace ' + -days + ' días' : days === 0 ? 'hoy' : 'en ' + days + ' días'}`, entity_type: 'project', entity_id: p.id });
    }
    // mes anterior sin factura del fee
    if (p.kind === 'retainer' && has('facturacion:manage') && A.retainerRunsIn(p, prev) && A.periodOf(p.start_on) <= prev) {
      const billed = (data.invoice_line || []).some(l => l.project_id === p.id && l.period === prev && l.kind === 'fee'
        && (data.invoice || []).find(i => i.id === l.invoice_id)?.status !== 'void');
      if (!billed) push({ event_key: `period_unbilled:${p.id}:${prev}`, rule: 'period_unbilled', severity: 'warning',
        title: `Falta facturar el fee de ${monthName(prev)} de «${p.name}»`, detail: cname(p), entity_type: 'project', entity_id: p.id });
    }
  }

  if (has('facturacion:view')) for (const inv of data.invoice || []) {
    if (A.invoiceDisplayStatus(inv, today, cfg.invoice_overdue_grace_days) !== 'overdue') continue;
    const days = A.daysOverdue(inv, today), c = clientsById.get(inv.client_id);
    push({ event_key: `invoice_overdue:${inv.id}`, rule: 'invoice_overdue', severity: days > 30 ? 'critical' : 'warning',
      title: `Factura ${inv.number ?? ''} de ${c?.name || ''} vencida hace ${days}\u00a0${days === 1 ? 'día' : 'días'}`.replace(/ +/g, ' '),
      detail: 'Saldo ' + saldoText(A.balanceOf(inv), inv.currency), entity_type: 'invoice', entity_id: inv.id });
  }

  for (const t of data.task || []) {
    if (t.status === 'done' || t.assigned_to !== me || !t.end_date || t.end_date >= today) continue;
    const days = A.dayNum(today) - A.dayNum(t.end_date);
    push({ event_key: `task_overdue:${t.id}`, rule: 'task_overdue', severity: 'info', title: `Tarea vencida: ${t.title}`,
      detail: `Venció hace ${days} ${days === 1 ? 'día' : 'días'}`, entity_type: 'task', entity_id: t.id });
  }

  // horas sin cargar: la persona cargó < 50 % de su capacidad en los últimos N días hábiles (sin contar hoy)
  const mine = (data.members || []).find(m => m.id === me);
  if (hoursOn && mine && mine.active !== false && (mine.weekly_capacity_minutes || 0) > 0) {
    const days = [], n = cfg.timesheet_missing_days;
    for (let d = A.addDays(today, -1); days.length < n; d = A.addDays(d, -1)) { const w = new Date(A.dayNum(d) * 864e5).getUTCDay(); if (w && w !== 6) days.push(d); }
    const logged = A.sum(entries.filter(e => e.member_id === me && days.includes(e.date)), e => e.minutes);
    const expected = (mine.weekly_capacity_minutes / 5) * n;
    if (logged < expected * 0.5) push({ event_key: `timesheet_missing:${me}:${days[0]}`, rule: 'timesheet_missing', severity: 'info',
      title: 'Te faltan cargar horas', detail: `Cargaste ${hrs(logged)} en los últimos ${n} días hábiles`, entity_type: 'time', entity_id: me });
  }

  for (const c of data.clients || []) {
    if (c.status !== 'onboarding' || c.is_internal || !(c.owner_id === me || has('clientes:manage'))) continue;
    const since = A.dayNum(today) - A.dayNum(c.started_on || String(c.created_at).slice(0, 10));
    const pending = (data.onboarding_item || []).filter(i => i.client_id === c.id && !i.done_at).length;
    if (since > 14 && pending) push({ event_key: `onboarding_stuck:${c.id}`, rule: 'onboarding_stuck', severity: 'warning',
      title: `Onboarding de ${c.name} demorado`, detail: `${since} días y ${pending} ${pending === 1 ? 'paso pendiente' : 'pasos pendientes'}`, entity_type: 'client', entity_id: c.id });
  }

  // ---------------------------------------------------------------- Fase 2: comercial
  const dealAudience = d => (d.owner_id ? d.owner_id === me : has('crm:manage'));
  if (has('crm:view')) for (const d of data.deal || []) {
    if (!A.isOpenDeal(d) || !dealAudience(d)) continue;
    const who = d.company_name || clientsById.get(d.client_id)?.name || '';
    const last = String(d.last_activity_at || d.created_at).slice(0, 10), idle = A.dayNum(today) - A.dayNum(last);
    if (idle > 14) push({ event_key: `deal_stale:${d.id}`, rule: 'deal_stale', severity: 'info', title: `Sin seguimiento: ${d.title}`,
      detail: `${who} · ${idle} días sin actividad`, entity_type: 'deal', entity_id: d.id });
    if (d.expected_close_on && d.expected_close_on < today) push({ event_key: `deal_close_overdue:${d.id}`, rule: 'deal_close_overdue', severity: 'warning',
      title: `Pasó la fecha de cierre de «${d.title}»`, detail: `${who} · era el ${d.expected_close_on.split('-').reverse().join('/')}`, entity_type: 'deal', entity_id: d.id });
  }
  // el cliente respondió desde el portal: la agencia se entera acá (no hay correo en la Fase 3)
  if (has('crm:view')) for (const pr of data.proposal || []) {
    const dl = (data.deal || []).find(d => d.id === pr.deal_id);
    if (!((dl && dl.owner_id === me) || has('crm:manage'))) continue;
    const who = dl?.company_name || clientsById.get(pr.client_id)?.name || '';
    if (pr.status === 'accepted' && pr.accepted_at && A.dayNum(today) - A.dayNum(String(pr.accepted_at).slice(0, 10)) <= 7) {
      push({ event_key: `proposal_accepted:${pr.id}`, rule: 'proposal_accepted', severity: 'info', title: `${who || pr.accepted_by_name || 'Un cliente'} aceptó la propuesta #${pr.number}`,
        detail: `Aceptada por ${pr.accepted_by_name || 'el cliente'}${pr.converted_at ? ' · ya se crearon el cliente y los proyectos' : ''}`, entity_type: 'proposal', entity_id: pr.id });
    }
    if (['sent', 'viewed'].includes(pr.status) && pr.changes_requested_at && !pr.superseded_at) {
      push({ event_key: `proposal_changes:${pr.id}`, rule: 'proposal_changes', severity: 'warning', title: `${who || 'El cliente'} pidió cambios en la propuesta #${pr.number}`,
        detail: 'Leé el comentario en la oportunidad y mandale una versión nueva', entity_type: 'proposal', entity_id: pr.id });
    }
  }
  if (has('crm:view')) for (const pr of data.proposal || []) {
    if (!['sent', 'viewed'].includes(pr.status) || pr.superseded_at) continue;   // una propuesta reemplazada ya no se persigue
    const dl = (data.deal || []).find(d => d.id === pr.deal_id);
    if (!((dl && dl.owner_id === me) || has('crm:manage'))) continue;
    const who = dl?.company_name || clientsById.get(pr.client_id)?.name || '';
    if (pr.valid_until) {
      const days = A.dayNum(pr.valid_until) - A.dayNum(today);
      if (days <= 3) push({ event_key: `proposal_expiring:${pr.id}`, rule: 'proposal_expiring', severity: 'warning',
        title: days < 0 ? `Venció la propuesta #${pr.number}: ${pr.title}` : `La propuesta #${pr.number} vence ${days === 0 ? 'hoy' : 'en ' + days + (days === 1 ? ' día' : ' días')}`,
        detail: who, entity_type: 'proposal', entity_id: pr.id });
    }
    if (pr.status === 'viewed' && pr.viewed_at) {
      const days = A.dayNum(today) - A.dayNum(String(pr.viewed_at).slice(0, 10));
      if (days > 3) push({ event_key: `proposal_viewed:${pr.id}`, rule: 'proposal_viewed', severity: 'info', title: `${who || 'El cliente'} vio la propuesta #${pr.number} y no respondió`,
        detail: `La abrió hace ${days} días: buen momento para llamar`, entity_type: 'proposal', entity_id: pr.id });
    }
  }

  // ---------------------------------------------------------------- Fase 2: contenidos
  if (has('contenidos:view')) for (const ci of data.content_item || []) {
    // a quién: la persona asignada y el responsable del cliente; si nadie la tiene asignada, quien gestiona contenidos
    const mineOrManager = ci.assigned_to === me || clientsById.get(ci.client_id)?.owner_id === me || (!ci.assigned_to && has('contenidos:manage'));
    const cname = clientsById.get(ci.client_id)?.name || '';
    if (ci.status === 'client_review' && mineOrManager && ci.sent_to_client_at) {
      const waited = A.workdays(A.addDays(String(ci.sent_to_client_at).slice(0, 10), 1), today);
      if (waited > 3) push({ event_key: `content_waiting_client:${ci.id}`, rule: 'content_waiting_client', severity: 'warning', title: `${cname} no respondió «${ci.title}»`,
        detail: `Esperando aprobación hace ${waited} días hábiles`, entity_type: 'content', entity_id: ci.id });
    }
    if (ci.status === 'changes_requested' && ci.assigned_to === me) push({ event_key: `content_changes:${ci.id}`, rule: 'content_changes', severity: 'warning',
      title: `${cname} pidió cambios en «${ci.title}»`, detail: 'Revisá los comentarios y volvé a enviarla', entity_type: 'content', entity_id: ci.id });
    if (ci.publish_on && mineOrManager && !['approved', 'scheduled', 'published'].includes(ci.status)) {
      const days = A.dayNum(ci.publish_on) - A.dayNum(today);
      if (days <= 2) push({ event_key: `content_due:${ci.id}`, rule: 'content_due', severity: 'critical',
        title: days < 0 ? `«${ci.title}» se tenía que publicar hace ${-days} ${days === -1 ? 'día' : 'días'}` : `«${ci.title}» se publica ${days === 0 ? 'hoy' : days === 1 ? 'mañana' : 'en 2 días'} y no está aprobada`,
        detail: `${cname} · ${ci.status === 'client_review' ? 'esperando al cliente' : 'todavía en producción'}`, entity_type: 'content', entity_id: ci.id });
    }
  }

  // ---------------------------------------------------------------- Fase 2: capacidad
  if (data.allocation?.length) {
    const weeks = A.weeksFrom(today, 2), grid = A.capacityGrid(data.members || [], data.allocation, weeks);
    for (const [memberId, row] of grid) {
      if (!(has('capacidad:manage') || memberId === me)) continue;
      const name = (data.members || []).find(m => m.id === memberId)?.name || '';
      for (const [w, c] of row) if (c.over) push({ event_key: `overallocated:${memberId}:${w}`, rule: 'overallocated', severity: 'warning',
        title: memberId === me ? 'Tu plan supera tu capacidad' : `El plan de ${name} supera su capacidad`,
        detail: `${hrs(c.planned)}\u00a0de\u00a0${hrs(c.capacity)} · semana\u00a0del\u00a0${w.split('-').reverse().slice(0, 2).join('/')}`, entity_type: 'capacity', entity_id: memberId });
    }
  }

  // ---------------------------------------------------------------- horas y comentarios (migraciones 20261119): van después de todas las demás
  const memberName = id => (data.members || []).find(m => m.id === id)?.name;
  const secs = ts => Math.floor(Date.parse(ts) / 1000);
  const byTime = k => (a, b) => String(a[k]).localeCompare(String(b[k])) || String(a.id).localeCompare(String(b.id));
  if (hoursOn && data.settings?.timesheet_approval && has('horas:manage_all')) for (const s of (data.timesheet || []).filter(s => s.status === 'submitted' && s.member_id !== me).sort(byTime('submitted_at'))) {
    const minutes = A.sum(entries.filter(e => e.member_id === s.member_id && e.date >= s.week_start && e.date <= A.addDays(s.week_start, 6)), e => e.minutes);
    push({ event_key: `timesheet_review:${s.id}:${secs(s.submitted_at)}`, rule: 'timesheet_review', severity: 'info', title: `${memberName(s.member_id) || ''} envió sus horas de la semana del ${ddmm(s.week_start)}`,
      detail: `${hrs(minutes)} para aprobar`, entity_type: 'timesheet', entity_id: s.id });
  }
  for (const s of (hoursOn ? data.timesheet || [] : []).filter(s => s.status === 'rejected' && s.member_id === me).sort(byTime('reviewed_at'))) {
    push({ event_key: `timesheet_rejected:${s.id}:${secs(s.reviewed_at)}`, rule: 'timesheet_rejected', severity: 'warning', title: `Te rechazaron las horas de la semana del ${ddmm(s.week_start)}`,
      detail: alertSnippet(s.review_note), entity_type: 'timesheet', entity_id: s.id });
  }
  const tasksById = new Map((data.task || []).map(t => [t.id, t]));
  for (const c of [...(data.task_comment || [])].sort(byTime('created_at'))) {
    const t = tasksById.get(c.task_id);
    if (!t || !(c.mentions || []).includes(me) || c.author_id === me || A.dayNum(today) - A.dayNum(String(c.created_at).slice(0, 10)) > 7) continue;
    if (!(has('tareas:view') || t.assigned_to === me)) continue;
    push({ event_key: `task_mention:${c.id}`, rule: 'task_mention', severity: 'info', title: `${memberName(c.author_id) || 'Alguien'} te mencionó en «${t.title}»`,
      detail: alertSnippet(c.body), entity_type: 'task', entity_id: t.id });
  }

  // ---------------------------------------------------------------- la IA (migración 20261214): el último pedido de cada tarea que pedí yo
  // con problemas (14 días, urgente) o lista (3 días). Al final, como en la base (current_alerts suma estas después de las anteriores).
  const aiLast = {};
  for (const r of data.task_ai_run || []) {
    const b = aiLast[r.task_id], act = x => ['queued', 'working'].includes(x.status);
    if (!b || act(r) > act(b) || (act(r) === act(b) && String(r.requested_at) > String(b.requested_at))) aiLast[r.task_id] = r;
  }
  const nowMs = Date.now();
  const aiOut = Object.values(aiLast).filter(r => r.requested_by === me && r.finished_at
      && ((r.status === 'failed' && nowMs - Date.parse(r.finished_at) <= 14 * 864e5) || (r.status === 'done' && nowMs - Date.parse(r.finished_at) <= 3 * 864e5)))
    .sort((a, b) => String(a.finished_at).localeCompare(String(b.finished_at)) || String(a.id).localeCompare(String(b.id)));
  const aiAgentName = id => memberName(id) || 'La IA';

  // ---------------------------------------------------------------- entregables atrasados (migración 20261125): al final, como en la base
  if (deliverables.length) for (const p of data.projects || []) {
    if (p.archived_at || internal(p) || p.status !== 'active') continue;
    const monthly = p.kind === 'retainer';   // lint-allow
    if (projectAudience(p) && (monthly ? A.retainerRunsIn(p, period) : !!p.end_on)) {
      const d = A.deliverableProgress(p, period, deliverables, dlogs, { today });
      if (d.pace === 'behind' && d.elapsed_pct >= DELIVERABLES_MIN_ELAPSED) push({ event_key: `deliverables_behind:${p.id}:${monthly ? period : 'total'}`, rule: 'deliverables_behind', severity: 'warning',
        title: `«${p.name}» viene atrasado con los entregables`,
        detail: `${cname(p)} · ${d.done}\u00a0de\u00a0${d.planned} · ${monthly ? 'mes' : 'plazo'} al\u00a0${Math.round(d.elapsed_pct)}\u00a0%`, entity_type: 'project', entity_id: p.id });
    }
  }

  for (const r of aiOut) {
    const t = tasksById.get(r.task_id); if (!t) continue;
    push(r.status === 'failed'
      ? { event_key: `task_ai_failed:${r.id}`, rule: 'task_ai_failed', severity: 'critical', title: `${aiAgentName(r.agent_id)} no pudo terminar «${t.title}»`,
          detail: alertSnippet(r.note) || 'Revisá qué necesita en la tarea.', entity_type: 'task', entity_id: t.id }
      : { event_key: `task_ai_done:${r.id}`, rule: 'task_ai_done', severity: 'info', title: `${aiAgentName(r.agent_id)} terminó «${t.title}»`,
          detail: alertSnippet(r.note) || 'Revisá el resultado en la tarea.', entity_type: 'task', entity_id: t.id });
  }

  const rank = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export const monthName = period => MONTHS[Number(period.slice(5, 7)) - 1];

/** Horas en decimal para los resúmenes (docs/STYLE-GUIDE.md §2): 754 min → «12,6 h». h:mm queda para las tablas. */
const hoursFmt = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 1 });
const hrs = min => hoursFmt.format((Number(min) || 0) / 60) + '\u00a0h';

/** Saldo con el mismo formato que Inicio y Facturación: el código adelante («US$ 871,20»), no «871,20 USD». */
function saldoText(cents, currency) {
  const n = A.fromCents(cents);
  try { return new Intl.NumberFormat('es-AR', { style: 'currency', currency: currency || 'ARS', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n); }
  catch (_) { return n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ' + (currency || ''); }
}
