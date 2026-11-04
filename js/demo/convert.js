// Escrituras de la demo compartidas: crear un cliente desde una oportunidad (win_deal) y aplicar la conversión de una propuesta aceptada
// (accept_proposal). Las usan Oportunidades, Propuestas y el portal de la demo, para que las tres hagan exactamente lo mismo que la base.
import { table, demoSettings, ONBOARDING_TEMPLATE } from './db.js';
import { newClientFromDeal, contactFromDeal } from '../data/proposals.js';

/** Inserta un cliente nuevo con su onboarding (en la base lo hace un trigger) y el contacto principal del deal. Devuelve la fila. */
export function insertClientFromDeal(deal, { row = null, currency, fallbackName, today } = {}) {
  const client = table('client').insert(row || newClientFromDeal(deal, { currency, fallbackName, today }));
  (demoSettings()?.onboarding_template || ONBOARDING_TEMPLATE).forEach((title, position) =>
    table('onboarding_item').insert({ client_id: client.id, title, position, done_at: null, done_by: null }));
  const contact = contactFromDeal(deal);
  if (contact) table('contact').insert({ ...contact, client_id: client.id });
  return client;
}
/** Completa el client_id de las actividades del deal (quedan con deal_id y client_id: el historial comercial aparece en la ficha). */
export function linkDealActivities(dealId, clientId) {
  for (const a of table('activity').rows()) if (a.deal_id === dealId && !a.client_id) a.client_id = clientId;
}
/**
 * Aplica una conversión armada por buildConversion (js/data/proposals.js). Todo lo que puede fallar ya se validó al armarla.
 * Devuelve { client_id, project_ids, client_created }.
 */
export function applyConversion(conv, { proposalId, deal, today }) {
  let clientId = conv.client_id;
  if (conv.client) clientId = insertClientFromDeal(deal, { row: conv.client, today }).id;
  const project_ids = conv.projects.map(({ row, fee }) => {
    const pr = table('project').insert({ ...row, client_id: clientId });
    if (fee) table('project_fee').insert({ ...fee, project_id: pr.id });
    return pr.id;
  });
  if (deal) { table('deal').update(deal.id, { ...conv.deal_patch, client_id: clientId }); linkDealActivities(deal.id, clientId); }
  table('proposal').update(proposalId, { ...conv.proposal_patch, client_id: clientId });
  return { client_id: clientId, project_ids, client_created: !!conv.client };
}
