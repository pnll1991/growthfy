// Eliminar para siempre: conteos de la confirmación y reglas, con la misma forma que las vistas previas de la base
// (client_delete_preview, deal_delete_preview, proposal_delete_preview). Las usan la demo y la interfaz; tests/delete.test.mjs.
// Reglas de oportunidades y propuestas: 20261223000200_deal_proposal_delete y docs/DATA-MODEL.md → «Eliminar oportunidades y propuestas».

export const MIGRATION = '20261223000200_deal_proposal_delete';
/** Eliminar oportunidades y propuestas enviadas: dueño o dirección (los dos permisos). Un borrador de propuesta: solo crm:manage. */
export const CRM_ADMIN = ['crm:manage', 'agencia:manage'];
export const isCrmAdmin = has => CRM_ADMIN.every(p => has(p));

export const one = (n, sing, plur) => n + ' ' + (n === 1 ? sing : plur);
/** { clave: n } → ['2 propuestas', '1 link compartido'] según defs [[clave, singular, plural]], sin los ceros. */
export const countList = (obj, defs) => defs.filter(([k]) => obj?.[k] > 0).map(([k, a, b]) => one(obj[k], a, b));
/** ¿Lo que escribió la persona es el nombre? (sin distinguir mayúsculas ni espacios de más, igual que la base). */
export const confirmsName = (typed, name) => !!String(name || '').trim() && String(typed || '').trim().toLowerCase() === String(name).trim().toLowerCase();

/** ¿La propuesta ya fue aceptada? (también si se convirtió en cliente y proyectos). Una aceptada no se borra. */
export const proposalAccepted = p => p?.status === 'accepted' || !!p?.converted_at;

// ---------------------------------------------------------------- oportunidades
const DEAL_GOES = [['activities', 'nota de actividad', 'notas de actividad'], ['proposals', 'propuesta', 'propuestas'], ['share_links', 'link compartido', 'links compartidos']];
const DEAL_STAYS = [['client_activities', 'nota de actividad en el historial del cliente', 'notas de actividad en el historial del cliente'],
  ['accepted_proposals', 'propuesta aceptada', 'propuestas aceptadas']];
/**
 * Qué pasa si se borra la oportunidad (forma de deal_delete_preview). Una ganada no se borra (se convirtió en cliente o proyectos y cuenta en las
 * ventas). Se van su actividad sin cliente y sus propuestas no aceptadas (con ítems y links); quedan la actividad del cliente y las aceptadas.
 * rows: { activity, proposal, proposal_item, share_link } (nombres de la base).
 */
export function dealDeleteImpact(deal, rows = {}) {
  const of = t => rows[t] || [], id = deal.id;
  const mine = of('proposal').filter(p => p.deal_id === id), props = new Set(mine.filter(p => !proposalAccepted(p)).map(p => p.id));
  const acts = of('activity').filter(a => a.deal_id === id);
  const deletes = { activities: acts.filter(a => !a.client_id).length, proposals: props.size,
    proposal_items: of('proposal_item').filter(i => props.has(i.proposal_id)).length, share_links: of('share_link').filter(l => props.has(l.proposal_id)).length };
  return { deal: { id, title: deal.title, stage: deal.stage, archived: !!deal.archived_at }, can_delete: deal.stage !== 'won', blockers: { won: deal.stage === 'won' ? 1 : 0 },
    deletes, unlinks: { client_activities: acts.filter(a => a.client_id).length, accepted_proposals: mine.length - props.size },
    confirm_required: deletes.activities + deletes.proposals + deletes.share_links > 0 };
}
export const dealDeleteText = imp => ({ deletes: countList(imp?.deletes, DEAL_GOES), unlinks: countList(imp?.unlinks, DEAL_STAYS) });
/** El mismo texto que delete_deal cuando no se puede. */
export const dealBlockedText = imp => 'No se puede eliminar «' + imp.deal.title + '»: ya se ganó (se convirtió en cliente o en proyectos y cuenta en las ventas). Archivala para sacarla del pipeline sin perder ese historial.';
export const dealConfirmText = title => 'Para eliminarla, escribí el nombre de la oportunidad tal cual: «' + title + '».';

// ---------------------------------------------------------------- propuestas
const PROPOSAL_GOES = [['items', 'ítem', 'ítems'], ['share_links', 'link compartido', 'links compartidos']];
const PROPOSAL_STAYS = [['versions', 'versión que salió de esta', 'versiones que salieron de esta']];
/** Qué pasa si se borra la propuesta (forma de proposal_delete_preview). rows: { proposal, proposal_item, share_link }. */
export function proposalDeleteImpact(p, rows = {}) {
  const of = t => rows[t] || [], links = of('share_link').filter(l => l.proposal_id === p.id).length;
  return { proposal: { id: p.id, number: p.number, title: p.title, status: p.status, deal_id: p.deal_id ?? null },
    can_delete: !proposalAccepted(p), blockers: { accepted: proposalAccepted(p) ? 1 : 0 },
    deletes: { items: of('proposal_item').filter(i => i.proposal_id === p.id).length, share_links: links },
    unlinks: { versions: of('proposal').filter(x => x.duplicated_from === p.id).length },
    needs_admin: p.status !== 'draft', confirm_required: links > 0 };
}
export const proposalDeleteText = imp => ({ deletes: countList(imp?.deletes, PROPOSAL_GOES), unlinks: countList(imp?.unlinks, PROPOSAL_STAYS) });
/** ¿Puede borrarla quien llama? Un borrador con crm:manage; lo demás, dueño o dirección. */
export const canDeleteProposal = (p, has) => !!p && has('crm:manage') && (p.status === 'draft' || has('agencia:manage'));
export const proposalBlockedText = imp => 'No se puede eliminar la propuesta #' + imp.proposal.number + ' «' + imp.proposal.title + '»: el cliente la aceptó y de ahí salieron sus proyectos. Queda como constancia de lo aceptado.';
export const proposalConfirmText = title => 'Para eliminarla, escribí el título de la propuesta tal cual: «' + title + '».';
export const NO_DEAL_DELETE = 'Solo la dirección de la agencia puede eliminar oportunidades.';
export const NO_PROPOSAL_ADMIN = 'Solo la dirección de la agencia puede eliminar una propuesta que ya se envió. Un borrador lo puede eliminar quien gestiona oportunidades.';
