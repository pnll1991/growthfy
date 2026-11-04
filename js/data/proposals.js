// Reglas puras de propuestas y de clientes nuevos desde una oportunidad (docs/DATA-MODEL.md → Fase 2, «Cliente nuevo desde una oportunidad» y «Conversión»).
// Las usan Propuestas (js/modules/proposals.js), Oportunidades (js/modules/crm.js), el portal (js/portal/demo.js) y la demo (js/demo/convert.js).
// La base (win_deal / accept_proposal) aplica exactamente lo mismo.
import * as A from './agency.js';

export const FISCAL_NOTE = 'Completar los datos fiscales (CUIT y condición frente al IVA).';

/** Cliente nuevo a partir de una oportunidad (o del título de la propuesta si no hay deal). */
export function newClientFromDeal(deal, { currency, fallbackName = '', today = null } = {}) {
  return {
    name: String(deal?.company_name || deal?.title || fallbackName || '').trim().slice(0, 120), legal_name: null, cuit: null, tax_condition: 'CF', country: 'AR',
    currency: currency || deal?.currency || 'ARS', status: 'onboarding', health: 'good', owner_id: deal?.owner_id || null, industry: null, website: null,
    started_on: today, churned_on: null, archived_at: null, is_internal: false, notes: [deal?.notes, FISCAL_NOTE].filter(Boolean).join('\n'),
  };
}
/** Contacto principal a partir del contacto del deal (null si no tiene). */
export const contactFromDeal = deal => (deal?.contact_name ? { name: deal.contact_name, role: null, email: deal.contact_email || null, phone: deal.contact_phone || null,
  whatsapp: !!deal.contact_phone, is_primary: true, notes: null } : null);

export const MSG = {
  accepted: 'Esta propuesta ya fue aceptada.',
  expired: 'La propuesta está vencida: duplicala con una fecha nueva.',
  rejected: 'La propuesta fue rechazada: duplicala para mandar una versión nueva.',
  draft: 'Primero enviá la propuesta: un borrador no se puede aceptar ni rechazar.',
};
const DEFAULT_ADJUST_EVERY = 3;

/** Inicio de los retainers al aceptar: día 1 de este mes si se acepta antes del día 10; si no, día 1 del mes siguiente. */
export function startOnFor(today) {
  const p = A.periodOf(today);
  return Number(today.slice(8, 10)) < 10 ? p : A.addMonths(p, 1);
}
/** Fin del contrato: inicio + meses de permanencia − 1 día (null si no hay permanencia). */
export const endOnFor = (start, months) => (Number(months) > 0 ? A.addDays(A.addMonths(A.periodOf(start), Number(months)), -1) : null);

/** ¿Se puede aceptar? '' o el mensaje (los mismos que accept_proposal). */
export function acceptError(p, today) {
  if (!p) return 'No existe o no tenés acceso.';
  if (p.status === 'accepted' || p.converted_at) return MSG.accepted;
  if (p.status === 'rejected') return MSG.rejected;
  if (p.status === 'expired' || A.proposalDisplayStatus(p, today) === 'expired') return MSG.expired;
  if (p.status === 'draft') return MSG.draft;
  return '';
}
export function rejectError(p, reason, today) {
  if (!p) return 'No existe o no tenés acceso.';
  if (p.status === 'accepted') return MSG.accepted;
  if (p.status === 'rejected') return 'La propuesta ya está marcada como rechazada.';
  if (p.status === 'draft') return MSG.draft;
  if (String(reason || '').trim().length < 3) return 'Escribí el motivo del rechazo (al menos 3 caracteres).';
  return '';
}

// ---- Rechazo desde la agencia (reject_proposal con motivo fijo y qué hacer con la oportunidad; docs/DATA-MODEL.md → «Propuesta rechazada»)
/** Los mismos motivos que «Marcar como perdida» en Oportunidades (deal.lost_reason). */
export const REJECT_CODES = ['precio', 'timing', 'competencia', 'sin respuesta', 'alcance', 'otro'];
export const REJECT_ACTIONS = ['negotiation', 'lost'];
const ACTIVE_STATUSES = ['draft', 'sent', 'viewed'];

/** Valida el formulario de rechazo: { field, message } o null. El detalle es obligatorio con «otro»; con los demás, opcional. */
export function rejectInputError(p, { code, detail, action } = {}, today) {
  const base = rejectError(p, 'xxx', today); if (base) return { field: 'form', message: base };
  const d = String(detail || '').trim();
  if (!REJECT_CODES.includes(code)) return { field: 'code', message: 'Elegí el motivo: sirve para entender por qué se pierden propuestas.' };
  if (code === 'otro' && d.length < 3) return { field: 'detail', message: 'Contá brevemente el motivo (al menos 3 caracteres).' };
  if (d.length > 500) return { field: 'detail', message: 'El detalle puede tener hasta 500 caracteres.' };
  if (action && !REJECT_ACTIONS.includes(action)) return { field: 'action', message: 'Elegí qué pasa con la oportunidad.' };
  return null;
}
/** Otra propuesta vigente (borrador, enviada o vista, no vencida) de la misma oportunidad. */
export function otherActiveProposals(proposals, p, today) {
  return (proposals || []).filter(x => x.deal_id && x.deal_id === p?.deal_id && x.id !== p.id && ACTIVE_STATUSES.includes(A.proposalDisplayStatus(x, today)));
}
/** ¿Qué le pasa a la oportunidad? 'none' (sin oportunidad o ya cerrada), 'kept' (hay otra propuesta vigente), o la acción pedida. */
export function rejectDealEffect({ proposal, deal, proposals, action = 'negotiation', today }) {
  if (!proposal?.deal_id || !deal || !A.isOpenDeal(deal)) return { effect: 'none', others: [] };
  const others = otherActiveProposals(proposals, proposal, today);
  return { effect: others.length ? 'kept' : action === 'lost' ? 'lost' : 'negotiation', others };
}
/** Texto del motivo tal como se guarda en la propuesta: el detalle, o el nombre del motivo si no hay detalle. */
export const rejectReasonText = (code, detail, labels = {}) => String(detail || '').trim() || labels[code] || code;
/** Motivo de pérdida de la oportunidad: «precio» o «precio: eligieron un freelancer» (igual que Oportunidades). */
export const dealLostReason = (code, detail) => { const d = String(detail || '').trim(); return d ? `${code}: ${d}` : code; };
/**
 * Lo que escribe reject_proposal. Pura: { proposal_patch, deal_patch (o null), effect }.
 * `position` es el lugar de la oportunidad al final de su nueva columna.
 */
export function buildRejection({ proposal, deal, proposals, code, detail, action = 'negotiation', labels = {}, today, now, position = 0 }) {
  const { effect } = rejectDealEffect({ proposal, deal, proposals, action, today });
  const proposal_patch = { status: 'rejected', rejected_at: now, reject_reason: rejectReasonText(code, detail, labels), reject_reason_code: code };
  let deal_patch = null;
  if (effect === 'lost') deal_patch = { stage: 'lost', probability: A.STAGE_PROBABILITY.lost, position, lost_at: now, won_at: null, lost_reason: dealLostReason(code, detail) };
  else if (effect === 'negotiation' && deal.stage !== 'negotiation') {
    const untouched = !Number.isFinite(Number(deal.probability)) || Number(deal.probability) === A.STAGE_PROBABILITY[deal.stage];
    deal_patch = { stage: 'negotiation', position, probability: untouched ? A.STAGE_PROBABILITY.negotiation : Number(deal.probability), won_at: null, lost_at: null, lost_reason: null };
  }
  return { proposal_patch, deal_patch, effect };
}

/**
 * Conversión de una propuesta aceptada (docs/DATA-MODEL.md → «Conversión»). Pura: arma todo lo que hay que escribir y no escribe nada.
 *   { proposal, items, deal, today, now, name, email } →
 *   { client (fila nueva o null), client_id (existente o null), projects: [{ row, fee }], deal_patch, proposal_patch }
 * Los proyectos llevan `client_id: null` si el cliente es nuevo: se completa al insertarlo.
 */
export function buildConversion({ proposal, items, deal = null, today, now, name = null, email = null }) {
  const err = acceptError(proposal, today); if (err) throw Object.assign(new Error(err), { code: '23514' });
  const list = [...(items || [])].sort((a, b) => a.position - b.position);
  if (!list.length) throw Object.assign(new Error('La propuesta no tiene ítems: no hay nada para convertir en proyectos.'), { code: '23514' });
  const client_id = proposal.client_id || deal?.client_id || null, owner_id = deal?.owner_id || null;
  const client = client_id ? null : newClientFromDeal(deal, { currency: proposal.currency, fallbackName: proposal.title, today });
  const start = startOnFor(today);
  const projects = list.map(it => {
    const amount = it.amount_cents ?? A.lineAmount(it.quantity ?? 1, it.unit_cents);
    const common = { client_id, name: String(it.title).trim().slice(0, 120), status: 'active', currency: proposal.currency, fee_cents: amount, pricing: 'fixed',
      hourly_rate_cents: null, hours_budget_minutes: it.hours_minutes ?? null, owner_id, archived_at: null };
    if (it.kind === 'retainer') {
      const adjust = it.adjust_index || 'none', every = adjust === 'none' ? null : (Number(it.adjust_every_months) || DEFAULT_ADJUST_EVERY);
      const rollover = it.rollover || 'none';
      const row = { ...common, kind: 'retainer', rollover, rollover_cap_minutes: rollover === 'capped' ? (it.hours_minutes ?? null) : null,
        adjust_index: adjust, adjust_every_months: every, adjust_pct: null, next_adjust_on: every ? A.addMonths(start, every) : null,
        start_on: start, end_on: endOnFor(start, it.duration_months) };
      return { row, fee: { effective_on: start, fee_cents: amount, reason: 'alta' } };
    }
    return { row: { ...common, kind: 'one_off', rollover: 'none', rollover_cap_minutes: null, adjust_index: 'none', adjust_every_months: null, adjust_pct: null,
      next_adjust_on: null, start_on: today, end_on: null }, fee: null };
  });
  return {
    client, client_id, projects,
    deal_patch: deal ? { stage: 'won', probability: 100, won_at: now, lost_at: null, lost_reason: null } : null,
    proposal_patch: { status: 'accepted', accepted_at: now, converted_at: now, accepted_by_name: name?.trim() || null, accepted_by_email: email?.trim() || null },
  };
}



// ---------------------------------------------------------------- una sola versión de la propuesta (portal, PDF e impresión)
const nf = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 1 });
const hoursText = min => `${nf.format((Number(min) || 0) / 60)} h`;
const plural = (n, one, other) => `${n} ${Number(n) === 1 ? one : other}`;
const ADJUST_TEXT = { ipc: 'IPC (inflación)', usd: 'el dólar' };
/**
 * Qué incluye un servicio, en el orden y con las palabras que ve el cliente. Lo usan el portal, el PDF y la vista de impresión:
 * así no pueden decir cosas distintas. Devuelve una lista de frases cortas.
 */
export function serviceDetails(it) {
  const out = [];
  if (it.kind === 'retainer') {
    if (it.hours_minutes) out.push(`${hoursText(it.hours_minutes)} por mes incluidas`);
    if (it.hours_minutes && it.rollover === 'next_month') out.push('Las horas que no se usan pasan al mes siguiente');
    else if (it.hours_minutes && it.rollover === 'capped') out.push(`Las horas que no se usan pasan al mes siguiente (hasta ${hoursText(it.hours_minutes)})`);
    else if (it.hours_minutes) out.push('Las horas que no se usan no se acumulan');
    if (it.adjust_index && it.adjust_index !== 'none') out.push(`Ajuste por ${ADJUST_TEXT[it.adjust_index] || it.adjust_index}${it.adjust_every_months ? ' cada ' + plural(it.adjust_every_months, 'mes', 'meses') : ''}`);
    if (it.duration_months) out.push(`Permanencia mínima: ${plural(it.duration_months, 'mes', 'meses')}`);
  } else if (it.hours_minutes) out.push(`${hoursText(it.hours_minutes)} estimadas`);
  return out;
}

/**
 * IVA de una propuesta. `tax_pct` es la alícuota que se SUMA al precio (nunca «incluido»): con 21, el total con IVA es precio × 1,21.
 * Con 0 los precios se presentan sin IVA («+ IVA»: se suma al facturar si corresponde).
 * Devuelve { mode: 'added' | 'none', pct, monthly: { net, tax, total }, one_off: { net, tax, total }, note }.
 */
export function taxBreakdown(totals, taxPct) {
  const pct = Number(taxPct) || 0, part = net => { const tax = Math.round((Number(net) || 0) * pct / 100); return { net: Number(net) || 0, tax, total: (Number(net) || 0) + tax }; };
  return { mode: pct > 0 ? 'added' : 'none', pct, monthly: part(totals.monthly_cents), one_off: part(totals.one_off_cents),
    note: pct > 0 ? `Los precios no incluyen IVA: se suma el ${nf.format(pct)} % (el total con IVA figura en el detalle).` : 'Los precios no incluyen IVA: se suma al facturar si corresponde.' };
}

// ---------------------------------------------------------------- piezas comunes de los documentos impresos (propuesta, factura, recibo, manual)
/** Datos de la agencia para el encabezado y el pie de TODOS los documentos: mismo sello, mismas líneas, mismo contacto. */
export function docAgency(tenant = {}, settings = {}) {
  const s = settings || {}, t = tenant || {};
  return { name: t.name || s.legal_name || '', logo_url: t.logo_url || t.logo || null, legal_name: s.legal_name || '', cuit: s.cuit || '', tax_condition: s.tax_condition || '',
    address: [s.address, s.city].filter(Boolean).join(', '), contact_email: s.contact_email || '', contact_phone: s.contact_phone || '', contact_whatsapp: s.contact_whatsapp || '',
    website: s.website || '', payment_instructions: s.payment_instructions || '', payment_link: s.payment_link || '', document_footer: s.document_footer || '' };
}
/** Texto entre comillas para `content:` de CSS (sin comillas, barras ni saltos que rompan la regla). */
export const cssString = s => '"' + String(s ?? '').replace(/[\\"]/g, ' ').replace(/[\r\n\f]+/g, ' ').trim() + '"';
/** Regla `@page` con el contexto del documento al pie de cada hoja y «Página N de M» (Chrome y Edge; en otros navegadores solo se ignora). */
export const pageFooterCss = (label, margin = '16mm 16mm 20mm') =>
  `@media print { @page { size: A4; margin: ${margin}; @bottom-left { content: ${cssString(label)}; font: 8pt system-ui, sans-serif; color: #555; } @bottom-right { content: "Página " counter(page) " de " counter(pages); font: 8pt system-ui, sans-serif; color: #555; } } }`;
/** Espera (hasta `ms`) a que el logo cargue o falle, para que no salga a medias en el PDF. Nunca rechaza. */
export function preloadImage(url, ms = 1500) {
  if (!url || typeof Image === 'undefined') return Promise.resolve(false);
  return new Promise(res => { const im = new Image(), done = ok => { clearTimeout(t); res(ok); }, t = setTimeout(() => done(false), ms); im.onload = () => done(true); im.onerror = () => done(false); im.src = url; });
}
