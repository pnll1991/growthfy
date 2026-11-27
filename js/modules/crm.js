// Módulo Oportunidades (Comercial): pipeline en tablero (arrastrar entre etapas y dentro de cada columna), lista ordenable,
// KPIs del pipeline en moneda de reporte, panel de la oportunidad con actividad y propuestas, ganar (crea el cliente) y perder (con motivo).
//
// Permisos (la base los vuelve a validar; la demo aplica las mismas reglas y mensajes):
//  * crm:view → ve el pipeline, la actividad y las propuestas.
//  * crm:manage → crea, edita, mueve (RPC move_deal), archiva y carga actividad. Crear el cliente al ganar pide además clientes:manage.
//  * crm:manage + agencia:manage (dueño o dirección) → elimina para siempre, archivada o no (RPC delete_deal; una ganada no: se archiva).
// Los cálculos del pipeline son los de js/data/agency.js (STAGE_PROBABILITY, isOpenDeal, pipelineStats, convert).
import { app, emitChange, cfg, demo, db, check, store, helpers, register, instanceOf, LABELS, CURRENCIES, guardDialog, closeGuarded, focusFirstError, shortcutBlocked, tabFromKey } from '../core.js';
import { table, requirePerm, demoHas, demoSettings, delay, fail, demoMeId, nowIso, demoToday, vfail } from '../demo/db.js';
import * as A from '../data/agency.js';
import { dragCard } from '../drag.js';
import { waLink, telHref, textOrNull } from '../data/text.js';
import { newClientFromDeal } from '../data/proposals.js';
import { insertClientFromDeal, linkDealActivities } from '../demo/convert.js';
import { CRM_ADMIN, isCrmAdmin, dealDeleteImpact, dealDeleteText, dealBlockedText, dealConfirmText, confirmsName, proposalAccepted, NO_DEAL_DELETE, MIGRATION as DELETE_MIGRATION } from '../data/delete.js';

const VIEW = 'crm:view', MANAGE = 'crm:manage';
const NO_VIEW = 'No tenés permiso para ver oportunidades.';
const NO_EDIT = 'No tenés permiso para editar oportunidades.';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const OPEN_STAGES = ['lead', 'qualified', 'proposal', 'negotiation'];
export const CLOSED_STAGES = ['won', 'lost'];
export const STAGES = [...OPEN_STAGES, ...CLOSED_STAGES];
const SOURCES = Object.keys(LABELS.dealSource), KINDS = Object.keys(LABELS.valueKind), REASONS = Object.keys(LABELS.lostReason);
const ACT_KINDS = Object.keys(LABELS.activityKind);
export const STALE_DAYS = 14;

// ---------------------------------------------------------------- funciones puras (tests/crm.test.mjs)
/** Posición (double precision) para dejar una tarjeta entre `prev` y `next` (cualquiera puede faltar). */
export function positionBetween(prev, next) {
  const a = prev?.position, b = next?.position;
  if (a == null && b == null) return 0;
  if (a == null) return b - 1;
  if (b == null) return a + 1;
  return (a + b) / 2;
}
/** Probabilidad al cambiar de etapa: ganado 100, perdido 0; si nunca se tocó (igual a la de su etapa), la de la etapa nueva. */
export function probabilityFor(deal, stage) {
  if (stage === 'won' || stage === 'lost') return A.STAGE_PROBABILITY[stage];
  const p = Number(deal?.probability);
  const untouched = !Number.isFinite(p) || p === A.STAGE_PROBABILITY[deal?.stage];
  return untouched ? A.STAGE_PROBABILITY[stage] : p;
}
/** Motivo de pérdida tal como se guarda: «precio» o «precio: eligieron un freelancer». */
export function composeLostReason(code, detail) {
  const c = String(code || '').trim(), d = String(detail || '').trim();
  if (!c) return d || null;
  return d ? `${c}: ${d}` : c;
}
/** Al revés: { code, detail, label } para mostrar. */
export function parseLostReason(v) {
  const s = String(v || '').trim(); if (!s) return { code: '', detail: '', label: '' };
  const i = s.indexOf(':'), head = (i >= 0 ? s.slice(0, i) : s).trim(), rest = i >= 0 ? s.slice(i + 1).trim() : '';
  if (REASONS.includes(head)) return { code: head, detail: rest, label: LABELS.lostReason[head] + (rest ? ' · ' + rest : '') };
  return { code: 'otro', detail: s, label: s };
}
/** Valida un movimiento (lo mismo que move_deal). Devuelve el mensaje o ''. */
export function validateMove(deal, stage, lostReason) {
  if (!STAGES.includes(stage)) return 'Elegí una etapa válida.';
  if (deal?.archived_at) return 'La oportunidad está archivada: restaurala para moverla.';
  if (stage === 'lost' && !String(lostReason || '').trim()) return 'Para marcarla como perdida indicá el motivo.';
  return '';
}
/** Cambios que aplica move_deal: etapa, orden, probabilidad y fechas de cierre. */
export function movePatch(deal, stage, position, lostReason, now = new Date().toISOString()) {
  const p = { stage, position, probability: probabilityFor(deal, stage) };
  if (stage === 'won') Object.assign(p, { won_at: deal.stage === 'won' && deal.won_at ? deal.won_at : now, lost_at: null, lost_reason: null });
  else if (stage === 'lost') Object.assign(p, { lost_at: deal.stage === 'lost' && deal.lost_at ? deal.lost_at : now, won_at: null, lost_reason: String(lostReason).trim() });
  else Object.assign(p, { won_at: null, lost_at: null, lost_reason: null });
  return p;
}
/** Fila de `deal` lista para guardar a partir del formulario (sin etapa: la etapa se cambia con move_deal). */
export function normalizeDeal(d) {
  const value = typeof d.value_cents === 'number' ? d.value_cents : A.toCents(d.value);
  const prob = d.probability === '' || d.probability == null ? null : Number(d.probability);
  return {
    title: textOrNull(d.title), client_id: d.client_id || null, company_name: textOrNull(d.company_name), contact_name: textOrNull(d.contact_name),
    contact_email: textOrNull(d.contact_email)?.toLowerCase() || null, contact_phone: textOrNull(d.contact_phone), source: d.source || 'other',
    value_cents: value == null ? 0 : value, currency: (textOrNull(d.currency) || 'USD').toUpperCase(), value_kind: d.value_kind || 'monthly',
    probability: prob, expected_close_on: d.expected_close_on || null, owner_id: d.owner_id || null, notes: textOrNull(d.notes),
  };
}
/** Todos los problemas de una fila normalizada, en el orden de la pantalla: [{ field, message }]. */
export function dealIssues(r) {
  const out = [], add = (field, message) => out.push({ field, message });
  if (!r.title || r.title.length < 2) add('title', 'Escribí el título de la oportunidad (al menos 2 caracteres).');
  else if (r.title.length > 200) add('title', 'El título puede tener hasta 200 caracteres.');
  if (!r.client_id && !r.company_name) add('company_name', 'Elegí un cliente existente o escribí el nombre de la empresa.');
  else if (r.company_name && r.company_name.length > 160) add('company_name', 'El nombre de la empresa puede tener hasta 160 caracteres.');
  if (r.contact_name && r.contact_name.length > 120) add('contact_name', 'El nombre del contacto puede tener hasta 120 caracteres.');
  if (r.contact_email && !EMAIL.test(r.contact_email)) add('contact_email', 'Revisá el email: tiene que ser como nombre@empresa.com.');
  if (r.contact_phone && r.contact_phone.replace(/\D/g, '').length < 6) add('contact_phone', 'Revisá el teléfono: tiene muy pocos dígitos.');
  if (!SOURCES.includes(r.source)) add('source', 'Elegí de dónde vino la oportunidad.');
  if (!Number.isInteger(r.value_cents) || r.value_cents < 0) add('value', 'El valor tiene que ser un número mayor o igual a 0.');
  if (!/^[A-Z]{3}$/.test(r.currency || '')) add('currency', 'Elegí la moneda.');
  if (!KINDS.includes(r.value_kind)) add('value_kind', 'Elegí si el valor es mensual o puntual.');
  if (r.probability == null || !Number.isInteger(r.probability) || r.probability < 0 || r.probability > 100) add('probability', 'La probabilidad va de 0 a 100 (número entero).');
  if (r.notes && r.notes.length > 4000) add('notes', 'Las notas pueden tener hasta 4000 caracteres.');
  return out;
}
/** Valida una fila normalizada. Devuelve el primer problema { field, message } o null. */
export const validateDeal = r => dealIssues(r)[0] || null;
export function validateDealActivity(a, now = Date.now()) {
  const body = String(a.body ?? '').trim();
  if (!ACT_KINDS.includes(a.kind)) return 'Elegí el tipo de registro.';
  if (!body) return 'Escribí qué pasó (un resumen alcanza).';
  if (body.length > 4000) return 'El registro puede tener hasta 4000 caracteres.';
  const t = Date.parse(a.happened_at);
  if (!Number.isFinite(t)) return 'Revisá la fecha y la hora.';
  if (t > now + 5 * 60e3) return 'La fecha no puede ser futura.';
  return '';
}
/** Días sin actividad (last_activity_at o, si no hay, created_at). */
export function idleDays(deal, today) {
  const last = String(deal.last_activity_at || deal.created_at || today).slice(0, 10);
  return Math.max(0, A.dayNum(today) - A.dayNum(last));
}
/** ¿Abierta y sin actividad hace más de 14 días? (regla deal_stale) */
export const isStale = (deal, today) => A.isOpenDeal(deal) && idleDays(deal, today) > STALE_DAYS;
/** ¿Abierta con la fecha de cierre pasada? (regla deal_close_overdue) */
export const isCloseOverdue = (deal, today) => A.isOpenDeal(deal) && !!deal.expected_close_on && deal.expected_close_on < today;
const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
/** ¿Coincide con la búsqueda? (título, empresa, cliente, contacto o su email) */
export function matchDeal(d, q, clientName = '') {
  q = fold(q).trim(); if (!q) return true;
  return [d.title, d.company_name, clientName, d.contact_name, d.contact_email].some(v => fold(v).includes(q));
}
/** Monedas de las oportunidades que no se pueden convertir a `currency` en `date`. */
export function missingCurrencies(deals, currency, { rates = [], base = 'ARS', date }) {
  return [...new Set(deals.map(d => d.currency))].filter(c => c && A.convert(100, c, currency, { rates, date, base }) == null).sort();
}
/**
 * KPIs de la franja superior, en `currency`. Lo mensual y lo puntual van siempre separados (nunca se suman: US$ 1.800/mes no es lo mismo que US$ 1.800 una vez).
 * Ganadas y perdidas cuentan aunque estén archivadas (la misma regla que Reportes); la ventana es explícita: `window_days` días hasta hoy.
 */
export const WIN_WINDOW_DAYS = 90;
export function pipelineKpis(deals, currency, { rates = [], base = 'ARS', today }) {
  const ctx = { rates, base, today };
  const foreign = d => d.currency && d.currency !== currency;
  const open = A.pipelineStats(deals, currency, ctx);
  const month = A.pipelineStats(deals, currency, { ...ctx, from: A.periodOf(today), to: today });
  const win = A.pipelineStats(deals, currency, { ...ctx, from: A.addDays(today, -WIN_WINDOW_DAYS), to: today });
  return {
    open_count: open.open_count, open_monthly_cents: open.open_monthly_cents, open_one_off_cents: open.open_one_off_cents,
    weighted_monthly_cents: open.weighted_monthly_cents, weighted_one_off_cents: open.weighted_one_off_cents,
    won_month_monthly_cents: month.won_monthly_cents, won_month_one_off_cents: month.won_one_off_cents, won_month_count: month.won_count,
    win_rate_pct: win.win_rate_pct, won_90: win.won_count, closed_90: win.won_count + win.lost_count, avg_days_to_close: win.avg_days_to_close,
    window_days: WIN_WINDOW_DAYS, window_from: A.addDays(today, -WIN_WINDOW_DAYS),
    missing_fx: open.missing_fx || month.missing_fx || win.missing_fx,
    // «≈» delante de las cifras que suman montos convertidos de otra moneda (igual que el total de cada columna)
    open_approx: deals.some(d => A.isOpenDeal(d) && foreign(d)),
    won_month_approx: deals.some(d => d.stage === 'won' && foreign(d) && String(d.won_at || '').slice(0, 10) >= A.periodOf(today) && String(d.won_at || '').slice(0, 10) <= today),
  };
}
/** Total de una columna: cantidad, valor mensual y puntual por separado y ponderado (los cerrados: solo valor). `approx`: hay montos convertidos de otra moneda. */
export function columnStats(list, stage, currency, { rates = [], base = 'ARS', today }) {
  const approx = list.some(d => d.currency && d.currency !== currency);
  if (OPEN_STAGES.includes(stage)) {
    const s = A.pipelineStats(list, currency, { rates, base, today });
    return { count: list.length, monthly_cents: s.open_monthly_cents, one_off_cents: s.open_one_off_cents, weighted_monthly_cents: s.weighted_monthly_cents,
      weighted_one_off_cents: s.weighted_one_off_cents, approx, missing_fx: s.missing_fx };
  }
  let missing_fx = false;
  const sumKind = one => A.sum(list.filter(d => (d.value_kind === 'one_off') === one), d => { const v = A.convert(Number(d.value_cents) || 0, d.currency, currency, { rates, date: today, base }); if (v == null) { missing_fx = true; return 0; } return v; });
  return { count: list.length, monthly_cents: sumKind(false), one_off_cents: sumKind(true), weighted_monthly_cents: null, weighted_one_off_cents: null, approx, missing_fx };
}
/**
 * Lo que dice la propuesta vigente de la oportunidad frente a su valor estimado. Devuelve null si no hay propuesta vigente o coinciden.
 * La oportunidad guarda un solo valor (mensual o única vez): se propone el mensual y, si no hay, el de única vez. Ignora las rechazadas y las vencidas.
 */
export function proposalValueDiff(deal, proposals, today) {
  if (!deal || !A.isOpenDeal(deal) && deal.stage !== 'won') return null;
  const list = (proposals || []).filter(p => p.deal_id === deal.id && ['draft', 'sent', 'viewed', 'accepted'].includes(A.proposalDisplayStatus(p, today)))
    .sort((a, b) => (b.number || 0) - (a.number || 0));
  const p = list[0]; if (!p) return null;
  const monthly = Number(p.monthly_cents) || 0, oneOff = Number(p.one_off_cents) || 0;
  if (!monthly && !oneOff) return null;
  const kind = monthly ? 'monthly' : 'one_off', cents = monthly || oneOff;
  const same = p.currency === deal.currency && deal.value_kind === kind && Number(deal.value_cents) === cents;
  if (same) return null;
  return { proposal: p, value_cents: cents, value_kind: kind, currency: p.currency, monthly_cents: monthly, one_off_cents: oneOff, drops_one_off: !!(monthly && oneOff) };
}
/** Totales por moneda original de una lista de oportunidades: [{ currency, monthly_cents, one_off_cents }] (solo las que no están en `currency`). */
export function foreignTotals(list, currency) {
  const m = new Map();
  for (const d of list) {
    if (!d.currency || d.currency === currency) continue;
    const g = m.get(d.currency) || { currency: d.currency, monthly_cents: 0, one_off_cents: 0 };
    g[d.value_kind === 'one_off' ? 'one_off_cents' : 'monthly_cents'] += Number(d.value_cents) || 0; m.set(d.currency, g);
  }
  return [...m.values()];
}
/** Cliente a crear al ganar una oportunidad sin cliente (como accept_proposal). */
// Cliente nuevo desde una oportunidad: la misma regla que la base (win_deal / accept_proposal) y que Propuestas.
export const clientFromDeal = d => newClientFromDeal(d, { currency: d.currency });

// ---------------------------------------------------------------- API real (Supabase)
const PROPOSAL_COLS = 'id, deal_id, client_id, number, title, status, currency, valid_until, monthly_cents, one_off_cents, created_at';
const realApi = {
  async board(tid) {
    const [deals, members, clients, proposals, rates] = await Promise.all([
      db.from('deal').select('*').eq('tenant_id', tid).order('position'),
      db.from(app().memberTable).select('id, name, title, active').eq('tenant_id', tid).eq('kind', 'human').order('name'),   // sin los agentes de IA
      app().has('clientes:view') ? db.from('client').select('id, name, currency, archived_at').eq('tenant_id', tid).eq('is_internal', false).order('name') : null,
      db.from('proposal').select(PROPOSAL_COLS).eq('tenant_id', tid).not('deal_id', 'is', null),
      db.from('fx_rate').select('currency, on_date, rate').eq('tenant_id', tid),
    ]);
    return { deals: check(deals), members: members.error ? [] : members.data, clients: clients && !clients.error ? clients.data : [],
      proposals: proposals.error ? [] : proposals.data, rates: rates.error ? [] : rates.data };
  },
  async create(tid, row) { return check(await db.from('deal').insert({ ...row, tenant_id: tid }).select().single()); },
  async update(tid, id, row) { return check(await db.from('deal').update(row).eq('tenant_id', tid).eq('id', id).select().single()); },
  async move(tid, id, stage, position, lostReason) {
    check(await db.rpc('move_deal', { p_deal_id: id, p_stage: stage, p_position: position, p_lost_reason: lostReason || null }));
    return check(await db.from('deal').select('*').eq('tenant_id', tid).eq('id', id).single());
  },
  /** Ganar: move_deal y, si se pide, crear el cliente (con su contacto) y colgarle la oportunidad. */
  /** Ganar en una sola transacción (RPC win_deal): mueve el deal y, si se pide, crea el cliente con su contacto principal. */
  async win(tid, id, position, { createClient } = {}) {
    const r = check(await db.rpc('win_deal', { p_deal_id: id, p_position: position, p_create_client: !!createClient }));
    return { deal: r.deal, client: r.client || null };
  },
  async setArchived(tid, id, archived) { return check(await db.from('deal').update({ archived_at: archived ? new Date().toISOString() : null }).eq('tenant_id', tid).eq('id', id).select().single()); },
  async activity(tid, id) { return check(await db.from('activity').select('*').eq('tenant_id', tid).eq('deal_id', id).order('happened_at', { ascending: false }).limit(200)); },
  async addActivity(tid, row, meId) {
    // last_activity_at lo actualiza un trigger de la base
    return check(await db.from('activity').insert({ ...row, client_id: null, tenant_id: tid, author_id: meId }).select().single());
  },
  async reload(tid, id) { return check(await db.from('deal').select('*').eq('tenant_id', tid).eq('id', id).single()); },
  async deletePreview(tid, id) { return check(await db.rpc('deal_delete_preview', { p_id: id })); },
  async remove(tid, id, confirm) { return check(await db.rpc('delete_deal', { p_id: id, p_confirm: confirm || null })); },
};

// ---------------------------------------------------------------- API de la demo (mismas reglas y mensajes)
const own = id => { const r = table('deal').get(id); if (!r) fail('No existe o no tenés acceso.', 'P0002'); return r; };
const demoApi = {
  async board() {
    await delay(); requirePerm(VIEW, NO_VIEW);
    return {
      deals: table('deal').list(),
      members: table('member').list(m => m.kind !== 'ai').map(({ id, name, title, active }) => ({ id, name, title, active })).sort((a, b) => a.name.localeCompare(b.name, 'es')),
      clients: demoHas('clientes:view') ? table('client').list(c => !c.is_internal).map(({ id, name, currency, archived_at }) => ({ id, name, currency, archived_at })) : [],
      proposals: table('proposal').list(p => p.deal_id).map(({ id, deal_id, client_id, number, title, status, currency, valid_until, monthly_cents, one_off_cents, created_at }) =>
        ({ id, deal_id, client_id, number, title, status, currency, valid_until, monthly_cents, one_off_cents, created_at })),
      rates: table('fx_rate').list(),
    };
  },
  async create(_, row) {
    await delay(); requirePerm(MANAGE, NO_EDIT); vfail(validateDeal(row));
    if (!OPEN_STAGES.includes(row.stage)) fail('Una oportunidad nueva arranca en una etapa abierta.');
    if (row.client_id && !table('client').get(row.client_id)) fail('El cliente elegido no existe.', 'P0002');
    return table('deal').insert({ lost_reason: null, won_at: null, lost_at: null, last_activity_at: null, archived_at: null, ...row });
  },
  async update(_, id, row) {
    await delay(); requirePerm(MANAGE, NO_EDIT); const d = own(id);
    if (d.archived_at) fail('La oportunidad está archivada: restaurala para editarla.');
    vfail(validateDeal(row)); return table('deal').update(id, row);
  },
  async move(_, id, stage, position, lostReason) {
    await delay(160); requirePerm(MANAGE, NO_EDIT); const d = own(id);
    vfail(validateMove(d, stage, lostReason));
    if (!Number.isFinite(position)) fail('Posición inválida.');
    return table('deal').update(id, movePatch(d, stage, position, lostReason));
  },
  async win(_, id, position, { createClient } = {}) {
    await delay(220); requirePerm(MANAGE, NO_EDIT); const d = own(id);
    vfail(validateMove(d, 'won'));
    const makeClient = createClient && !d.client_id;
    if (makeClient) {
      requirePerm('clientes:manage', 'No tenés permiso para crear clientes: pedile a quien administra la agencia «Crear y editar clientes».');
      if (!clientFromDeal(d).name) fail('Falta el nombre de la empresa para crear el cliente.');
    }
    // todo junto o nada: las validaciones van antes de escribir
    let client = null;
    if (makeClient) {
      client = insertClientFromDeal(d, { currency: d.currency, today: demoToday() });   // misma regla que win_deal y accept_proposal
    }
    const deal = table('deal').update(id, { ...movePatch(d, 'won', position), ...(client ? { client_id: client.id } : {}) });
    if (deal.client_id) linkDealActivities(id, deal.client_id);
    return { deal, client };
  },
  async setArchived(_, id, archived) { await delay(150); requirePerm(MANAGE, NO_EDIT); own(id); return table('deal').update(id, { archived_at: archived ? nowIso() : null }); },
  async activity(_, id) {
    await delay(140); requirePerm(VIEW, NO_VIEW);
    return table('activity').list(a => a.deal_id === id).sort((a, b) => String(b.happened_at).localeCompare(String(a.happened_at)));
  },
  async addActivity(_, row) {
    await delay(); requirePerm(MANAGE, NO_EDIT); own(row.deal_id); vfail(validateDealActivity(row));
    const a = table('activity').insert({ ...row, client_id: null, author_id: demoMeId() });
    // lo mismo que el trigger de la base: la actividad más reciente manda
    const d = own(row.deal_id);
    if (!d.last_activity_at || a.happened_at > d.last_activity_at) table('deal').update(d.id, { last_activity_at: a.happened_at });
    return a;
  },
  async reload(_, id) { await delay(40); return own(id); },
  async deletePreview(_, id) { await delay(120); CRM_ADMIN.forEach(p => requirePerm(p, NO_DEAL_DELETE)); return demoDealImpact(id); },
  async remove(_, id, confirm) {
    await delay(150); CRM_ADMIN.forEach(p => requirePerm(p, NO_DEAL_DELETE));
    const imp = demoDealImpact(id), d = own(id);
    if (!imp.can_delete) fail(dealBlockedText(imp), '23503');
    if (imp.confirm_required && !confirmsName(confirm, d.title)) fail(dealConfirmText(d.title), '22023');
    // Lo mismo que delete_deal: las propuestas no aceptadas con ítems y links; las aceptadas y la actividad del cliente quedan sin oportunidad.
    const drop = (t, pred) => table(t).list(pred).forEach(x => table(t).remove(x.id));
    const props = new Set(table('proposal').list(p => p.deal_id === id && !proposalAccepted(p)).map(p => p.id));
    drop('proposal_item', i => props.has(i.proposal_id)); drop('share_link', l => props.has(l.proposal_id)); drop('proposal', p => props.has(p.id));
    table('proposal').list(p => p.duplicated_from && !table('proposal').get(p.duplicated_from)).forEach(p => table('proposal').update(p.id, { duplicated_from: null }));
    table('proposal').list(p => p.deal_id === id).forEach(p => table('proposal').update(p.id, { deal_id: null }));
    drop('activity', a => a.deal_id === id && !a.client_id);
    table('activity').list(a => a.deal_id === id).forEach(a => table('activity').update(a.id, { deal_id: null }));
    table('deal').remove(id);
    return { ...imp, deleted: true };
  },
};
function demoDealImpact(id) {
  return dealDeleteImpact(own(id), Object.fromEntries(['activity', 'proposal', 'proposal_item', 'share_link'].map(t => [t, table(t).list()])));
}
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
const localInput = (d = new Date()) => { const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
const ACT_ICON = { note: 'pencil', call: 'phone', meeting: 'users', email: 'mail', whatsapp: 'message' };
const PROP_CLASS = { draft: 'muted', sent: '', viewed: 'accent', accepted: 'ok', rejected: 'bad', expired: 'warn' };
const cents2input = c => { if (c == null) return ''; try { return new Intl.NumberFormat(cfg.LOCALE || 'es-AR', { maximumFractionDigits: 2 }).format((Number(c) || 0) / 100); } catch { return String((Number(c) || 0) / 100); } };
const blankDraft = (extra = {}) => ({ title: '', client_id: '', company_name: '', contact_name: '', contact_email: '', contact_phone: '', source: 'referral', stage: 'lead',
  value: '', currency: cfg.REPORT_CURRENCY || cfg.CURRENCY || 'USD', value_kind: 'monthly', probability: A.STAGE_PROBABILITY.lead, expected_close_on: '',
  owner_id: app()?.me?.id || '', notes: '', ...extra });
const draftOf = d => ({ title: d.title || '', client_id: d.client_id || '', company_name: d.company_name || '', contact_name: d.contact_name || '', contact_email: d.contact_email || '',
  contact_phone: d.contact_phone || '', source: d.source || 'other', stage: d.stage, value: cents2input(d.value_cents), currency: d.currency || 'USD', value_kind: d.value_kind || 'monthly',
  probability: d.probability ?? A.STAGE_PROBABILITY[d.stage], expected_close_on: d.expected_close_on || '', owner_id: d.owner_id || '', notes: d.notes || '' });
const EMPTY_FILTERS = () => ({ q: '', owner: '', source: '', kind: '', archived: false });

function crmPage() {
  return {
    ...helpers, cfg, CURRENCIES, SOURCES, KINDS, REASONS, ACT_KINDS, OPEN_STAGES, CLOSED_STAGES,
    loaded: false, ready: false, loading: false, loadError: '', busy: false, gen: 0, loadPromise: null,
    deals: [], members: [], clients: [], proposals: [], rates: [],
    mode: store.get('gf:crmView') === 'list' ? 'list' : 'board',
    filters: EMPTY_FILTERS(), sort: { key: 'value', dir: -1 },
    closedOpen: store.get('gf:crmClosed') === '1', mstage: 'lead',
    dragId: null, dropCol: null, dropBefore: null, dragJustEnded: false,
    // panel
    dmode: 'view', did: null, tab: 'datos', draft: {}, original: '', probTouched: false, error: '', errField: '', tried: false,
    acts: null, actsError: '', actsGen: 0, act: { kind: 'note', body: '', happened_at: '' }, actError: '', actBusy: false,
    // cerrar como perdida / ganada
    lose: { id: null, position: 0, code: '', detail: '', error: '', busy: false },
    win: { id: null, position: 0, step: 1, createClient: true, error: '', busy: false, deal: null, client: null },
    // eliminar para siempre (vista previa de la base)
    del: { impact: null, typed: '', error: '' },

    init() {
      this.draft = blankDraft();
      const active = () => app().view === 'app' && app().has(VIEW);
      const maybeLoad = () => { if (active() && app().page === 'crm' && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.ready = false; this.deals = []; this.gen++; Alpine.store('counts').deals = null;
        for (const r of ['drawer', 'loseDlg', 'winDlg', 'delDlg']) if (this.$refs[r]?.open) this.$refs[r].close();
        if (active()) this.load(true).then(() => maybeLoad());
      });
      let t = null;
      window.addEventListener('gf:data-changed', e => {
        const tb = e.detail?.table; if (e.detail?.source === 'crm' || !this.loaded) return;
        if (['deal', 'proposal', 'client', 'member', 'fx_rate', 'activity'].includes(tb)) { clearTimeout(t); t = setTimeout(() => this.load(true), 150); }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'crm' && this.loaded) this.load(true); });   // refresco automático del shell
      // el contador del menú se calcula aunque no se abra la pantalla
      if (active()) this.load(true);
      maybeLoad();
    },

    // ---- permisos
    get canManage() { return app().has(MANAGE); },
    get canClients() { return app().has('clientes:manage'); },
    /** Eliminar para siempre: dueño o dirección (la base lo valida igual). */
    get canAdmin() { return isCrmAdmin(p => app().has(p)); },
    get canProposals() { return app().has(MANAGE) && app().isEnabled('proposals'); },
    get canProjects() { return app().has('proyectos:manage') && app().isEnabled('projects'); },
    get isMac() { return app().isMac; },
    get today() { return app().today; },
    get me() { return app().me; },
    get currency() { return cfg.REPORT_CURRENCY || cfg.CURRENCY || 'USD'; },
    get fx() { return { rates: this.rates, base: cfg.CURRENCY || 'ARS', today: this.today }; },

    // ---- carga
    async load(quiet = false) {
      if (!app().tenant || !app().has(VIEW)) return;
      this.loaded = true; if (!quiet) this.loading = true; this.loadError = '';
      const gen = ++this.gen;
      this.loadPromise = (async () => {
        try {
          const d = await api().board(app().tenant.id);
          if (gen !== this.gen) return;
          Object.assign(this, d); this.ready = true;
          this.updateCount();
        } catch (e) {
          if (gen === this.gen) this.loadError = /fetch|network/i.test(this.msg(e)) ? 'No hay conexión con el servidor. Revisá internet y volvé a intentar.' : this.msg(e);
        }
        if (gen === this.gen) this.loading = false;
      })();
      return this.loadPromise;
    },
    updateCount() { Alpine.store('counts').deals = this.deals.filter(d => A.isOpenDeal(d) && d.owner_id === this.me?.id).length || null; },

    // ---- nombres
    memberName(id) { return this.members.find(m => m.id === id)?.name || ''; },
    clientName(id) { return this.clients.find(c => c.id === id)?.name || ''; },
    who(d) { return (d.client_id && this.clientName(d.client_id)) || d.company_name || ''; },
    stageLabel(s) { return LABELS.dealStage[s] || s; },
    actIcon(k) { return ACT_ICON[k] || 'pencil'; },
    propClass(s) { return PROP_CLASS[s] || ''; },
    waLink, telHref,
    /** Vista de lectura: filas «etiqueta → valor» (solo las que tienen dato). */
    get docRows() {
      const d = this.current; if (!d) return [];
      const who = this.who(d), email = d.contact_email, phone = d.contact_phone;
      return [['Empresa o cliente', who], ['Contacto', [d.contact_name, email, phone].filter(Boolean).join(' · ')], ['Etapa', this.stageLabel(d.stage)],
        ['Origen', this.lbl('dealSource', d.source)], ['Valor', this.valueFull(d)], ['Probabilidad', d.probability + ' %'],
        ['Cierre estimado', d.expected_close_on ? this.fmtLong(d.expected_close_on) : 'Sin fecha'], ['Responsable', this.memberName(d.owner_id) || 'Sin asignar'],
        ['Notas', d.notes || 'Sin notas']].filter(r => r[1]);
    },
    valueText(d) { return this.fmtCentsShort(d.value_cents, d.currency); },
    valueFull(d) { return this.valueText(d) + (d.value_kind === 'monthly' ? '/mes' : ' única vez'); },
    kindSuffix(d) { return d.value_kind === 'monthly' ? '/mes' : 'única vez'; },
    /** Monto de la tarjeta en partes, como los totales: [moneda, cifra, unidad]. Siempre el símbolo («$», «US$», «€»; §2), igual que la línea de la propuesta. */
    cardFig(d) {
      const p = this.figParts(this.valueText(d));
      return [p[0], p[1], d.value_kind === 'monthly' ? '/mes' : ' única vez'];
    },
    /** Cifra en partes con el «≈» aparte (va colgado en el margen para que la moneda quede alineada): ['≈', 'US$ ', '784', '/mes']. */
    apxFig(t) { const p = this.figParts(t), m = /^≈\s*/.exec(p[0]); return [m ? '≈' : '', m ? p[0].slice(m[0].length) : p[0], p[1], p[2]]; },
    /** «US$ 1.800/mes» y «US$ 6.500 única vez» como dos cifras separadas (los que valen 0 no se muestran; si ambos son 0, «US$ 0»). */
    parts(monthly, oneOff, cur = this.currency) {
      const out = [];
      if (monthly) out.push(this.fmtCentsShort(monthly, cur) + '/mes');
      if (oneOff) out.push(this.fmtCentsShort(oneOff, cur) + ' única vez');
      return out.length ? out : [this.fmtCentsShort(0, cur)];
    },
    /** Igual que parts(), con «≈ » delante de la primera cifra si hay montos convertidos (se pinta con figParts: «≈ US$» va chico y en gris). */
    approxParts(monthly, oneOff, approx) { const out = this.parts(monthly, oneOff); if (approx) out[0] = '≈ ' + out[0]; return out; },
    conv(d) { return A.convert(Number(d.value_cents) || 0, d.currency, this.currency, { rates: this.rates, date: this.today, base: cfg.CURRENCY || 'ARS' }); },
    idle(d) { return idleDays(d, this.today); },
    stale(d) { return isStale(d, this.today); },
    overdue(d) { return isCloseOverdue(d, this.today); },
    closeText(d) {
      if (d.stage === 'won') return d.won_at ? 'Ganada ' + this.fmtShort(this.dayIn(d.won_at)) : 'Ganada';
      if (d.stage === 'lost') return d.lost_at ? 'Perdida ' + this.fmtShort(this.dayIn(d.lost_at)) : 'Perdida';
      if (!d.expected_close_on) return '';
      if (this.overdue(d)) { const n = A.dayNum(this.today) - A.dayNum(d.expected_close_on); return 'Venció hace ' + this.plural(n, 'día', 'días'); }
      return 'Cierra ' + this.fmtShort(d.expected_close_on);
    },
    lostLabel(d) { return parseLostReason(d.lost_reason).label; },
    cardLabel(d) {
      return [d.title, this.who(d), this.stageLabel(d.stage), this.valueFull(d), d.probability + ' %', this.closeText(d),
        this.stale(d) ? 'Sin actividad hace ' + this.idle(d) + ' días' : ''].filter(Boolean).join('. ');
    },

    // ---- filtros
    get base() {
      const f = this.filters, meId = this.me?.id;
      return this.deals.filter(d => (!f.owner || (f.owner === 'me' ? d.owner_id === meId : f.owner === 'none' ? !d.owner_id : d.owner_id === f.owner))
        && (!f.source || d.source === f.source) && (!f.kind || d.value_kind === f.kind) && matchDeal(d, f.q, this.clientName(d.client_id)));
    },
    get filtered() { return this.base.filter(d => this.filters.archived || !d.archived_at); },
    get activeFilters() { const f = this.filters; return !!(f.q || f.owner || f.source || f.kind || f.archived); },
    clearFilters() { this.filters = EMPTY_FILTERS(); },
    get ownerLabel() { const o = this.filters.owner; return !o ? 'Responsable' : o === 'me' ? 'Mis oportunidades' : o === 'none' ? 'Sin asignar' : this.memberName(o) || 'Responsable'; },
    get ownerOptions() {
      const l = this.deals.filter(d => this.filters.archived || !d.archived_at), me = this.me?.id;
      return [{ id: '', label: 'Todos los responsables', count: l.length }, { id: 'me', label: 'Mis oportunidades', count: l.filter(d => d.owner_id === me).length },
        ...this.owners.map(m => ({ id: m.id, label: m.name, count: l.filter(d => d.owner_id === m.id).length })), { id: 'none', label: 'Sin asignar', count: l.filter(d => !d.owner_id).length }];
    },
    get sourceOptions() {
      const l = this.deals.filter(d => this.filters.archived || !d.archived_at);
      return [{ id: '', label: 'Todos los orígenes', count: l.length }, ...SOURCES.map(s => ({ id: s, label: LABELS.dealSource[s], count: l.filter(d => d.source === s).length }))];
    },
    /** Elige un valor en un filtro de un solo valor y cierra el popover. */
    pick(key, val, ev) { this.filters[key] = val; ev?.currentTarget?.closest('.popover')?.querySelector('.chip-btn')?.click(); },
    get owners() { const ids = new Set(this.deals.map(d => d.owner_id).filter(Boolean)); return this.members.filter(m => ids.has(m.id)); },
    get archivedCount() { return this.deals.filter(d => d.archived_at).length; },
    setMode(m) { this.mode = m; store.set('gf:crmView', m); },
    toggleClosed() { this.closedOpen = !this.closedOpen; store.set('gf:crmClosed', this.closedOpen ? '1' : '0'); },

    // ---- tablero
    byStage(stage) {
      const l = this.filtered.filter(d => d.stage === stage);
      if (CLOSED_STAGES.includes(stage)) return l.sort((a, b) => String(b.won_at || b.lost_at || '').localeCompare(String(a.won_at || a.lost_at || '')));
      return l.sort((a, b) => (a.position - b.position) || String(a.created_at).localeCompare(String(b.created_at)));
    },
    colStats(stage) { return columnStats(this.byStage(stage), stage, this.currency, this.fx); },
    /** Textos del encabezado de una columna: total (mensual y puntual por separado), ponderado y aviso de conversión. */
    colText(stage) {
      const c = this.colStats(stage);
      const parts = this.approxParts(c.monthly_cents, c.one_off_cents, c.approx);
      return { total: parts.join(' + '), parts,
        weighted: c.weighted_monthly_cents == null ? '' : this.parts(c.weighted_monthly_cents, c.weighted_one_off_cents).join(' + '),
        title: 'Valor total en ' + this.currency + (c.approx ? ' (convertido con la cotización del día)' : '') };
    },
    get kpis() { return pipelineKpis(this.base, this.currency, this.fx); },
    /** «incluye $ 1.150.000/mes convertidos»: lo que se convirtió para llegar al total (vacío si todo está en la moneda de reporte). */
    convNote(stages) {
      const list = this.base.filter(d => stages.includes(d.stage) && (stages.some(s => CLOSED_STAGES.includes(s)) || A.isOpenDeal(d)));
      const parts = foreignTotals(list, this.currency).flatMap(g => this.parts(g.monthly_cents, g.one_off_cents, g.currency).filter(t => !/ 0$/.test(t)));
      return parts.length ? 'Incluye ' + parts.join(' + ') + ' (convertido)' : '';
    },
    /** Hora de ir a Reportes con el mismo período de los KPIs. */
    async seeInReports() { if (await app().go('reports')) instanceOf('reports')?.openSales?.(); },
    // ---- valor de la oportunidad vs. su propuesta
    valueDiff(d) { return proposalValueDiff(d, this.proposals, this.today); },
    diffText(d) {
      const x = this.valueDiff(d); if (!x) return '';
      return this.parts(x.monthly_cents, x.one_off_cents, x.currency).join(' + ');
    },
    /** La misma cifra en partes para pintarla como los totales: [['$ ', '1.100.000', '/mes'], ['$ ', '350.000', ' única vez']]. */
    diffFigs(d) {
      const x = this.valueDiff(d); if (!x) return [];
      return this.parts(x.monthly_cents, x.one_off_cents, x.currency).map(t => this.figParts(t));
    },
    async useProposalValue(d) {
      const x = this.valueDiff(d); if (!x || !this.canManage || d.archived_at || this.busy) return;
      this.busy = true;
      try {
        const row = { ...normalizeDeal(draftOf(d)), value_cents: x.value_cents, value_kind: x.value_kind, currency: x.currency };
        Object.assign(d, await api().update(app().tenant.id, d.id, row)); this.afterWrite(); this.syncDraft(d);
        app().toast('success', 'Valor actualizado', `«${d.title}»: ${this.valueFull(d)}`);
      } catch (e) { this.fail('No se pudo actualizar el valor', e); }
      this.busy = false;
    },
    get missing() { return missingCurrencies(this.base, this.currency, { rates: this.rates, base: cfg.CURRENCY || 'ARS', date: this.today }); },
    endPosition(stage, exceptId) { return Math.max(-1, ...this.deals.filter(d => d.stage === stage && d.id !== exceptId).map(d => d.position)) + 1; },

    dragStart(e, d) {
      this.dragJustEnded = false;
      if (e.button !== 0 || e.pointerType === 'touch' || !this.canManage || d.archived_at) return;
      const at = (x, y) => {
        const col = document.elementFromPoint(x, y)?.closest('[data-module="crm"] [data-col]');
        if (!col) return { col: null, before: null };
        const cards = [...col.querySelectorAll('.crm-card[data-id]')].filter(c => c.dataset.id !== d.id);
        const next = cards.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
        return { col: col.dataset.col, before: next?.dataset.id || null };
      };
      dragCard(e, {
        at, onStart: () => { this.dragId = d.id; }, onMove: p => { this.dropCol = p.col; this.dropBefore = p.before; },
        onEnd: p => {
          this.dragJustEnded = true;
          const id = this.dragId; this.dragId = null; this.dropCol = null; this.dropBefore = null;
          if (p?.col) this.moveDeal(id, p.col, p.before);
        },
      });
    },
    /** Teclado en una tarjeta: Alt + ← / → la pasa a la etapa anterior o siguiente. */
    cardKey(e, d) {
      if (!e.altKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      const i = STAGES.indexOf(d.stage), j = i + (e.key === 'ArrowRight' ? 1 : -1);
      if (j >= 0 && j < STAGES.length) this.moveDeal(d.id, STAGES[j]).then(() => this.$nextTick(() => document.querySelector(`[data-module="crm"] .crm-card[data-id="${d.id}"]`)?.focus()));
    },
    /**
     * Mueve la oportunidad `id` a `stage`, antes de la tarjeta `beforeId` (null = al final). Perdido pide el motivo y Ganado ofrece crear el cliente:
     * en esos casos se abre el diálogo y el movimiento se hace al confirmar. Devuelve true si se movió.
     */
    async moveDeal(id, stage, beforeId = null, { lostReason } = {}) {
      const d = this.deals.find(x => x.id === id);
      if (!d || !STAGES.includes(stage)) return false;
      if (!this.canManage) { app().toast('error', 'Sin permiso', NO_EDIT); return false; }
      if (d.archived_at) { app().toast('error', 'No se pudo mover', 'La oportunidad está archivada: restaurala para moverla.'); return false; }
      const list = this.byStage(stage).filter(x => x.id !== id);
      let position;
      if (CLOSED_STAGES.includes(stage)) position = d.stage === stage ? d.position : this.endPosition(stage, id);
      else {
        const i = beforeId ? list.findIndex(x => x.id === beforeId) : -1, idx = i < 0 ? list.length : i;
        if (d.stage === stage && this.byStage(stage).indexOf(d) === idx) return false;   // mismo lugar
        position = positionBetween(list[idx - 1], list[idx]);
      }
      if (d.stage === stage && CLOSED_STAGES.includes(stage)) return false;
      if (stage === 'lost' && !lostReason) { this.askLost(d, position); return false; }
      if (stage === 'won') { this.askWin(d, position); return false; }
      return this.commitMove(d, stage, position, lostReason);
    },
    async commitMove(d, stage, position, lostReason) {
      const prev = { ...d };
      Object.assign(d, movePatch(d, stage, position, lostReason));   // optimista
      try {
        Object.assign(d, await api().move(app().tenant.id, d.id, stage, position, lostReason || null));
        this.afterWrite(); this.syncDraft(d);
        if (stage !== prev.stage) app().toast('success', 'Oportunidad movida', `«${d.title}» → ${this.stageLabel(stage)}`);
        return true;
      } catch (e) {
        Object.assign(d, prev); app().toast('error', 'No se pudo mover la oportunidad', this.msg(e)); return false;
      }
    },
    afterWrite() { this.updateCount(); emitChange('deal', 'crm'); },
    /** Si el panel muestra esta oportunidad, el formulario vuelve a lo guardado. */
    syncDraft(d) {
      if (!this.$refs.drawer?.open || this.did !== d.id) return;
      this.draft = draftOf(d); this.original = this.draftKey; this.probTouched = d.probability !== A.STAGE_PROBABILITY[d.stage];
    },

    // ---- perdida
    askLost(d, position = null) {
      this.lose = { id: d.id, position: position ?? (d.stage === 'lost' ? d.position : this.endPosition('lost', d.id)), code: '', detail: '', error: '', busy: false };
      guardDialog(this.$refs.loseDlg, () => !!(this.lose.code || this.lose.detail.trim()));
      this.$refs.loseDlg.showModal();
    },
    closeLose() { return closeGuarded(this.$refs.loseDlg); },
    get loseDeal() { return this.deals.find(d => d.id === this.lose.id) || null; },
    async confirmLost() {
      const l = this.lose, d = this.loseDeal; if (!d || l.busy) return;
      if (!l.code) return (l.error = 'Elegí el motivo: sirve para entender por qué se pierden oportunidades.');
      if (l.code === 'otro' && !l.detail.trim()) return (l.error = 'Contá brevemente el motivo.');
      if (l.detail.length > 500) return (l.error = 'El detalle puede tener hasta 500 caracteres.');
      l.busy = true; l.error = '';
      const ok = await this.commitMove(d, 'lost', l.position, composeLostReason(l.code, l.detail));
      l.busy = false;
      if (ok) this.$refs.loseDlg.close();
    },

    // ---- ganada
    askWin(d, position = null) {
      this.win = { id: d.id, position: position ?? this.endPosition('won', d.id), step: 1, createClient: !d.client_id && this.canClients, error: '', busy: false, deal: d, client: null };
      if (d.client_id) return this.confirmWin();   // ya es cliente: se gana directo y se ofrecen los próximos pasos
      this.$refs.winDlg.showModal();
    },
    async confirmWin() {
      const w = this.win, d = this.deals.find(x => x.id === w.id); if (!d || w.busy) return;
      w.busy = true; w.error = '';
      const prev = { ...d };
      try {
        const r = await api().win(app().tenant.id, d.id, w.position, { createClient: w.createClient && !d.client_id });
        Object.assign(d, r.deal);
        if (r.client) { this.clients.push({ id: r.client.id, name: r.client.name, currency: r.client.currency, archived_at: null }); emitChange('client', 'crm'); }
        w.deal = { ...d }; w.client = r.client; w.step = 2;
        this.afterWrite();
        if (!this.$refs.winDlg.open) this.$refs.winDlg.showModal();
        this.syncDraft(d);
      } catch (e) {
        Object.assign(d, prev);
        if (this.$refs.winDlg.open) w.error = this.msg(e); else app().toast('error', 'No se pudo marcar como ganada', this.msg(e));
      }
      w.busy = false;
    },
    async winNext(kind) {
      const d = this.win.deal; this.$refs.winDlg.close();
      if (kind === 'proposal' && await app().go('proposals')) instanceOf('proposals')?.openCreate?.({ deal_id: d.id, client_id: d.client_id || null });
      if (kind === 'project' && await app().go('projects')) instanceOf('projects')?.openCreate?.({ client_id: d.client_id });
      if (kind === 'client' && await app().go('clients')) instanceOf('clients')?.openClient?.(d.client_id);
    },

    // ---- lista
    sortBy(key) { this.sort = this.sort.key === key ? { key, dir: -this.sort.dir } : { key, dir: key === 'value' ? -1 : 1 }; },
    get sortedList() {
      const { key, dir } = this.sort, st = s => STAGES.indexOf(s);
      const val = d => this.conv(d) ?? -1;
      const cmp = {
        value: (a, b) => val(a) - val(b),
        close: (a, b) => String(a.expected_close_on || '9999').localeCompare(String(b.expected_close_on || '9999')),
        title: (a, b) => a.title.localeCompare(b.title, 'es'),
        stage: (a, b) => st(a.stage) - st(b.stage),
        prob: (a, b) => (a.probability || 0) - (b.probability || 0),
      }[key] || (() => 0);
      return this.filtered.slice().sort((a, b) => dir * cmp(a, b) || a.title.localeCompare(b.title, 'es'));
    },
    sortIcon(key) { return this.sort.key === key ? (this.sort.dir > 0 ? '↑' : '↓') : ''; },

    // ---- panel
    get current() { return this.did ? this.deals.find(d => d.id === this.did) || null : null; },
    get readOnly() { return !this.canManage || (this.dmode === 'view' && !!this.current?.archived_at); },
    get tabs() {
      return [{ id: 'datos', label: 'Datos' }, { id: 'actividad', label: 'Actividad', n: this.acts?.length },
        { id: 'propuestas', label: 'Propuestas', n: this.dealProposals.length }];
    },
    setTab(id, focus = false) {
      this.tab = id; if (id === 'actividad' && !this.acts) this.loadActs();
      this.$nextTick(() => { const b = document.getElementById('crm-tab-' + id); if (focus) b?.focus(); });
    },
    tabKey(e) {
      const to = tabFromKey(e.key, this.tabs.map(t => t.id), this.tab);
      if (to) { e.preventDefault(); this.setTab(to, true); }
    },
    get draftKey() { const { probability, ...r } = normalizeDeal(this.draft); return JSON.stringify({ ...r, probability, stage: this.draft.stage }); },
    get dirty() { return this.dmode === 'create' ? !!this.draft.title.trim() : this.draftKey !== this.original; },
    /** Errores por campo (campo → mensaje): se ven después del primer intento de guardar y se actualizan mientras se escribe. */
    get errors() { const o = {}; if (this.tried) for (const x of dealIssues(normalizeDeal(this.draft))) o[x.field] ||= x.message; return o; },
    invalid(f) { return !!this.errors[f]; },
    get summary() { const n = Object.keys(this.errors).length; return n ? (n === 1 ? Object.values(this.errors)[0] : `Revisá ${n} campos: ${Object.values(this.errors)[0]}`) : this.error; },
    showErrors() { return focusFirstError(this.$refs.drawer); },
    guard() { guardDialog(this.$refs.drawer, () => this.dirty && !this.readOnly); },
    get clientChoices() { return this.clients.filter(c => !c.archived_at || c.id === this.draft.client_id).sort((a, b) => a.name.localeCompare(b.name, 'es')); },
    get ownerChoices() { return this.members.filter(m => m.active !== false || m.id === this.draft.owner_id); },
    get currencyOptions() { return this.draft.currency && !CURRENCIES.includes(this.draft.currency) ? [this.draft.currency, ...CURRENCIES] : CURRENCIES; },
    get stageChoices() { return this.dmode === 'create' ? OPEN_STAGES : STAGES; },
    get weightedDraft() { const r = normalizeDeal(this.draft); return Math.round(r.value_cents * (Number(r.probability) || 0) / 100); },
    onStageDraft() { if (!this.probTouched) this.draft.probability = A.STAGE_PROBABILITY[this.draft.stage]; },
    onClientDraft() {
      const c = this.clients.find(x => x.id === this.draft.client_id);
      if (c && this.dmode === 'create' && !this.draft.value) this.draft.currency = c.currency || this.draft.currency;
    },
    resetPanel() {
      Object.assign(this, { error: '', errField: '', tried: false, probTouched: false, acts: null, actsError: '', actError: '',
        act: { kind: 'note', body: '', happened_at: localInput() } });
    },
    async ensureLoaded() { if (!this.loaded || !this.loadPromise) this.load(true); await this.loadPromise; },
    async openDeal(id) {
      if (app().page !== 'crm' && !(await app().go('crm'))) return;
      await this.ensureLoaded();
      if (!this.deals.some(d => d.id === id)) await this.load(true);
      const d = this.deals.find(x => x.id === id);
      if (!d) return app().toast('error', 'No se encontró la oportunidad', 'Puede que la hayan borrado o que no tengas acceso.');
      this.resetPanel();
      this.dmode = 'view'; this.did = id; this.tab = 'datos'; this.draft = draftOf(d); this.original = this.draftKey;
      this.probTouched = d.probability !== A.STAGE_PROBABILITY[d.stage];
      const dlg = this.$refs.drawer; this.guard(); if (!dlg.open) dlg.showModal();
      this.$nextTick(() => dlg.querySelector('.crm-close')?.focus());
      this.loadActs();
    },
    async openCreate({ client_id = null, stage = 'lead' } = {}) {
      if (!this.canManage) return app().toast('error', 'No tenés permiso para crear oportunidades', 'Pedile a quien administra la agencia «Gestionar oportunidades».');
      if (app().page !== 'crm' && !(await app().go('crm'))) return;
      await this.ensureLoaded();
      const c = client_id && this.clients.find(x => x.id === client_id);
      this.resetPanel();
      this.dmode = 'create'; this.did = null; this.tab = 'datos';
      this.draft = blankDraft({ client_id: c ? c.id : '', currency: c?.currency || cfg.REPORT_CURRENCY || cfg.CURRENCY || 'USD',
        stage: OPEN_STAGES.includes(stage) ? stage : 'lead', probability: A.STAGE_PROBABILITY[OPEN_STAGES.includes(stage) ? stage : 'lead'] });
      this.original = '';
      const dlg = this.$refs.drawer; this.guard(); if (!dlg.open) dlg.showModal();
      this.$nextTick(() => document.getElementById('crm-f-title')?.focus());
    },
    closeDrawer() { return closeGuarded(this.$refs.drawer); },

    async save() {
      if (this.busy || this.readOnly) return;
      this.tried = true; this.error = ''; this.errField = '';
      const row = normalizeDeal(this.draft), v = validateDeal(row);
      if (v) { this.errField = v.field; return this.$nextTick(() => this.showErrors()); }
      this.busy = true;
      const tid = app().tenant.id;
      try {
        if (this.dmode === 'create') {
          const stage = this.draft.stage;
          const created = await api().create(tid, { ...row, stage, position: this.endPosition(stage) });
          this.deals.push(created); this.afterWrite();
          app().toast('success', 'Oportunidad creada', created.title);
          this.dmode = 'view'; this.did = created.id; this.draft = draftOf(created); this.original = this.draftKey; this.acts = [];
        } else {
          const d = this.current, stage = this.draft.stage;
          const saved = await api().update(tid, d.id, row);
          Object.assign(d, saved); this.afterWrite(); this.syncDraft(d);
          if (stage !== d.stage) {
            this.draft.stage = stage; this.busy = false;
            await this.moveDeal(d.id, stage);   // perdido y ganado abren su diálogo; al confirmar, el formulario se sincroniza
          } else app().toast('success', 'Cambios guardados', d.title);
        }
        this.tried = false;
      } catch (e) { this.fail('No se pudo guardar la oportunidad', e); }
      this.busy = false;
    },
    /** Error de la red o la base: toast y resumen en el pie (nunca solo uno). */
    fail(title, e) { this.error = this.missingFeature(e, 'fase2') || this.msg(e); app().toast('error', title, this.error); },
    async toggleArchive() {
      const d = this.current; if (!d || this.busy || !this.canManage) return;
      this.busy = true;
      try {
        Object.assign(d, await api().setArchived(app().tenant.id, d.id, !d.archived_at)); this.afterWrite();
        app().toast('success', d.archived_at ? 'Oportunidad archivada' : 'Oportunidad restaurada', d.archived_at ? 'Ya no aparece en el pipeline. La ves con «Archivadas».' : d.title);
      } catch (e) { this.fail('No se pudo cambiar el archivo de la oportunidad', e); }
      this.busy = false;
    },
    reopen() { const d = this.current; if (d) this.moveDeal(d.id, 'negotiation'); },
    /** Pide a la base qué pasa si se borra y abre la confirmación: o explica por qué no se puede (y ofrece archivar), o muestra qué se va. */
    async askDelete() {
      const d = this.current; if (!d || this.busy || !this.canAdmin) return;
      this.busy = true; this.error = '';
      try { this.del = { impact: await api().deletePreview(app().tenant.id, d.id), typed: '', error: '' }; this.$refs.delDlg.showModal(); }
      catch (e) { this.error = this.missingFeature(e, DELETE_MIGRATION) || this.msg(e); app().toast('error', 'No se pudo eliminar', this.error); }
      this.busy = false;
    },
    get delText() { return dealDeleteText(this.del.impact); },
    get delReady() { const i = this.del.impact; return !!i?.can_delete && (!i.confirm_required || confirmsName(this.del.typed, i.deal.title)); },
    closeDelete() { this.$refs.delDlg.close(); },
    async archiveInstead() { this.closeDelete(); await this.toggleArchive(); },
    async doDelete() {
      const d = this.current; if (!d || this.busy || !this.delReady) return; this.busy = true; this.del.error = '';
      try {
        await api().remove(app().tenant.id, d.id, this.del.typed);
        this.closeDelete(); this.$refs.drawer.close();
        this.deals = this.deals.filter(x => x.id !== d.id); this.proposals = this.proposals.filter(p => p.deal_id !== d.id); this.did = null;
        ['proposal', 'activity'].forEach(t => emitChange(t, 'crm')); this.afterWrite();
        app().toast('success', 'Se eliminó «' + d.title + '»', '');
      } catch (e) { this.del.error = this.missingFeature(e, DELETE_MIGRATION) || this.msg(e); }
      this.busy = false;
    },

    // ---- actividad
    async loadActs() {
      const id = this.did; if (!id) return;
      const gen = ++this.actsGen; this.actsError = '';
      try { const l = await api().activity(app().tenant.id, id); if (gen === this.actsGen && id === this.did) this.acts = l; }
      catch (e) { if (gen === this.actsGen) this.actsError = this.msg(e); }
    },
    get activity() { return (this.acts || []).slice().sort((a, b) => String(b.happened_at).localeCompare(String(a.happened_at))); },
    async addActivity() {
      if (this.actBusy || !this.did) return;
      const a = { deal_id: this.did, kind: this.act.kind, body: this.act.body.trim(), happened_at: this.act.happened_at ? new Date(this.act.happened_at).toISOString() : '' };
      const v = validateDealActivity(a); if (v) { this.actError = v; return document.getElementById('crm-act-body')?.focus(); }
      this.actBusy = true; this.actError = '';
      try {
        const row = await api().addActivity(app().tenant.id, a, this.me?.id);
        (this.acts ||= []).push(row);
        const d = this.current;
        if (d) { try { Object.assign(d, await api().reload(app().tenant.id, d.id)); } catch (_) { if (!d.last_activity_at || row.happened_at > d.last_activity_at) d.last_activity_at = row.happened_at; } }
        this.act = { kind: a.kind, body: '', happened_at: localInput() };
        emitChange('activity', 'crm'); this.afterWrite();
        app().toast('success', 'Se agregó a la actividad', this.lbl('activityKind', a.kind));
      } catch (e) { this.actError = this.msg(e); }
      this.actBusy = false;
    },

    // ---- propuestas de la oportunidad
    get dealProposals() {
      return this.proposals.filter(p => p.deal_id === this.did).map(p => ({ ...p, shown: A.proposalDisplayStatus(p, this.today) }))
        .sort((a, b) => (b.number || 0) - (a.number || 0));
    },
    async openProposal(id) { if (await app().go('proposals')) instanceOf('proposals')?.openProposal?.(id); },
    async newProposal() {
      const d = this.current; if (!d) return;
      if (await app().go('proposals')) instanceOf('proposals')?.openCreate?.({ deal_id: d.id, client_id: d.client_id || null });
    },

    // ---- atajos y paleta
    onKey(e) {
      if (app().page !== 'crm') return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.$refs.drawer?.open && this.tab === 'datos' && !this.readOnly) { e.preventDefault(); if (this.dirty) this.save(); return; }
      if (shortcutBlocked(e)) return;
      if (e.key === '/') { e.preventDefault(); this.$refs.search?.focus(); }
      else if (e.key.toLowerCase() === 'c' && this.canManage) { e.preventDefault(); this.openCreate(); }
      else if (e.key.toLowerCase() === 'v') this.setMode(this.mode === 'board' ? 'list' : 'board');
    },
    search(q) {
      if (!app().has(VIEW)) return [];
      if (!this.loaded && app().view === 'app') { this.load(true); return []; }
      if (!q) return [];
      return this.deals.filter(d => !d.archived_at && matchDeal(d, q, this.clientName(d.client_id))).slice(0, 6).map(d => ({
        label: d.title, sub: [this.who(d), this.stageLabel(d.stage), this.valueText(d) + (d.value_kind === 'monthly' ? '/mes' : '')].filter(Boolean).join(' · '),
        icon: 'funnel', run: () => this.openDeal(d.id) }));
    },
    commands() {
      if (!app().has(VIEW)) return [];
      const go = fn => async () => { if (await app().go('crm')) fn(); };
      return [
        this.canManage && { label: 'Nueva oportunidad', icon: 'plus', run: () => this.openCreate() },
        { label: 'Mis oportunidades', icon: 'funnel', run: go(() => { this.clearFilters(); this.filters.owner = 'me'; }) },
      ].filter(Boolean);
    },
  };
}

register({
  id: 'crm', path: 'comercial', label: 'Oportunidades', icon: 'funnel', group: 'Comercial', order: 12,
  permission: ['crm:view'], template: '/views/crm.html', component: crmPage,
  badge: () => Alpine.store('counts').deals,
  search: q => instanceOf('crm')?.search(q) || [],
  commands: () => instanceOf('crm')?.commands() || [],
});
