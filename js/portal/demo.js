// Portal en la demo (?demo): portal_get y portal_act sobre la base en memoria (js/demo/db.js), con las mismas reglas,
// validaciones y mensajes que las funciones de la base (docs/DATA-MODEL.md → «Seguridad del portal»). Se reinicia al recargar.
import { demoDb, delay, clone, fail, uid, nowIso, demoToday, TENANT_ID } from '../demo/db.js';
import * as A from '../data/agency.js';
import { buildConversion, buildRejection } from '../data/proposals.js';
import { applyConversion } from '../demo/convert.js';
import { mergeDemoLinks } from './demo-links.js';
import { GENERIC_ERROR, linkUsable, buildPortal, validateAction, proposalActionError, contentActionError, rateLimited, visibleContent, strategyActionError, strategyCommentText } from './model.js';

const wait = ms => (globalThis.document ? delay(ms) : Promise.resolve());   // en Node (tests) sin demora
const actionsByLink = new Map();   // link id → instantes de las acciones (límite por hora)
if (globalThis.localStorage) mergeDemoLinks(demoDb.share_link);   // links creados en la app de la demo (otra pestaña)

const tables = () => ({
  tenant: demoDb.tenant, settings: demoDb.settings, clients: demoDb.clients, members: demoDb.members, projects: demoDb.projects, project_fee: demoDb.project_fee,
  time_entry: demoDb.time_entry, invoice: demoDb.invoice, invoice_line: demoDb.invoice_line, proposal: demoDb.proposal, proposal_item: demoDb.proposal_item, deal: demoDb.deal,
  content_item: demoDb.content_item, content_comment: demoDb.content_comment, kpi_snapshot: demoDb.kpi_snapshot, client_strategy: demoDb.client_strategy,
  project_deliverable: demoDb.project_deliverable, deliverable_log: demoDb.deliverable_log,
});

/** Link vigente por token (comparación exacta) o el error genérico. */
function findLink(token, now = Date.now()) {
  const t = typeof token === 'string' ? token : '';
  const link = t && t.length <= 200 ? demoDb.share_link.find(l => l.token === t) : null;
  if (!linkUsable(link, now)) fail(GENERIC_ERROR, 'P0002');
  if (link.kind === 'proposal' && !demoDb.proposal.some(p => p.id === link.proposal_id)) fail(GENERIC_ERROR, 'P0002');
  if (link.kind !== 'proposal' && !demoDb.clients.some(c => c.id === link.client_id && !c.archived_at)) fail(GENERIC_ERROR, 'P0002');
  return link;
}

/** Al consultarla: la enviada pasa a vista; la vencida se marca vencida. */
function touchProposal(link, today) {
  const p = demoDb.proposal.find(x => x.id === link.proposal_id); if (!p) return;
  if (['sent', 'viewed'].includes(p.status) && p.valid_until && p.valid_until < today) { p.status = 'expired'; return; }
  if (p.status === 'sent') { p.status = 'viewed'; p.viewed_at = p.viewed_at || nowIso(); }
}

function snapshot(link, today, count = true) {
  if (count) { link.view_count = (Number(link.view_count) || 0) + 1; link.last_viewed_at = nowIso(); }
  if (link.kind === 'proposal') touchProposal(link, today);
  return clone(buildPortal(link, tables(), today));
}

export async function demoPortalGet(token) {
  await wait(180);
  const today = demoToday(), link = findLink(token);
  return snapshot(link, today);
}

/** Conversión de una propuesta aceptada (accept_proposal): la misma regla pura y la misma escritura que usa Propuestas en la app. */
export function convertProposal(p, name, email, today) {
  const deal = p.deal_id ? demoDb.deal.find(d => d.id === p.deal_id) : null, now = nowIso();
  const items = demoDb.proposal_item.filter(i => i.proposal_id === p.id);
  const conv = buildConversion({ proposal: p, items, deal, today, now, name, email });
  const { client_id, project_ids } = applyConversion(conv, { proposalId: p.id, deal, today });
  Object.assign(p, demoDb.proposal.find(x => x.id === p.id));   // por si el llamador tiene la fila en la mano
  return { client_id, project_ids };
}

export async function demoPortalAct(token, action, payload) {
  await wait(260);
  const now = Date.now(), today = demoToday(), link = findLink(token, now);
  const stamps = (actionsByLink.get(link.id) || []).filter(t => now - t < 3600e3);
  if (rateLimited(stamps, now)) fail('Hiciste muchas acciones seguidas. Esperá un rato y volvé a intentar.', '54000');
  const data = validateAction(link.kind, action, payload);
  stamps.push(now); actionsByLink.set(link.id, stamps);   // cuenta también los intentos con error de negocio (como la base)

  if (['proposal_accept', 'proposal_reject', 'proposal_changes'].includes(action)) {
    const p = demoDb.proposal.find(x => x.id === link.proposal_id);
    if (['sent', 'viewed'].includes(p.status) && p.valid_until && p.valid_until < today) p.status = 'expired';
    const e = proposalActionError(p, today); if (e) fail(e);
    if (action === 'proposal_accept') convertProposal(p, data.name, data.email, today);
    else if (action === 'proposal_changes') {   // no rechaza: queda en «viewed» con la marca de cambios pedidos y una nota en la oportunidad
      const at = nowIso();
      Object.assign(p, { status: 'viewed', viewed_at: p.viewed_at || at, changes_requested_at: at });
      if (p.deal_id) demoDb.activity.push({ id: uid('activity'), tenant_id: TENANT_ID, client_id: null, deal_id: p.deal_id, author_id: null, kind: 'note',
        body: `Pidió cambios en la propuesta #${p.number}: ${data.comment}`, happened_at: at, created_at: at });
    } else {   // desde el portal el motivo es libre y opcional; la oportunidad vuelve a Negociación (contrato: reject_proposal / proposal_reject)
      const deal = p.deal_id ? demoDb.deal.find(d => d.id === p.deal_id) : null, now = nowIso();
      const position = Math.max(-1, ...demoDb.deal.filter(d => d.stage === 'negotiation').map(d => Number(d.position) || 0)) + 1;
      const r = buildRejection({ proposal: p, deal, proposals: demoDb.proposal, code: null, detail: data.reason || '', today, now, position });
      Object.assign(p, r.proposal_patch); if (r.deal_patch && deal) Object.assign(deal, r.deal_patch);
    }
    return snapshot(link, today, false);
  }

  if (action === 'strategy_approve' || action === 'strategy_comment') {
    const s = demoDb.client_strategy.find(x => x.client_id === link.client_id);
    const e = strategyActionError(s, action); if (e) fail(e, s && s.share_in_portal !== false ? '23514' : 'P0002');
    const at = nowIso();
    if (action === 'strategy_approve') Object.assign(s, { status: 'approved', approved_at: at, approved_by_name: data.name });
    else demoDb.activity.push({ id: uid('activity'), tenant_id: TENANT_ID, client_id: link.client_id, author_id: null, kind: 'note',
      body: strategyCommentText(data.name, data.comment), happened_at: at, created_at: at });
    return snapshot(link, today, false);
  }

  const item = demoDb.content_item.find(i => i.id === data.item_id);
  if (!item || item.client_id !== link.client_id || !visibleContent(item, today)) fail('No encontramos esa pieza. Recargá la página.', 'P0002');
  const e = contentActionError(item, action); if (e) fail(e);
  const at = nowIso();
  const comment = (kind, body) => demoDb.content_comment.push({ id: uid('content_comment'), tenant_id: TENANT_ID, created_at: at, content_item_id: item.id, member_id: null,
    author_name: data.name, kind, body });
  if (action === 'content_approve') { Object.assign(item, { status: 'approved', approved_at: at, approved_by_name: data.name }); comment('approval', null); }
  else if (action === 'content_changes') { Object.assign(item, { status: 'changes_requested', approved_at: null, approved_by_name: null }); comment('changes', data.comment); }
  else comment('comment', data.comment);
  return snapshot(link, today, false);
}

/** Solo para tests: olvida el contador de acciones. */
export const _resetRate = () => actionsByLink.clear();
