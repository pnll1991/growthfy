// Portal público del cliente: reglas puras (sin DOM ni red). Las usan la demo (js/portal/demo.js), la vista (js/portal/main.js)
// y los tests (tests/portal.test.mjs). La base (portal_get / portal_act, docs/DATA-MODEL.md → «Portal») aplica exactamente lo mismo.
import * as A from '../data/agency.js';
import { STRATEGY_TEXT_FIELDS, STRATEGY_LIST_FIELDS } from '../data/strategy.js';
import { esc } from '../data/text.js';

/** El único error para tokens desconocidos, revocados o vencidos (no revela cuál de los tres). */
export const GENERIC_ERROR = 'Este link no existe o ya no está disponible.';
export const RATE_LIMIT = 30;            // acciones por hora y por link
export const RATE_WINDOW_MS = 3600e3;
export const MAX_NAME = 120, MAX_COMMENT = 2000, MAX_EMAIL = 200;
export const ACTIONS = ['proposal_accept', 'proposal_reject', 'proposal_changes', 'content_approve', 'content_changes', 'content_comment', 'strategy_approve', 'strategy_comment'];
export const REVIEW_STATUSES = ['client_review', 'changes_requested'];
export const DONE_STATUSES = ['approved', 'scheduled', 'published'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const err = (message, code = '22023') => { const e = new Error(message); e.code = code; return e; };
const str = v => (v == null ? '' : String(v)).trim();

/** ¿El link sirve? (existe, no revocado, no vencido). `now` en ms. */
export function linkUsable(link, now = Date.now()) {
  if (!link || link.revoked_at) return false;
  if (link.expires_at && Date.parse(link.expires_at) < now) return false;
  return true;
}

/**
 * Valida y normaliza el payload de una acción. Devuelve el payload limpio o lanza un error con el texto para el cliente.
 * Mismos textos en la demo y en la base.
 */
export function validateAction(kind, action, payload = {}) {
  if (!ACTIONS.includes(action)) throw err('Esa acción no existe.');
  const isProposal = action.startsWith('proposal_'), isStrategy = action.startsWith('strategy_');
  if (isProposal ? kind !== 'proposal' : isStrategy ? kind !== 'portal' : !['content', 'portal'].includes(kind)) throw err('Esta acción no está disponible en este link.');
  const p = payload && typeof payload === 'object' ? payload : {};
  const name = str(p.name), email = str(p.email).toLowerCase(), comment = str(p.comment), reason = str(p.reason);
  const needName = !['proposal_reject', 'proposal_changes'].includes(action);
  if (needName && !name) throw err('Escribí tu nombre.');
  if (name.length > MAX_NAME) throw err(`El nombre puede tener hasta ${MAX_NAME} caracteres.`);
  if (action === 'proposal_accept') {
    if (!email || email.length > MAX_EMAIL || !EMAIL.test(email)) throw err('Revisá el email: tiene que ser como nombre@empresa.com.');
    return { name, email };
  }
  if (action === 'proposal_changes') {
    if (comment.length < 3) throw err('Contanos qué cambiarías (al menos 3 letras).');
    if (comment.length > MAX_COMMENT) throw err(`El comentario puede tener hasta ${MAX_COMMENT} caracteres.`);
    return { name: name || null, comment };
  }
  if (action === 'proposal_reject') {
    if (reason.length > MAX_COMMENT) throw err(`El motivo puede tener hasta ${MAX_COMMENT} caracteres.`);
    return { reason: reason || null };
  }
  if (action === 'strategy_approve') return { name };
  if (action === 'strategy_comment') {
    if (!comment) throw err('Escribí tu comentario.');
    if (comment.length > MAX_COMMENT) throw err(`El comentario puede tener hasta ${MAX_COMMENT} caracteres.`);
    return { name, comment };
  }
  const item_id = str(p.item_id);
  if (!item_id) throw err('Falta la pieza.');
  if (action === 'content_approve') return { item_id, name };
  if (!comment) throw err(action === 'content_changes' ? 'Contanos qué cambiarías.' : 'Escribí tu comentario.');
  if (comment.length > MAX_COMMENT) throw err(`El comentario puede tener hasta ${MAX_COMMENT} caracteres.`);
  return { item_id, name, comment };
}

/** ¿La propuesta se puede aceptar o rechazar? Devuelve null o el texto del error. */
export function proposalActionError(p, today) {
  const st = A.proposalDisplayStatus(p, today);
  if (p.superseded_at && !['accepted', 'rejected'].includes(st)) return 'Esta propuesta fue reemplazada: pedile el link nuevo a la agencia.';
  if (st === 'accepted') return 'Esta propuesta ya fue aceptada.';
  if (st === 'rejected') return 'Esta propuesta ya fue respondida.';
  if (st === 'expired') return 'Esta propuesta venció: pedile a la agencia una nueva.';
  if (!['sent', 'viewed'].includes(st)) return 'Esta propuesta todavía no está lista.';
  return null;
}
/** Una pieza se aprueba o se le piden cambios solo si está esperando al cliente. */
export const contentActionError = (item, action) =>
  action !== 'content_comment' && item.status !== 'client_review' ? 'Esta pieza ya no está esperando tu revisión.' : null;

/** La estrategia solo se aprueba si está esperando al cliente (in_review); se comenta siempre que esté visible. */
export function strategyActionError(s, action) {
  if (!s || s.share_in_portal === false) return 'Esta estrategia ya no está disponible. Recargá la página.';
  if (action === 'strategy_approve' && s.status !== 'in_review') return s.status === 'approved' ? 'Esta estrategia ya está aprobada.' : 'Esta estrategia todavía no está lista para aprobar.';
  return null;
}
/** Texto de la actividad del cliente que deja un comentario sobre la estrategia. */
export const strategyCommentText = (name, comment) => `Comentario de ${name} sobre la estrategia: ${comment}`;
/**
 * Estrategia que ve el cliente (portal_get → strategy): los campos de contenido sin las notas internas, más status, approved_at, version y
 * updated_at. null si no tiene o si no se comparte. Los links que no son https se descartan.
 */
export function portalStrategy(s) {
  if (!s || s.share_in_portal === false) return null;
  const out = {};
  for (const k of STRATEGY_TEXT_FIELDS) if (k !== 'notes') out[k] = s[k] ?? null;
  for (const k of STRATEGY_LIST_FIELDS) out[k] = Array.isArray(s[k]) ? s[k].map(x => ({ ...x })) : [];
  out.assets = out.assets.filter(a => safeUrl(a.url));
  for (const k of ['typography', 'competitors']) out[k] = out[k].map(x => ({ ...x, url: safeUrl(x.url) || null }));
  return { ...out, status: s.status, approved_at: s.approved_at ?? null, version: s.version, updated_at: s.updated_at ?? null };
}

/** Límite de acciones: `stamps` = instantes (ms) de las acciones previas del link. */
export function rateLimited(stamps, now = Date.now()) { return stamps.filter(t => now - t < RATE_WINDOW_MS).length >= RATE_LIMIT; }

/** Piezas que ve el cliente: las que esperan su revisión y las aprobadas/publicadas de los últimos 30 días y los próximos 60. */
export function visibleContent(item, today) {
  if (REVIEW_STATUSES.includes(item.status)) return true;
  if (!DONE_STATUSES.includes(item.status) || !item.publish_on) return false;
  return item.publish_on >= A.addDays(today, -30) && item.publish_on <= A.addDays(today, 60);
}

/**
 * Arma la respuesta de `portal_get` (docs/DATA-MODEL.md → «Portal: forma de portal_get») a partir de las tablas.
 * `t` = { tenant, settings, clients, members, projects, project_fee, time_entry, invoice, proposal, proposal_item, deal, content_item, content_comment, kpi_snapshot }.
 * Nunca incluye costos, márgenes, horas por persona ni datos de otros clientes.
 */
/** ¿La agencia usa el módulo Horas? (`enabled_modules` null = todos). */
export const hoursEnabled = settings => !settings?.enabled_modules || settings.enabled_modules.includes('time');
/**
 * Entregables de un proyecto para el cliente: { planned, done, pct, items: [{ name, quantity, done }] }; null si no tiene.
 * Mensual: lo entregado en el mes. Puntual: lo entregado hasta el mes. Sin ritmo ni personas (private.portal_deliverables).
 */
export function portalDeliverables(project, period, deliverables, logs) {
  const mine = deliverables.filter(d => d.project_id === project.id), ids = new Set(mine.map(d => d.id));
  const d = A.deliverableProgress(project, period, mine, logs.filter(l => ids.has(l.deliverable_id)));
  return d.planned ? { planned: d.planned, done: d.done, pct: d.pct, items: d.items.map(i => ({ name: i.name, quantity: i.quantity, done: i.done })) } : null;
}

export function buildPortal(link, t, today) {
  const out = {
    kind: link.kind,
    agency: { name: t.tenant?.name || '', logo_url: t.tenant?.logo_url || null, legal_name: t.settings?.legal_name || null, cuit: t.settings?.cuit || null,
      contact_email: t.settings?.contact_email || null, contact_phone: t.settings?.contact_phone || null, contact_whatsapp: t.settings?.contact_whatsapp || null,
      website: safeUrl(t.settings?.website) || null, payment_instructions: t.settings?.payment_instructions || null, payment_link: safeUrl(t.settings?.payment_link) || null,
      document_footer: t.settings?.document_footer || null, hours_enabled: hoursEnabled(t.settings) },
    client: null,
  };
  const hours = out.agency.hours_enabled;
  let clientId = link.client_id;
  if (link.kind === 'proposal') {
    const p = t.proposal.find(x => x.id === link.proposal_id);
    const deal = p?.deal_id ? t.deal.find(d => d.id === p.deal_id) : null;
    clientId = p?.client_id || deal?.client_id || null;
    const cl = clientId && t.clients.find(c => c.id === clientId);
    out.client = { id: cl?.id || null, name: cl?.name || deal?.company_name || '' };
    const items = t.proposal_item.filter(i => i.proposal_id === p.id).sort((a, b) => a.position - b.position)
      .map(i => ({ kind: i.kind, title: i.title, description: i.description ?? null, quantity: Number(i.quantity ?? 1), unit_cents: i.unit_cents, amount_cents: i.amount_cents,
        hours_minutes: hours ? i.hours_minutes ?? null : null, duration_months: i.duration_months ?? null, rollover: hours ? i.rollover ?? null : null,
        adjust_index: i.adjust_index ?? null, adjust_every_months: i.adjust_every_months ?? null }));
    out.proposal = { id: p.id, number: p.number, title: p.title, status: A.proposalDisplayStatus(p, today), currency: p.currency, valid_until: p.valid_until,
      intro: p.intro ?? null, terms: p.terms ?? null, tax_pct: Number(p.tax_pct) || 0, ...A.proposalTotals(items), items,
      accepted_at: p.accepted_at ?? null, accepted_by_name: p.accepted_by_name ?? null, accepted_by_email: p.accepted_by_email ?? null,
      changes_requested_at: p.changes_requested_at ?? null, superseded: !!p.superseded_at };
    return out;
  }
  const cl = t.clients.find(c => c.id === clientId);
  out.client = { id: cl?.id || null, name: cl?.name || '' };
  const memberName = id => t.members.find(m => m.id === id)?.name || out.agency.name;
  out.content = t.content_item.filter(i => i.client_id === clientId && visibleContent(i, today))
    .sort((a, b) => String(a.publish_on || '9999').localeCompare(String(b.publish_on || '9999')) || String(a.publish_time || '').localeCompare(String(b.publish_time || '')))
    .map(i => {
      const primaryUrl = safeUrl(i.asset_url) || null;
      const listUrls = Array.isArray(i.asset_urls) ? i.asset_urls.map(safeUrl).filter(Boolean).slice(0, 20) : [];
      const asset_urls = listUrls.length ? listUrls : (primaryUrl ? [primaryUrl] : []);
      return {
        id: i.id, title: i.title, channel: i.channel, format: i.format, publish_on: i.publish_on ?? null, publish_time: i.publish_time ? String(i.publish_time).slice(0, 5) : null,
        status: i.status, copy: i.copy ?? null, asset_url: primaryUrl || asset_urls[0] || null, asset_urls, approved_at: i.approved_at ?? null, approved_by_name: i.approved_by_name ?? null,
        comments: t.content_comment.filter(c => c.content_item_id === i.id).sort((a, b) => a.created_at.localeCompare(b.created_at))
          .map(c => ({ author: c.member_id ? memberName(c.member_id) : (c.author_name || ''), from_agency: !!c.member_id, kind: c.kind, body: c.body ?? null, created_at: c.created_at })),
      };
    });
  if (link.kind !== 'portal') return out;
  out.strategy = portalStrategy((t.client_strategy || []).find(s => s.client_id === clientId));

  const period = A.periodOf(today);
  out.projects = t.projects.filter(p => p.client_id === clientId && p.status === 'active' && !p.archived_at && (p.kind !== 'retainer' || A.retainerRunsIn(p, period)))
    .map(p => {
      if (p.kind === 'retainer') {
        const r = A.retainerPeriod(p, period, t.time_entry, { today, fees: t.project_fee });
        return { id: p.id, name: p.name, kind: p.kind, period, included: r.included, used: r.used, available: r.available, status: p.status };
      }
      const b = A.oneOffBudget(p, t.time_entry);
      return { id: p.id, name: p.name, kind: p.kind, period: null, included: b.budget, used: b.used, available: b.budget, status: p.status };
    }).map(row => ({ ...row, ...(hours ? {} : { included: null, used: null, available: null }),   // sin el módulo Horas el cliente no recibe horas
      deliverables: portalDeliverables(t.projects.find(p => p.id === row.id), period, t.project_deliverable || [], t.deliverable_log || []) })).sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'es') : a.kind === 'retainer' ? -1 : 1));
  const since = A.addMonths(period, -6);
  out.invoices = t.invoice.filter(i => i.client_id === clientId && ['issued', 'paid'].includes(i.status) && i.issue_date && i.issue_date >= since)
    .sort((a, b) => b.issue_date.localeCompare(a.issue_date) || (b.number || 0) - (a.number || 0))
    .map(i => ({ id: i.id, number: i.number, fiscal_type: i.fiscal_type, fiscal_number: i.fiscal_number ?? null, issue_date: i.issue_date, due_date: i.due_date ?? null,
      currency: i.currency, total_cents: i.total_cents, balance_cents: A.balanceOf(i), status: A.invoiceDisplayStatus(i, today),
      subtotal_cents: i.subtotal_cents ?? i.total_cents, tax_pct: Number(i.tax_pct) || 0, tax_cents: i.tax_cents ?? 0, paid_at: i.paid_at ?? null,
      lines: (t.invoice_line || []).filter(l => l.invoice_id === i.id).map(l => ({ description: l.description, quantity: Number(l.quantity ?? 1), unit_cents: l.unit_cents, amount_cents: l.amount_cents })) }));
  out.kpis = t.kpi_snapshot.filter(k => k.client_id === clientId && k.period >= since && k.period < period)
    .sort((a, b) => a.period.localeCompare(b.period) || a.channel.localeCompare(b.channel))
    .map(k => ({ period: k.period, channel: k.channel, spend_cents: k.spend_cents ?? null, currency: k.currency, impressions: k.impressions ?? null, clicks: k.clicks ?? null,
      leads: k.leads ?? null, conversions: k.conversions ?? null, revenue_cents: k.revenue_cents ?? null, sessions: k.sessions ?? null }));
  return out;
}

// ---------------------------------------------------------------- vista
/** Solo enlaces https (los assets son links a Drive / Canva / Figma o imágenes en Storage). */
export function safeUrl(u) { try { const x = new URL(String(u || '').trim()); return x.protocol === 'https:' ? x.href : ''; } catch { return ''; } }

/** Extrae las URLs seguras de diseño de una pieza del portal (galería o link individual). */
export function portalAssetUrls(item) {
  if (!item || typeof item !== 'object') return [];
  const raw = Array.isArray(item.asset_urls) && item.asset_urls.length ? item.asset_urls : (item.asset_url ? [item.asset_url] : []);
  const seen = new Set();
  const out = [];
  for (const u of raw) {
    const s = safeUrl(u);
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

/** Detecta si una URL segura corresponde a una imagen que se puede previsualizar inline en el portal. */
export function isPortalImageUrl(u) {
  const s = safeUrl(u);
  if (!s) return false;
  if (/\/storage\/v1\/object\/(sign|public)\//i.test(s)) return !/\.(mp4|mov|webm|pdf)(\?|#|$)/i.test(s);
  return /\.(png|jpe?g|webp|gif|avif|svg)(\?|#|$)/i.test(s);
}
/**
 * Markdown simple y seguro: párrafos (separados por una línea en blanco), listas con «- » y saltos de línea. Todo se escapa:
 * no pasa HTML, ni enlaces, ni imágenes.
 */
export function simpleMarkdown(text) {
  const out = [];
  for (const block of String(text ?? '').replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const lines = block.split('\n').map(l => l.trimEnd()).filter(l => l.trim());
    if (!lines.length) continue;
    let para = [], list = [];
    const flushP = () => { if (para.length) out.push('<p>' + para.map(esc).join('<br>') + '</p>'); para = []; };
    const flushL = () => { if (list.length) out.push('<ul>' + list.map(l => '<li>' + esc(l) + '</li>').join('') + '</ul>'); list = []; };
    for (const l of lines) {
      const m = l.match(/^\s*[-•*]\s+(.*)$/);
      if (m) { flushP(); list.push(m[1]); } else { flushL(); para.push(l.trim()); }
    }
    flushP(); flushL();
  }
  return out.join('');
}

/** Piezas en tres grupos: las que esperan al cliente, las que espera la agencia (ya pidió cambios) y las aprobadas / publicadas. */
export function groupContent(list = []) {
  return { review: list.filter(i => i.status === 'client_review'), waiting: list.filter(i => i.status === 'changes_requested'), done: list.filter(i => DONE_STATUSES.includes(i.status)) };
}

/**
 * KPIs por canal: [{ channel, currency, rows: [{ period, ...snapshot, ...derivados }], total }] con los derivados de A.kpiDerived.
 * Cada canal tiene una sola moneda (si un canal mezcla monedas, se separa en dos grupos: nunca se suman monedas distintas).
 */
export function kpiByChannel(kpis = []) {
  const groups = new Map();
  for (const k of kpis) {
    const key = k.channel + '|' + k.currency;
    if (!groups.has(key)) groups.set(key, { channel: k.channel, currency: k.currency, rows: [] });
    groups.get(key).rows.push({ ...k, ...A.kpiDerived(k) });
  }
  return [...groups.values()].map(g => { const s = A.kpiSum(g.rows); return { ...g, rows: g.rows.sort((a, b) => a.period.localeCompare(b.period)), total: { ...s, ...A.kpiDerived(s) } }; });
}

/** Clave de localStorage para recordar el nombre de quien firma en este link, sin guardar el token (hash FNV-1a). */
export function nameKey(token) {
  let h = 0x811c9dc5; for (const c of String(token)) { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return 'gf-portal-name-' + h.toString(36);
}
