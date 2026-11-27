// Módulo Clientes: lista (sin el cliente interno), ficha con datos fiscales, contactos, registro de accesos (nunca contraseñas),
// checklist de onboarding, historial, proyectos con su consumo, rentabilidad y resumen de facturación.
// Escribir exige clientes:manage (lo valida la base con RLS; la demo aplica las mismas reglas y mensajes).
// Los cálculos (fee vigente, consumo, saldo, rentabilidad, CUIT) son los de js/data/agency.js.
import { app, emitChange, cfg, demo, db, check, helpers, register, instanceOf, LABELS, CURRENCIES, guardDialog, closeGuarded, focusFirstError, PACE_TEXT, shortcutBlocked, tabFromKey } from '../core.js';
import { table, requirePerm, demoHas, demoSettings, delay, fail, demoMeId, nowIso, ONBOARDING_TEMPLATE, vfail } from '../demo/db.js';
import * as A from '../data/agency.js';
import { waLink, telHref, textOrNull } from '../data/text.js';
import { shareUrl, newToken } from '../data/share.js';
import { saveDemoLinks, mergeDemoLinks } from '../portal/demo-links.js';
import { strategyCompleteness, missingSections, brandGuide } from '../data/strategy.js';
import { sampleInfo } from '../sample-data.js';
import { EXPORT_COUNTRIES } from '../data/arca.js';

const MANAGE = 'clientes:manage', PORTAL = 'clientes:portal';   // clientes:portal: el link del portal (20261223000100); clientes:manage lo incluye
const NO_EDIT = 'No tenés permiso para editar clientes.';
/** Archivar, restaurar y eliminar clientes: solo dueño o dirección (los dos permisos). La base lo valida igual (20261220000100_client_delete). */
export const CLIENT_ADMIN = ['clientes:manage', 'agencia:manage'];
const NO_ARCHIVE = 'Solo la dirección de la agencia puede archivar o restaurar clientes.';
const NO_DELETE = 'Solo la dirección de la agencia puede eliminar clientes.';
export const isClientAdmin = has => CLIENT_ADMIN.every(p => has(p));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_RX = /(contraseñ|password|passwd|\bclave\b|\bpass\s*[:=]|\bpwd\b)/i;
const TAX = Object.keys(LABELS.taxCondition), STATUSES = Object.keys(LABELS.clientStatus), HEALTH = Object.keys(LABELS.health);
const PLATFORMS = Object.keys(LABELS.accessPlatform), ACCESS_STATUS = Object.keys(LABELS.accessStatus), KINDS = Object.keys(LABELS.activityKind);
export const COUNTRIES = { AR: 'Argentina', UY: 'Uruguay', CL: 'Chile', PY: 'Paraguay', BO: 'Bolivia', BR: 'Brasil', PE: 'Perú', CO: 'Colombia',
  EC: 'Ecuador', MX: 'México', US: 'Estados Unidos', ES: 'España', GB: 'Reino Unido', DE: 'Alemania', CA: 'Canadá' };

// ---------------------------------------------------------------- funciones puras (tests/clients.test.mjs)
/** Cliente del exterior: condición de IVA «Cliente del exterior» o un país que no es Argentina. Es a quien se le emite la Factura E (docs/ARCA.md). */
export const isForeign = c => c?.tax_condition === 'EXTERIOR' || (!!c?.country && String(c.country).toUpperCase() !== 'AR');
/**
 * Aviso (no frena el guardado) sobre el país de un cliente del exterior: sin país del exterior, o con uno del que Growthfy no tiene el código de
 * ARCA, la Factura E no se puede emitir desde Growthfy. '' si no hay nada que avisar.
 */
export function exportCountryHint(c) {
  if (!isForeign(c)) return '';
  const iso = String(c.country || '').toUpperCase();
  if (!iso || iso === 'AR') return 'Elegí el país del cliente: ARCA lo pide para la Factura E.';
  return EXPORT_COUNTRIES[iso] ? '' : 'Growthfy todavía no tiene el código de ARCA de ese país: la Factura E habrá que emitirla en ARCA.';
}
/** Columnas de la migración 20261206000100_factura_e.sql: mientras no esté aplicada, la base no las conoce. */
export const EXPORT_COLS = ['address', 'foreign_tax_id'];
/** ¿El error dice que falta una columna? (Postgres 42703, PostgREST PGRST204): hay una migración sin aplicar. */
export const isMissingColumn = e => ['42703', 'PGRST204'].includes(e?.code);
/**
 * Lo que se manda a guardar: la fila sin las columnas nuevas que no cambiaron respecto de lo guardado (`prev`; null en un alta). Así, con la
 * migración de la Factura E sin aplicar, la ficha se sigue guardando mientras nadie cargue el domicilio ni la identificación tributaria.
 */
export function clientPatch(row, prev = null) {
  const out = { ...row };
  for (const k of EXPORT_COLS) if ((out[k] ?? null) === (prev?.[k] ?? null)) delete out[k];
  return out;
}
/** La web solo con https (se muestra como enlace). Devuelve la URL normalizada o ''. */
export function safeHttps(u) { try { const x = new URL(String(u || '').trim()); return x.protocol === 'https:' && x.hostname.includes('.') ? x.href : ''; } catch { return ''; } }

/**
 * Fila de `client` lista para guardar a partir del formulario. Reglas: CUIT solo dígitos; churned_on solo si está perdido;
 * al pasar a activo sin fecha de inicio, la fecha de inicio es hoy; la identificación tributaria en su país solo si es del exterior.
 */
export function normalizeClient(d, today) {
  const status = d.status || 'onboarding';
  const row = {
    name: textOrNull(d.name), legal_name: textOrNull(d.legal_name), cuit: String(d.cuit ?? '').replace(/\D/g, '') || null,
    tax_condition: d.tax_condition || 'RI', country: (textOrNull(d.country) || 'AR').toUpperCase(), currency: (textOrNull(d.currency) || 'ARS').toUpperCase(),
    status, health: d.health || 'good', owner_id: d.owner_id || null, industry: textOrNull(d.industry), website: textOrNull(d.website), notes: textOrNull(d.notes),
    started_on: d.started_on || null, churned_on: status === 'churned' ? d.churned_on || null : null,
    address: textOrNull(d.address), foreign_tax_id: null,
  };
  // La identificación tributaria en su país es solo de clientes del exterior (el campo no se muestra para los demás).
  if (isForeign(row)) row.foreign_tax_id = textOrNull(d.foreign_tax_id);
  if (status === 'active' && !row.started_on) row.started_on = today;
  return row;
}

/** Todos los errores de una fila normalizada: [{ field, message }] (un máximo de uno por campo). Mismos textos en la demo y en la base. */
export function clientErrors(c) {
  const out = [], err = (field, message) => { if (!out.some(e => e.field === field)) out.push({ field, message }); };
  if (!c.name || c.name.length < 2) err('name', 'Escribí el nombre del cliente (al menos 2 caracteres).');
  else if (c.name.length > 120) err('name', 'El nombre puede tener hasta 120 caracteres.');
  if (c.legal_name && c.legal_name.length > 200) err('legal_name', 'La razón social puede tener hasta 200 caracteres.');
  if (!TAX.includes(c.tax_condition)) err('tax_condition', 'Elegí la condición fiscal.');
  if (c.cuit && !A.validCuit(c.cuit)) err('cuit', 'El CUIT no es válido: revisá los 11 dígitos (el último es el verificador).');
  if (!/^[A-Z]{2}$/.test(c.country || '')) err('country', 'Elegí el país.');
  if (!/^[A-Z]{3}$/.test(c.currency || '')) err('currency', 'Elegí la moneda en que se le factura.');
  if (!STATUSES.includes(c.status)) err('status', 'Elegí el estado del cliente.');
  if (!HEALTH.includes(c.health)) err('health', 'Elegí la salud del cliente.');
  if (c.status === 'churned' && !c.churned_on) err('churned_on', 'Indicá la fecha en que se perdió el cliente.');
  else if (c.churned_on && c.started_on && c.churned_on < c.started_on) err('churned_on', 'La fecha de baja no puede ser anterior a la de inicio.');
  if (c.website && !safeHttps(c.website)) err('website', 'La web tiene que empezar con https:// (por ejemplo https://cliente.com).');
  if (c.address && c.address.length > 300) err('address', 'El domicilio puede tener hasta 300 caracteres.');
  if (c.foreign_tax_id && c.foreign_tax_id.length > 20) err('foreign_tax_id', 'La identificación tributaria puede tener hasta 20 caracteres (así la recibe ARCA).');
  if (c.notes && c.notes.length > 4000) err('notes', 'Las notas pueden tener hasta 4000 caracteres.');
  return out;
}
/** El primer error de la fila (o null). */
export const validateClient = c => clientErrors(c)[0] || null;

export function normalizeContact(ct) {
  return { id: ct.id || undefined, client_id: ct.client_id, name: textOrNull(ct.name), role: textOrNull(ct.role), email: textOrNull(ct.email)?.toLowerCase() || null,
    phone: textOrNull(ct.phone), whatsapp: !!ct.whatsapp && !!textOrNull(ct.phone), is_primary: !!ct.is_primary, notes: textOrNull(ct.notes) };
}
export function validateContact(ct) {
  const err = (field, message) => ({ field, message });
  if (!ct.name || ct.name.length < 2) return err('name', 'Escribí el nombre del contacto.');
  if (ct.name.length > 120) return err('name', 'El nombre puede tener hasta 120 caracteres.');
  if (ct.email && !EMAIL.test(ct.email)) return err('email', 'Revisá el email: tiene que ser como nombre@empresa.com.');
  if (ct.phone && ct.phone.replace(/\D/g, '').length < 6) return err('phone', 'Revisá el teléfono: tiene muy pocos dígitos.');
  if (ct.notes && ct.notes.length > 1000) return err('notes', 'Las notas pueden tener hasta 1000 caracteres.');
  return null;
}

export function normalizeAccess(a, today) {
  const status = a.status || 'requested';
  return { id: a.id || undefined, client_id: a.client_id, platform: a.platform, account_ref: textOrNull(a.account_ref), status,
    granted_on: status === 'requested' ? null : (a.granted_on || (status === 'granted' ? today : null)), notes: textOrNull(a.notes) };
}
export function validateAccess(a) {
  const err = (field, message) => ({ field, message });
  if (!PLATFORMS.includes(a.platform)) return err('platform', 'Elegí la plataforma.');
  if (!ACCESS_STATUS.includes(a.status)) return err('status', 'Elegí el estado del acceso.');
  if (a.account_ref && a.account_ref.length > 300) return err('account_ref', 'La cuenta puede tener hasta 300 caracteres.');
  if (a.notes && a.notes.length > 1000) return err('notes', 'Las notas pueden tener hasta 1000 caracteres.');
  for (const f of ['account_ref', 'notes']) if (PASSWORD_RX.test(a[f] || ''))
    return err(f, 'No guardes contraseñas acá: anotá solo la cuenta y guardá la clave en el gestor de contraseñas de la agencia.');
  return null;
}
export function validateItemTitle(t) {
  const s = String(t ?? '').trim();
  return !s ? 'Escribí el ítem del checklist.' : s.length > 200 ? 'El ítem puede tener hasta 200 caracteres.' : '';
}
export function validateActivity(a, now = Date.now()) {
  const body = String(a.body ?? '').trim();
  if (!KINDS.includes(a.kind)) return 'Elegí el tipo de registro.';
  if (!body) return 'Escribí qué pasó (un resumen alcanza).';
  if (body.length > 4000) return 'El registro puede tener hasta 4000 caracteres.';
  const t = Date.parse(a.happened_at);
  if (!Number.isFinite(t)) return 'Revisá la fecha y la hora.';
  if (t > now + 5 * 60e3) return 'La fecha no puede ser futura.';
  return '';
}

/** [{ currency, cents }] → sumado por moneda (nunca se mezclan monedas), en orden de moneda. */
export function sumByCurrency(items) {
  const m = new Map();
  for (const { currency, cents } of items) if (cents) m.set(currency, (m.get(currency) || 0) + Number(cents));
  return [...m].map(([currency, cents]) => ({ currency, cents })).sort((a, b) => a.currency.localeCompare(b.currency));
}
/** Fee mensual total de los retainers activos de un cliente en `period`, por moneda. */
export function monthlyFees(projects, clientId, period, fees = []) {
  return sumByCurrency(projects.filter(p => p.client_id === clientId && p.kind === 'retainer' && p.status === 'active' && !p.archived_at && A.retainerRunsIn(p, period))
    .map(p => ({ currency: p.currency, cents: A.feeFor(p, period, fees) })));
}
/** Saldo abierto y vencido de un cliente (facturas emitidas con saldo), por moneda. */
export function balances(invoices, clientId, today, grace = 0) {
  const open = invoices.filter(i => i.client_id === clientId && i.status === 'issued' && A.balanceOf(i) > 0);
  const overdue = open.filter(i => A.invoiceDisplayStatus(i, today, grace) === 'overdue');
  const by = list => sumByCurrency(list.map(i => ({ currency: i.currency, cents: A.balanceOf(i) })));
  return { open: by(open), overdue: by(overdue), openCount: open.length, overdueCount: overdue.length };
}
/** Grupo del filtro segmentado: Activos = activos + onboarding. */
export const statusGroup = s => (s === 'active' || s === 'onboarding' ? 'active' : s);
/** ¿El cliente coincide con la búsqueda? (nombre, razón social, industria o CUIT con o sin guiones). */
const fold = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
export function matchClient(c, q) {
  q = fold(q).trim(); if (!q) return true;
  const digits = q.replace(/\D/g, '');
  return [c.name, c.legal_name, c.industry].some(v => fold(v).includes(q)) || (digits.length >= 3 && digits.length === q.replace(/[\s.-]/g, '').length && (c.cuit || '').includes(digits));
}
/** Rentabilidad de los últimos 3 meses cerrados + el mes en curso, y el total de los 3 cerrados. */
export function profitRows(projects, today, currency, ctx) {
  const cur = A.periodOf(today), periods = [-3, -2, -1, 0].map(n => A.addMonths(cur, n));
  // El mes en curso se mide «a la fecha» (A.profitabilityToDate): el ingreso fijo se prorratea por lo que pasó del mes.
  const rows = periods.map(p => {
    const base = { period: p, current: p === cur, ...A.profitability(projects, [p], currency, ctx) };
    if (p !== cur) return base;
    const t = A.profitabilityToDate(projects, p, currency, { ...ctx, today });
    return { ...base, revenue_to_date: t.revenue_to_date, margin_to_date: t.margin_to_date, margin_to_date_pct: t.margin_to_date_pct,
      rate_to_date: base.minutes ? Math.round(t.revenue_to_date / (base.minutes / 60)) : null, elapsed_pct: t.elapsed_pct };
  }).reverse();
  return { rows, closed: A.profitability(projects, periods.slice(0, 3), currency, ctx), periods };
}
/** Monedas sin tipo de cambio en alguna de las fechas (para decir cuál falta). */
export function missingRates(currencies, rates, base, dates) {
  return [...new Set(currencies)].filter(c => c && dates.some(d => A.rateOn(rates, c, d, base) == null)).sort();
}
/** Consumo de un proyecto para la barra .burn: retainer → mes en curso; puntual → presupuesto total. */
export function projectBurn(p, entries, fees, today, { warnPct = 80, critPct = 100 } = {}) {
  if (p.kind === 'retainer') {
    const period = A.periodOf(today);
    if (!A.retainerRunsIn(p, period)) return null;
    const r = A.retainerPeriod(p, period, entries, { today, fees, warnPct, critPct });
    return { used: r.used, total: r.available, pct: r.burn_pct, elapsed: r.elapsed_pct, pace: r.pace, fee: r.fee_cents, rollover: r.rollover_in };
  }
  const b = A.oneOffBudget(p, entries, { warnPct, critPct });
  let elapsed = null;
  if (p.start_on && p.end_on && p.end_on > p.start_on) elapsed = Math.max(0, Math.min(100, ((A.dayNum(today) - A.dayNum(p.start_on)) / (A.dayNum(p.end_on) - A.dayNum(p.start_on))) * 100));
  return { used: b.used, total: b.budget, pct: b.burn_pct, elapsed, pace: b.pace, fee: null, rollover: 0 };
}
/** Ritmo de los entregables (A.deliverableProgress.pace) → texto de la barra. */
export const DELIVERY_TEXT = { done: 'Completo', ok: 'Al día', behind: 'Atrasado' };
/**
 * Avance de entregables de un proyecto para la barra .burn (la medida del proyecto cuando la agencia no carga horas):
 * mensual → lo entregado en el mes en curso; puntual → el total hasta hoy. null si el mensual no corre este mes.
 * Devuelve { done, planned, pct, elapsed, pace, tone, label }; sin entregables definidos: planned 0 y pace null.
 */
export function projectDelivery(p, deliverables, logs, today) {
  const period = A.periodOf(today);
  if (p.kind === 'retainer' && !A.retainerRunsIn(p, period)) return null;
  const mine = (deliverables || []).filter(d => d.project_id === p.id), ids = new Set(mine.map(d => d.id));
  const d = A.deliverableProgress(p, period, mine, (logs || []).filter(l => ids.has(l.deliverable_id)), { today });
  return { done: d.done, planned: d.planned, pct: Math.min(100, Math.max(0, d.pct || 0)), elapsed: d.elapsed_pct, pace: d.pace,
    tone: d.pace === 'behind' ? 'warn' : 'ok', label: DELIVERY_TEXT[d.pace] || '' };
}

// ---------------------------------------------------------------- eliminar un cliente
const one = (n, sing, plur) => n + ' ' + (n === 1 ? sing : plur);
const DELETE_BLOCKERS = [['invoices', 'factura', 'facturas'], ['time_entries', 'carga de horas', 'cargas de horas'], ['expenses', 'gasto', 'gastos']];
const DELETE_GOES = [['projects', 'proyecto', 'proyectos'], ['tasks', 'tarea', 'tareas'], ['content_items', 'contenido', 'contenidos'], ['contacts', 'contacto', 'contactos'],
  ['accesses', 'acceso registrado', 'accesos registrados'], ['onboarding_items', 'ítem de onboarding', 'ítems de onboarding'], ['activities', 'nota de actividad', 'notas de actividad'],
  ['kpi_snapshots', 'mes de KPIs', 'meses de KPIs'], ['share_links', 'link compartido', 'links compartidos'], ['strategy', 'estrategia', 'estrategias']];
const DELETE_STAYS = [['deals', 'oportunidad', 'oportunidades'], ['proposals', 'propuesta', 'propuestas']];
const countList = (obj, defs) => defs.filter(([k]) => obj?.[k] > 0).map(([k, a, b]) => one(obj[k], a, b));
/**
 * Qué pasa si se borra el cliente, con la misma forma que public.client_delete_preview: lo que lo impide (facturas en cualquier estado, horas
 * y gastos: historia económica que no se borra), lo que se va con él y lo que queda sin cliente. rows: { tabla: filas } (nombres de la base).
 */
export function deleteImpact(client, rows = {}) {
  const of = t => rows[t] || [], id = client.id, mine = x => x.client_id === id;
  const proj = new Set(of('project').filter(mine).map(p => p.id)), inProj = x => proj.has(x.project_id);
  const invLines = new Set(of('invoice_line').filter(inProj).map(l => l.invoice_id));
  const blockers = { invoices: of('invoice').filter(i => mine(i) || invLines.has(i.id)).length, time_entries: of('time_entry').filter(inProj).length,
    expenses: of('expense').filter(e => mine(e) || inProj(e)).length };
  const n = t => of(t).filter(mine).length;
  return { client: { id, name: client.name, archived: !!client.archived_at }, can_delete: !Object.values(blockers).some(Boolean), blockers,
    deletes: { projects: proj.size, tasks: of('task').filter(t => mine(t) || inProj(t)).length, content_items: n('content_item'), contacts: n('contact'), accesses: n('client_access'),
      onboarding_items: n('onboarding_item'), activities: n('activity'), kpi_snapshots: n('kpi_snapshot'), share_links: n('share_link'), strategy: n('client_strategy') },
    unlinks: { deals: n('deal'), proposals: n('proposal') } };
}
/** Los conteos en palabras, para la confirmación: { blockers, deletes, unlinks } → listas de «2 facturas», «1 proyecto»… (sin los ceros). */
export const deleteImpactText = imp => ({ blockers: countList(imp?.blockers, DELETE_BLOCKERS), deletes: countList(imp?.deletes, DELETE_GOES), unlinks: countList(imp?.unlinks, DELETE_STAYS) });
/** ¿Lo que escribió la persona es el nombre del cliente? (sin distinguir mayúsculas ni espacios de más, igual que delete_client). */
export const confirmsName = (typed, name) => !!String(name || '').trim() && String(typed || '').trim().toLowerCase() === String(name).trim().toLowerCase();
/** Mensaje de por qué no se puede borrar (el mismo texto que delete_client). */
export const deleteBlockedText = imp => 'No se puede eliminar a «' + imp.client.name + '»: tiene ' + deleteImpactText(imp).blockers.join(', ') + '. Archivalo para sacarlo de las listas sin perder ese historial.';

// ---------------------------------------------------------------- API real (Supabase)
// Sin las columnas de montos (no se pueden leer: 20261218000100_no_money); con proyectos:fees llegan por project_money (A.withMoney).
const PROJECT_COLS = 'id, client_id, name, kind, status, currency, pricing, hours_budget_minutes, rollover, rollover_cap_minutes, start_on, end_on, owner_id, archived_at';
const FEES = 'proyectos:fees';
const realApi = {
  async list(tid) { return check(await db.from('client').select('*').eq('tenant_id', tid).eq('is_internal', false).order('name')); },
  async members(tid) { return check(await db.from(app().memberTable).select('id, name, email, title, active').eq('tenant_id', tid).eq('kind', 'human').order('name')); },   // sin los agentes de IA
  async projects(tid) {
    const money = app().has(FEES);
    const [rows, amounts] = await Promise.all([db.from('project').select(PROJECT_COLS).eq('tenant_id', tid).then(check), money ? db.rpc('project_money').then(check) : null]);
    return A.withMoney(rows, amounts);
  },
  async fees(tid) { return app().has(FEES) ? check(await db.from('project_fee').select('project_id, effective_on, fee_cents').eq('tenant_id', tid)) : []; },
  async invoices(tid) { return check(await db.from('invoice').select('id, client_id, number, status, issue_date, due_date, currency, total_cents, paid_cents, fiscal_type, created_at').eq('tenant_id', tid)); },
  // El trigger de la base copia el checklist de onboarding de la plantilla: acá no se insertan ítems.
  async create(tid, row) { return check(await db.from('client').insert({ ...row, tenant_id: tid }).select().single()); },
  async update(tid, id, row) { return check(await db.from('client').update(row).eq('tenant_id', tid).eq('id', id).select().single()); },
  async setArchived(tid, id, archived) { return check(await db.from('client').update({ archived_at: archived ? new Date().toISOString() : null }).eq('tenant_id', tid).eq('id', id).select().single()); },
  // Borrar va solo por RPC: valida dueño o dirección, el nombre escrito y que no tenga facturas, horas ni gastos (un DELETE directo falla).
  async deletePreview(tid, id) { return check(await db.rpc('client_delete_preview', { p_id: id })); },
  async remove(tid, id, confirmName) { return check(await db.rpc('delete_client', { p_id: id, p_confirm_name: confirmName })); },
  async detail(tid, cid) {
    const q = t => db.from(t).select('*').eq('tenant_id', tid).eq('client_id', cid);
    const [contacts, access, items, activity] = await Promise.all([q('contact').order('name'), q('client_access').order('created_at'),
      q('onboarding_item').order('position'), q('activity').order('happened_at', { ascending: false }).limit(200)]);
    return { contacts: check(contacts), access: check(access), items: check(items), activity: check(activity) };
  },
  async saveContact(tid, row) {
    const { id, ...data } = row;
    if (data.is_primary) {   // uno solo por cliente: primero se desmarca el anterior
      let q = db.from('contact').update({ is_primary: false }).eq('tenant_id', tid).eq('client_id', data.client_id).eq('is_primary', true);
      if (id) q = q.neq('id', id);
      check(await q);
    }
    return id ? check(await db.from('contact').update(data).eq('tenant_id', tid).eq('id', id).select().single())
      : check(await db.from('contact').insert({ ...data, tenant_id: tid }).select().single());
  },
  async removeContact(tid, id) { check(await db.from('contact').delete().eq('tenant_id', tid).eq('id', id)); },
  async saveAccess(tid, row) {
    const { id, ...data } = row;
    return id ? check(await db.from('client_access').update(data).eq('tenant_id', tid).eq('id', id).select().single())
      : check(await db.from('client_access').insert({ ...data, tenant_id: tid }).select().single());
  },
  async grantAccess(tid, id, today) { return check(await db.from('client_access').update({ status: 'granted', granted_on: today }).eq('tenant_id', tid).eq('id', id).select().single()); },
  async removeAccess(tid, id) { check(await db.from('client_access').delete().eq('tenant_id', tid).eq('id', id)); },
  async addItem(tid, cid, title, position) { return check(await db.from('onboarding_item').insert({ tenant_id: tid, client_id: cid, title, position }).select().single()); },
  async setItemDone(tid, id, done, meId) {
    return check(await db.from('onboarding_item').update(done ? { done_at: new Date().toISOString(), done_by: meId } : { done_at: null, done_by: null }).eq('tenant_id', tid).eq('id', id).select().single());
  },
  async renameItem(tid, id, title) { return check(await db.from('onboarding_item').update({ title }).eq('tenant_id', tid).eq('id', id).select().single()); },
  async removeItem(tid, id) { check(await db.from('onboarding_item').delete().eq('tenant_id', tid).eq('id', id)); },
  async swapItems(tid, a, b) {
    check(await db.from('onboarding_item').update({ position: b.position }).eq('tenant_id', tid).eq('id', a.id));
    check(await db.from('onboarding_item').update({ position: a.position }).eq('tenant_id', tid).eq('id', b.id));
  },
  async addActivity(tid, row, meId) { return check(await db.from('activity').insert({ ...row, tenant_id: tid, author_id: meId }).select().single()); },
  /** Entregables de los proyectos y lo entregado. Sin la migración o sin permiso: listas vacías (la ficha dice «Sin entregables definidos»). */
  async deliverables(tid, projectIds) {
    if (!projectIds.length) return { deliverables: [], logs: [] };
    try {
      const deliverables = check(await db.from('project_deliverable').select('id, project_id, name, quantity, position').eq('tenant_id', tid).in('project_id', projectIds)) || [];
      const logs = deliverables.length ? check(await db.from('deliverable_log').select('id, deliverable_id, period, done').eq('tenant_id', tid).in('deliverable_id', deliverables.map(d => d.id))) || [] : [];
      return { deliverables, logs };
    } catch (_) { return { deliverables: [], logs: [] }; }
  },
  async work(tid, cid, projectIds, from, { to, expenses: withExpenses, rates: withRates }) {
    // Horas agregadas de todo el equipo (labor_cents solo con finanzas:view): project_usage, docs/DATA-MODEL.md
    const entries = projectIds.length ? db.rpc('project_usage', { p_from: from, p_to: to, p_project_ids: projectIds }) : null;
    const exp = withExpenses ? db.from('expense').select('client_id, project_id, date, amount_cents, currency, pass_through').eq('tenant_id', tid).gte('date', from)
      .or(`client_id.eq.${cid}` + (projectIds.length ? `,project_id.in.(${projectIds.join(',')})` : '')) : null;
    const fx = withRates ? db.from('fx_rate').select('currency, on_date, rate').eq('tenant_id', tid) : null;
    const [e, x, r] = await Promise.all([entries, exp, fx]);
    return { entries: e ? A.usageToEntries(check(e)) : [], expenses: x ? check(x) : [], rates: r ? check(r) : [] };
  },
  // Portal del cliente (share_link kind 'portal'): el token lo genera la base
  async portalLink(tid, cid) {
    const rows = check(await db.from('share_link').select('id, kind, client_id, token, label, expires_at, revoked_at, last_viewed_at, view_count, created_at')
      .eq('tenant_id', tid).eq('client_id', cid).eq('kind', 'portal').is('revoked_at', null).order('created_at', { ascending: false }).limit(1));
    return rows[0] || null;
  },
  async createPortalLink(tid, cid, label) { return check(await db.rpc('create_share_link', { p_kind: 'portal', p_client_id: cid, p_proposal_id: null, p_label: label, p_expires_at: null })); },
  async revokeLink(tid, id) { check(await db.rpc('revoke_share_link', { p_id: id })); },
  // Resumen de la estrategia del cliente (la edita el módulo Estrategia)
  async strategy(tid, cid) { return check(await db.from('client_strategy').select('*').eq('tenant_id', tid).eq('client_id', cid).maybeSingle()); },
};

// ---------------------------------------------------------------- API de la demo (mismas reglas y mensajes)
const own = (t, id) => { const r = table(t).get(id); if (!r) fail('No existe o no tenés acceso.', 'P0002'); return r; };
const editable = cid => { const c = own('client', cid); if (c.archived_at) fail('El cliente está archivado: restauralo para editarlo.'); return c; };
/** Lo mismo que devuelve project_usage en la base: filas agregadas por (proyecto, tarea, persona, mes, moneda); labor_cents solo con finanzas:view. */
function demoUsage(entries) {
  const fin = demoHas('finanzas:view'), m = new Map();
  for (const e of entries) {
    const period = A.periodOf(e.date), k = [e.project_id, e.task_id, e.member_id, period, e.rate_currency].join('|');
    const r = m.get(k) || m.set(k, { project_id: e.project_id, task_id: e.task_id ?? null, member_id: e.member_id, period, minutes: 0, billable_minutes: 0, labor_cents: fin ? 0 : null, rate_currency: e.rate_currency }).get(k);
    r.minutes += e.minutes; if (e.billable !== false) r.billable_minutes += e.minutes;
    if (fin) r.labor_cents += Math.round(e.minutes * (Number(e.cost_rate_cents) || 0) / 60);
  }
  return [...m.values()];
}
const IMPACT_TABLES = ['project', 'invoice', 'invoice_line', 'time_entry', 'expense', 'task', 'content_item', 'contact', 'client_access', 'onboarding_item', 'activity',
  'kpi_snapshot', 'share_link', 'client_strategy', 'deal', 'proposal'];
function demoImpact(id) {
  const c = own('client', id); if (c.is_internal) fail('El cliente interno de la agencia no se puede eliminar.');
  return deleteImpact(c, Object.fromEntries(IMPACT_TABLES.map(t => [t, table(t).list()])));
}
export const demoApi = {
  async list() { await delay(); requirePerm('clientes:view', 'No tenés permiso para ver clientes.'); return table('client').list(c => !c.is_internal); },
  async members() {
    await delay(60);
    return table('member').list(m => m.kind !== 'ai').map(({ id, name, email, title, active }) => ({ id, name, email, title, active })).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  },
  async projects() { await delay(60); return demoHas('proyectos:view') ? table('project').list().map(p => (demoHas(FEES) ? p : A.stripMoney(p))) : []; },
  async fees() { return demoHas(FEES) ? table('project_fee').list() : []; },
  async invoices() { await delay(60); return demoHas('facturacion:view') ? table('invoice').list() : []; },
  async create(_, row) {
    await delay(); requirePerm(MANAGE, NO_EDIT); vfail(validateClient(row));
    const c = table('client').insert({ ...row, is_internal: false, archived_at: null });
    // En la base lo hace un trigger: copia la plantilla de la agencia (o la de fábrica) como checklist de onboarding.
    (demoSettings()?.onboarding_template || ONBOARDING_TEMPLATE).forEach((title, position) =>
      table('onboarding_item').insert({ client_id: c.id, title, position, done_at: null, done_by: null }));
    return c;
  },
  async update(_, id, row) { await delay(); requirePerm(MANAGE, NO_EDIT); editable(id); vfail(validateClient(row)); return table('client').update(id, row); },
  async setArchived(_, id, archived) {
    await delay(150); requirePerm(MANAGE, NO_EDIT); CLIENT_ADMIN.forEach(p => requirePerm(p, NO_ARCHIVE)); own('client', id);
    return table('client').update(id, { archived_at: archived ? nowIso() : null });
  },
  async deletePreview(_, id) { await delay(120); CLIENT_ADMIN.forEach(p => requirePerm(p, NO_DELETE)); return demoImpact(id); },
  async remove(_, id, confirmName) {
    await delay(150); CLIENT_ADMIN.forEach(p => requirePerm(p, NO_DELETE));
    const imp = demoImpact(id), c = imp.client;
    if (!confirmsName(confirmName, c.name)) fail('Para eliminarlo, escribí el nombre del cliente tal cual: «' + c.name + '».', '22023');
    if (!imp.can_delete) fail(deleteBlockedText(imp), '23503');
    // Lo mismo que hacen las FK de la base: los proyectos con lo suyo, lo del cliente, y las oportunidades y propuestas quedan sin cliente.
    const drop = (t, pred) => table(t).list(pred).forEach(x => table(t).remove(x.id));
    const proj = new Set(table('project').list(p => p.client_id === id).map(p => p.id)), inProj = x => proj.has(x.project_id);
    const tasks = new Set(table('task').list(t => t.client_id === id || inProj(t)).map(t => t.id)), items = new Set(table('content_item').list(x => x.client_id === id).map(x => x.id));
    drop('task_comment', x => tasks.has(x.task_id)); drop('task_ai_run', x => tasks.has(x.task_id)); drop('content_comment', x => items.has(x.content_item_id));
    ['project_fee', 'project_deliverable', 'allocation'].forEach(t => drop(t, inProj));
    drop('task', t => tasks.has(t.id)); drop('project', p => proj.has(p.id));
    ['content_item', 'contact', 'client_access', 'onboarding_item', 'activity', 'kpi_snapshot', 'share_link', 'client_strategy'].forEach(t => drop(t, x => x.client_id === id));
    ['deal', 'proposal', 'connection_account'].forEach(t => table(t).list(x => x.client_id === id).forEach(x => table(t).update(x.id, { client_id: null })));
    table('client').remove(id);
    return { ...imp, deleted: true };
  },
  async detail(_, cid) {
    await delay(160); requirePerm('clientes:view', 'No tenés permiso para ver clientes.');
    return { contacts: table('contact').list(x => x.client_id === cid), access: table('client_access').list(x => x.client_id === cid),
      items: table('onboarding_item').list(x => x.client_id === cid).sort((a, b) => a.position - b.position),
      activity: table('activity').list(x => x.client_id === cid).sort((a, b) => b.happened_at.localeCompare(a.happened_at)) };
  },
  async saveContact(_, row) {
    await delay(); requirePerm(MANAGE, NO_EDIT); editable(row.client_id); vfail(validateContact(row));
    const { id, ...data } = row;
    if (data.is_primary) for (const x of table('contact').rows()) if (x.client_id === data.client_id && x.id !== id) x.is_primary = false;
    return id ? (own('contact', id), table('contact').update(id, data)) : table('contact').insert(data);
  },
  async removeContact(_, id) { await delay(); requirePerm(MANAGE, NO_EDIT); editable(own('contact', id).client_id); table('contact').remove(id); },
  async saveAccess(_, row) {
    await delay(); requirePerm(MANAGE, NO_EDIT); editable(row.client_id); vfail(validateAccess(row));
    const { id, ...data } = row;
    return id ? (own('client_access', id), table('client_access').update(id, data)) : table('client_access').insert(data);
  },
  async grantAccess(_, id, today) { await delay(150); requirePerm(MANAGE, NO_EDIT); editable(own('client_access', id).client_id); return table('client_access').update(id, { status: 'granted', granted_on: today }); },
  async removeAccess(_, id) { await delay(); requirePerm(MANAGE, NO_EDIT); editable(own('client_access', id).client_id); table('client_access').remove(id); },
  async addItem(_, cid, title, position) {
    await delay(150); requirePerm(MANAGE, NO_EDIT); editable(cid); vfail(validateItemTitle(title));
    return table('onboarding_item').insert({ client_id: cid, title: title.trim(), position, done_at: null, done_by: null });
  },
  async setItemDone(_, id, done) {
    await delay(100); requirePerm(MANAGE, NO_EDIT); editable(own('onboarding_item', id).client_id);
    return table('onboarding_item').update(id, done ? { done_at: nowIso(), done_by: demoMeId() } : { done_at: null, done_by: null });
  },
  async renameItem(_, id, title) { await delay(120); requirePerm(MANAGE, NO_EDIT); editable(own('onboarding_item', id).client_id); vfail(validateItemTitle(title)); return table('onboarding_item').update(id, { title: title.trim() }); },
  async removeItem(_, id) { await delay(120); requirePerm(MANAGE, NO_EDIT); editable(own('onboarding_item', id).client_id); table('onboarding_item').remove(id); },
  async swapItems(_, a, b) {
    await delay(100); requirePerm(MANAGE, NO_EDIT); editable(own('onboarding_item', a.id).client_id);
    table('onboarding_item').update(a.id, { position: b.position }); table('onboarding_item').update(b.id, { position: a.position });
  },
  async addActivity(_, row) {
    await delay(); requirePerm(MANAGE, NO_EDIT); editable(row.client_id); vfail(validateActivity(row));
    return table('activity').insert({ ...row, author_id: demoMeId() });
  },
  async deliverables(_, projectIds) {
    await delay(60); const ids = new Set(projectIds);
    if (!demoHas('proyectos:view')) return { deliverables: [], logs: [] };
    try {
      const deliverables = table('project_deliverable').list(d => ids.has(d.project_id)), dl = new Set(deliverables.map(d => d.id));
      return { deliverables, logs: table('deliverable_log').list(l => dl.has(l.deliverable_id)) };
    } catch (_) { return { deliverables: [], logs: [] }; }
  },
  async work(_, cid, projectIds, from, { to, expenses: withExpenses, rates: withRates }) {
    await delay(140); const ids = new Set(projectIds);
    return { entries: A.usageToEntries(demoUsage(table('time_entry').list(e => ids.has(e.project_id) && e.date >= from && e.date <= to))),
      expenses: withExpenses && demoHas('gastos:view') ? table('expense').list(x => x.date >= from && (x.client_id === cid || ids.has(x.project_id))) : [],
      rates: withRates ? table('fx_rate').list() : [] };
  },
  async portalLink(_, cid) {
    await delay(80); if (!demoHas(MANAGE)) requirePerm(PORTAL, NO_EDIT);
    return table('share_link').list(l => l.client_id === cid && l.kind === 'portal' && !l.revoked_at).sort((a, b) => b.created_at.localeCompare(a.created_at))[0] || null;
  },
  async createPortalLink(_, cid, label) {
    await delay(150);
    if (!demoHas(MANAGE)) {   // clientes:portal: si ya hay uno activo lo devuelve (como create_share_link); rotar o revocar, no
      requirePerm(PORTAL, NO_EDIT); own('client', cid);
      const cur = table('share_link').list(l => l.client_id === cid && l.kind === 'portal' && !l.revoked_at && (!l.expires_at || l.expires_at > nowIso()))[0];
      if (cur) return cur;
    } else editable(cid);
    const l = table('share_link').insert({ kind: 'portal', client_id: cid, proposal_id: null, token: newToken(), label, expires_at: null, revoked_at: null,
      last_viewed_at: null, view_count: 0, created_by: demoMeId() });
    saveDemoLinks(table('share_link').rows()); return l;
  },
  async revokeLink(_, id) {
    await delay(120); requirePerm(MANAGE, NO_EDIT);
    const l = own('share_link', id); if (l.kind !== 'portal') fail('No tenés permiso para hacer esto.', '42501');
    table('share_link').update(id, { revoked_at: nowIso() }); saveDemoLinks(table('share_link').rows());
  },
  async strategy(_, cid) { await delay(80); return table('client_strategy').find(x => x.client_id === cid); },
};
if (demo) mergeDemoLinks(table('share_link').rows());   // links del portal creados en esta demo (la pestaña del portal los ve igual)
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
const blankDraft = () => ({ name: '', legal_name: '', cuit: '', tax_condition: 'RI', country: 'AR', currency: cfg.CURRENCY || 'ARS', status: 'onboarding', health: 'good',
  owner_id: app()?.me?.id || '', industry: '', website: '', notes: '', started_on: '', churned_on: '', address: '', foreign_tax_id: '' });
const draftOf = c => ({ name: c.name || '', legal_name: c.legal_name || '', cuit: c.cuit ? A.fmtCuit(c.cuit) : '', tax_condition: c.tax_condition || 'RI', country: c.country || 'AR',
  currency: c.currency || 'ARS', status: c.status, health: c.health || 'good', owner_id: c.owner_id || '', industry: c.industry || '', website: c.website || '',
  notes: c.notes || '', started_on: c.started_on || '', churned_on: c.churned_on || '', address: c.address || '', foreign_tax_id: c.foreign_tax_id || '' });
const localInput = (d = new Date()) => { const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
const FIELD_LABEL = { name: 'Nombre comercial', legal_name: 'Razón social', cuit: 'CUIT', tax_condition: 'Condición fiscal', country: 'País', currency: 'Moneda', status: 'Estado', health: 'Salud', churned_on: 'Fecha de baja', website: 'Web', notes: 'Notas', address: 'Domicilio', foreign_tax_id: 'Identificación tributaria' };
const ACT_ICON = { note: 'pencil', call: 'phone', meeting: 'users', email: 'mail', whatsapp: 'message' };
const STATUS_CLASS = { onboarding: 'accent', active: '', paused: 'warn', churned: 'muted' };
const HEALTH_PACE = { good: 'pace-ok', watch: 'pace-warn', risk: 'pace-over' };
const ACCESS_CLASS = { granted: 'ok', requested: 'warn', revoked: 'muted' };
const INV_CLASS = { draft: 'muted', issued: '', partial: 'accent', overdue: 'bad', paid: 'ok', void: 'muted' };

function clientsPage() {
  return {
    ...helpers, cfg, CURRENCIES, COUNTRIES, A_fmtCuit: A.fmtCuit, PLATFORMS, ACCESS_STATUS, KINDS, TAX, STATUSES, HEALTH,
    loaded: false, loading: false, loadError: '', busy: false, listGen: 0, loadPromise: null, sample: null,
    clients: [], members: [], projects: [], fees: [], invoices: [],
    q: '', show: 'active', owner: '', archived: false,
    // panel
    mode: 'view', cid: null, tab: 'resumen', draft: blankDraft(), original: '', error: '', tried: false, errField: '',
    detail: null, detailError: '', detailGen: 0,
    work: null, workFor: null, workLoading: false, workError: '', workGen: 0,
    ct: null, ctError: '', ctField: '', ctOrig: '', ac: null, acError: '', acField: '', acOrig: '',
    newItem: '', itemError: '', editItem: null, itemBusy: false,
    act: { kind: 'note', body: '', happened_at: '' }, actError: '',
    confirmBox: { title: '', desc: '', label: '', run: null, destructive: true },
    del: { impact: null, typed: '', error: '' },
    portal: null, portalLoaded: false, portalBusy: false, portalError: '', portalGen: 0,
    strat: null, stratLoaded: false, stratError: '', stratGen: 0,

    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().has('clientes:view') && !this.loaded) this.load(); };
      this.$watch('$store.app.view', maybeLoad); this.$watch('$store.app.page', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.clients = []; this.work = null; this.workFor = null; Alpine.store('counts').clients = null;
        if (!app().has('clientes:view')) { this.$refs.drawer?.open && this.$refs.drawer.close(); return; }
        maybeLoad(); if (this.$refs.drawer?.open && this.mode === 'view') this.loadDetail();
      });
      let t = null;
      window.addEventListener('gf:data-changed', e => {
        const tb = e.detail?.table; if (e.detail?.source === 'clients' || !this.loaded) return;
        if (['client', 'project', 'project_fee', 'invoice', 'invoice_line', 'payment', 'member', 'tenant_settings'].includes(tb)) { clearTimeout(t); t = setTimeout(() => this.load(true), 150); }
        if (tb === 'client_strategy' && this.$refs.drawer?.open && this.mode === 'view') this.loadStrategy();
        if (['time_entry', 'expense', 'fx_rate', 'project', 'project_fee', 'project_deliverable', 'deliverable_log'].includes(tb)) { this.workFor = null; if (this.$refs.drawer?.open && ['proyectos', 'rentabilidad'].includes(this.tab)) this.loadWork(); }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'clients' && this.loaded) this.load(true); });   // refresco automático del shell
      maybeLoad();
    },

    // ---- permisos (solo para mostrar u ocultar: la base valida de nuevo)
    get canManage() { return app().has(MANAGE); },
    /** Ve, copia y comparte el link del portal (y lo crea si no hay): clientes:portal, que clientes:manage incluye. */
    get canPortal() { return app().has(PORTAL) || this.canManage; },
    /** Candado del título: «Solo lectura» si no hace nada; «Datos en solo lectura» si comparte el portal pero no edita. */
    get lockText() { return this.mode !== 'view' || this.canManage ? '' : this.canPortal ? 'Datos en solo lectura' : 'Solo lectura'; },
    /** Archivar, restaurar y eliminar: solo dueño o dirección. */
    get canAdmin() { return isClientAdmin(p => app().has(p)); },
    get canBilling() { return app().has('facturacion:view'); },
    get canInvoice() { return app().has('facturacion:manage'); },
    get canFinance() { return app().has('finanzas:view'); },
    /** Fee mensual de los clientes y montos de sus proyectos: solo con proyectos:fees. */
    get canFees() { return app().has(FEES); },
    get canProjects() { return app().has('proyectos:view'); },
    get canNewProject() { return app().has('proyectos:manage'); },
    get isMac() { return app().isMac; },
    get today() { return app().today; },
    get period() { return A.periodOf(this.today); },
    get alertCfg() { return app().settings?.alert_config || {}; },

    async load(quiet = false) {
      if (!app().has('clientes:view') || !app().tenant) return;
      this.loaded = true; if (!quiet) this.loading = true; this.loadError = '';
      const gen = ++this.listGen, tid = app().tenant.id, a = api();
      this.loadPromise = (async () => {
        try {
          sampleInfo({ fresh: true }).then(x => { if (gen === this.listGen) this.sample = x; }, () => {});
          const [clients, members, projects, fees, invoices] = await Promise.all([a.list(tid), a.members(tid).catch(() => []),
            this.canProjects ? a.projects(tid).catch(() => []) : [], this.canProjects ? a.fees(tid).catch(() => []) : [], this.canBilling ? a.invoices(tid).catch(() => []) : []]);
          if (gen !== this.listGen) return;
          Object.assign(this, { clients, members, projects, fees, invoices });
          Alpine.store('counts').clients = clients.filter(c => !c.archived_at && statusGroup(c.status) === 'active').length || null;
        } catch (e) {
          if (gen === this.listGen) this.loadError = /fetch|network/i.test(this.msg(e)) ? 'No hay conexión con el servidor. Revisá internet y volvé a intentar.' : this.msg(e);
        }
        if (gen === this.listGen) this.loading = false;
      })();
      return this.loadPromise;
    },

    /** ¿Es un cliente de los datos de ejemplo? (marca «Ejemplo»; se borran desde Inicio). */
    isSample(id) { return !!this.sample?.has('client', id); },

    // ---- datos derivados de la lista
    decorate(c) {
      return { ...c, fees: monthlyFees(this.projects, c.id, this.period, this.fees),
        bal: balances(this.invoices, c.id, this.today, this.alertCfg.invoice_overdue_grace_days || 0) };
    },
    get rows() { return this.clients.map(c => this.decorate(c)); },
    get live() { return this.clients.filter(c => !c.archived_at); },
    get counts() {
      const l = this.live, n = g => l.filter(c => statusGroup(c.status) === g).length;
      const od = this.canBilling ? this.invoices.filter(i => i.status === 'issued' && A.balanceOf(i) > 0 && A.invoiceDisplayStatus(i, this.today, this.alertCfg.invoice_overdue_grace_days || 0) === 'overdue') : [];
      return { active: n('active'), paused: n('paused'), churned: n('churned'), all: l.length, archived: this.clients.length - l.length,
        onboarding: l.filter(c => c.status === 'onboarding').length, risk: l.filter(c => statusGroup(c.status) === 'active' && c.health === 'risk').length,
        overdue: new Set(od.map(i => i.client_id)).size, overdueInv: od.length };
    },
    get owners() { const ids = new Set(this.clients.map(c => c.owner_id).filter(Boolean)); return this.members.filter(m => ids.has(m.id)); },
    get shown() {
      const meId = app().me?.id;
      return this.rows.filter(c => (this.archived ? !!c.archived_at : !c.archived_at && (this.show === 'all' || statusGroup(c.status) === this.show))
        && (!this.owner || (this.owner === 'none' ? !c.owner_id : this.owner === 'me' ? c.owner_id === meId : c.owner_id === this.owner)) && matchClient(c, this.q))
        .sort((a, b) => a.name.localeCompare(b.name, 'es'));
    },
    get filtered() { return !!(this.q || this.owner || this.archived || this.show !== 'active'); },
    clearFilters() { this.q = ''; this.owner = ''; this.archived = false; this.show = 'active'; },

    // ---- textos y clases
    memberName(id) { return this.members.find(m => m.id === id)?.name || ''; },
    statusClass(s) { return STATUS_CLASS[s] || ''; },
    healthPace(h) { return HEALTH_PACE[h] || ''; },
    accessClass(s) { return ACCESS_CLASS[s] || ''; },
    actIcon(k) { return ACT_ICON[k] || 'pencil'; },
    moneyText(list, short = true) { return list?.length ? list.map(m => short ? this.fmtCentsShort(m.cents, m.currency) : this.fmtCents(m.cents, m.currency)).join(' + ') : '—'; },
    countryName(c) { return COUNTRIES[c] || c; },
    get countryOptions() { const k = Object.keys(COUNTRIES); return this.draft.country && !k.includes(this.draft.country) ? [this.draft.country, ...k] : k; },
    get currencyOptions() { return this.draft.currency && !CURRENCIES.includes(this.draft.currency) ? [this.draft.currency, ...CURRENCIES] : CURRENCIES; },
    get ownerOptions() { return this.members.filter(m => m.active !== false || m.id === this.draft.owner_id); },
    safeHttps,
    isMonthly: x => x?.kind === 'retainer',
    waLink, telHref,
    refHref(r) { return safeHttps(r); },

    // ---- panel del cliente
    get current() { const c = this.cid && this.clients.find(x => x.id === this.cid); return c ? this.decorate(c) : null; },
    get readOnly() { return !this.canManage || (this.mode === 'view' && !!this.current?.archived_at); },
    get canEdit() { return this.mode === 'view' && this.canManage && !this.current?.archived_at; },
    get tabs() {
      const d = this.detail, done = d ? d.items.filter(i => i.done_at).length : 0;
      return [
        { id: 'resumen', label: 'Resumen' },
        { id: 'datos', label: 'Datos' },
        this.canStrategy && { id: 'estrategia', label: 'Estrategia' },
        { id: 'contactos', label: 'Contactos', n: d?.contacts.length },
        { id: 'accesos', label: 'Accesos', n: d?.access.length },
        { id: 'onboarding', label: 'Onboarding', n: d && d.items.length ? done + '/' + d.items.length : null },
        { id: 'actividad', label: 'Actividad', n: d?.activity.length },
        this.canProjects && { id: 'proyectos', label: 'Proyectos', n: this.clientProjects.length },
        this.canFinance && { id: 'rentabilidad', label: 'Rentabilidad' },
        this.canBilling && { id: 'facturacion', label: 'Facturación' },
      ].filter(Boolean);
    },
    setTab(id, focus = false) {
      this.tab = id;
      if (['proyectos', 'rentabilidad'].includes(id)) this.loadWork();
      this.$nextTick(() => { const b = document.getElementById('cl-tab-' + id); b?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); if (focus) b?.focus(); });
    },
    tabKey(e) {
      const to = tabFromKey(e.key, this.tabs.map(t => t.id), this.tab);
      if (to) { e.preventDefault(); this.setTab(to, true); }
    },
    resetForms() {
      Object.assign(this, { error: '', tried: false, errField: '', ct: null, ctError: '', ctField: '', ctOrig: '', ac: null, acError: '', acField: '', acOrig: '', newItem: '', itemError: '', editItem: null,
        act: { kind: 'note', body: '', happened_at: localInput() }, actError: '' });
    },
    get draftKey() { return JSON.stringify(normalizeClient(this.draft, this.today)); },
    get dirty() { return this.draftKey !== this.original; },
    /** Formularios chicos a medio llenar (contacto, acceso, ítem, registro): también se pierden al cerrar el panel. */
    get subDirty() {
      return (!!this.ct && JSON.stringify(this.ct) !== this.ctOrig) || (!!this.ac && JSON.stringify(this.ac) !== this.acOrig) || !!this.newItem.trim() || !!this.act.body.trim() || !!this.editItem;
    },
    get ownerLabel() {
      const o = this.owner; if (!o) return 'Responsable';
      return o === 'me' ? 'Mis clientes' : o === 'none' ? 'Sin asignar' : (this.memberName(o) || 'Responsable');
    },
    get anyDirty() { return this.dirty || this.subDirty; },
    get errMap() { return this.tried ? Object.fromEntries(clientErrors(normalizeClient(this.draft, this.today)).map(e => [e.field, e.message])) : {}; },
    get errCount() { return Object.keys(this.errMap).length; },
    invalid(f) { return this.errMap[f] ? 'true' : null; },
    get formSummary() {
      if (this.mode === 'create') return this.errCount ? '' : (this.dirty ? '' : 'Falta el nombre');
      return this.dirty ? 'Hay cambios sin guardar' : this.subDirty ? 'Hay datos sin guardar en esta pestaña' : 'Sin cambios';
    },

    /** `opts.tab`: pestaña con la que se abre (p. ej. 'estrategia' al volver del editor de estrategia). */
    async openClient(id, opts = {}) {
      if (app().page !== 'clients' && !(await app().go('clients'))) return;
      if (!this.clients.some(c => c.id === id)) { if (!this.loaded || !this.loadPromise) this.load(true); await this.loadPromise; }
      if (!this.clients.some(c => c.id === id)) await this.load(true);
      const c = this.clients.find(x => x.id === id);
      if (!c) return app().toast('error', 'No se encontró el cliente', 'Puede que no exista o que no tengas acceso.');
      this.mode = 'view'; this.cid = id; this.tab = opts.tab && this.tabs.some(t => t.id === opts.tab) ? opts.tab : 'resumen'; this.draft = draftOf(c); this.original = this.draftKey; this.resetForms();
      this.detail = null; this.workFor = null; this.work = null;
      const d = this.$refs.drawer; if (!d.open) d.showModal();
      guardDialog(d, () => this.anyDirty);
      this.$nextTick(() => d.querySelector('.cl-close')?.focus());
      this.loadDetail(); this.loadPortal(); this.loadStrategy();
    },
    async openCreate() {
      if (!this.canManage) return app().toast('error', 'No tenés permiso para crear clientes', 'Pedile a quien administra la agencia que te dé «Crear y editar clientes».');
      if (app().page !== 'clients' && !(await app().go('clients'))) return;
      this.mode = 'create'; this.cid = null; this.tab = 'datos'; this.draft = blankDraft(); this.original = this.draftKey; this.detail = null; this.resetForms();
      const d = this.$refs.drawer; if (!d.open) d.showModal();
      guardDialog(d, () => this.anyDirty);
      this.$nextTick(() => document.getElementById('cl-f-name')?.focus());
    },
    /** Cierra el panel; con cambios sin guardar pregunta antes (devuelve false si se decide quedarse). */
    async closeDrawer() { return closeGuarded(this.$refs.drawer); },
    onCountry() { if (this.draft.country !== 'AR' && ['RI', 'MONO', 'EXENTO'].includes(this.draft.tax_condition)) this.draft.tax_condition = 'EXTERIOR'; },
    get foreign() { return isForeign(this.draft); },
    get countryHint() { return exportCountryHint(this.draft); },
    isForeign,
    /** Error de guardado: si la base todavía no tiene las columnas de la Factura E, lo dice en vez de mostrar el error crudo. */
    saveErrorText(e) {
      if (isMissingColumn(e) && /address|foreign_tax_id/.test(e?.message || '')) {
        console.warn('Falta aplicar la migración 20261206000100_factura_e.sql en Supabase.');
        return 'Falta aplicar la actualización de la base para guardar el domicilio y la identificación tributaria (Factura E). Avisá a quien administra el sistema; el resto de la ficha se puede guardar dejando esos dos campos como estaban.';
      }
      return this.msg(e);
    },
    fmtCuitField() { if (A.validCuit(this.draft.cuit)) this.draft.cuit = A.fmtCuit(this.draft.cuit); },

    async save() {
      if (this.busy || this.readOnly) return;
      this.tried = true; this.error = '';
      const row = normalizeClient(this.draft, this.today), errs = clientErrors(row);
      if (errs.length) {
        this.error = errs.length === 1 ? errs[0].message : 'Hay ' + errs.length + ' campos para revisar: ' + errs.map(e => FIELD_LABEL[e.field] || e.field).join(', ') + '.';
        this.errField = errs[0].field; this.tab = 'datos';
        this.$nextTick(() => focusFirstError(this.$refs.drawer));
        return;
      }
      this.busy = true;
      try {
        const tid = app().tenant.id;
        if (this.mode === 'create') {
          const c = await api().create(tid, clientPatch(row));
          app().toast('success', 'Cliente creado', 'Se armó su checklist de onboarding. Ahora sumá contactos y accesos.');
          emitChange('client', 'clients'); await this.load(true); this.busy = false;
          return this.openClient(c.id);
        }
        await api().update(tid, this.cid, clientPatch(row, this.clients.find(x => x.id === this.cid)));
        app().toast('success', 'Cambios guardados', row.name);
        emitChange('client', 'clients'); await this.load(true);
        const c = this.clients.find(x => x.id === this.cid); if (c) { this.draft = draftOf(c); this.original = this.draftKey; this.tried = false; }
      } catch (e) { this.error = this.saveErrorText(e); app().toast('error', 'No se pudo guardar', this.error); }
      this.busy = false;
    },
    editName() { this.setTab('datos'); this.$nextTick(() => { const f = document.getElementById('cl-f-name'); f?.focus(); f?.select(); }); },
    seeError() { this.tab = 'datos'; this.$nextTick(() => { if (!focusFirstError(this.$refs.drawer)) this.$refs.drawer.querySelector('.drawer-body')?.scrollTo({ top: 0, behavior: 'smooth' }); }); },
    discard() { if (this.mode === 'create') return this.closeDrawer(); const c = this.clients.find(x => x.id === this.cid); if (c) { this.draft = draftOf(c); this.original = this.draftKey; } this.tried = false; this.error = ''; },
    askArchive() {
      const c = this.current; if (!c || this.busy || !this.canAdmin) return;
      if (c.archived_at) return this.toggleArchive();
      this.ask({ title: '¿Archivar a ' + c.name + '?', desc: 'Deja de aparecer en las listas, los selectores y los tableros, junto con sus proyectos, tareas y contenidos' + (this.hoursOn ? ', y ya no se le cargan horas' : '') + '. No se borra nada: podés restaurarlo desde «Archivados».', label: 'Archivar', run: () => this.toggleArchive() });
    },
    /** Pide a la base qué pasa si se borra (conteos) y abre la confirmación: o explica por qué no se puede, o pide escribir el nombre. */
    async askDelete() {
      const c = this.current; if (!c || this.busy || !this.canAdmin) return;
      this.busy = true; this.error = '';
      try { this.del = { impact: await api().deletePreview(app().tenant.id, c.id), typed: '', error: '' }; this.$refs.delDialog.showModal(); }
      catch (e) { this.error = this.msg(e); app().toast('error', 'No se pudo eliminar', this.error); }
      this.busy = false;
    },
    get delText() { return deleteImpactText(this.del.impact); },
    get delReady() { return !!this.del.impact?.can_delete && confirmsName(this.del.typed, this.del.impact.client.name); },
    closeDelete() { this.$refs.delDialog.close(); },
    archiveInstead() { this.closeDelete(); return this.toggleArchive(); },
    async doDelete() {
      const c = this.current; if (!c || this.busy || !this.delReady) return; this.busy = true; this.del.error = '';
      try {
        await api().remove(app().tenant.id, c.id, this.del.typed);
        this.closeDelete(); app().toast('success', 'Se eliminó «' + c.name + '»', '');
        // Se fueron también sus proyectos, tareas y contenidos: que las otras pantallas se enteren.
        ['client', 'project', 'task', 'content_item', 'deal', 'proposal'].forEach(t => emitChange(t, 'clients'));
        this.$refs.drawer.close?.(); await this.load(true);
      } catch (e) { this.del.error = this.msg(e); }
      this.busy = false;
    },
    async toggleArchive() {
      const c = this.current; if (!c || this.busy) return; this.busy = true; this.error = '';
      try {
        await api().setArchived(app().tenant.id, c.id, !c.archived_at);
        app().toast('success', c.archived_at ? 'Se restauró «' + c.name + '»' : 'Se archivó «' + c.name + '»', c.archived_at ? '' : 'Ya no aparece en la lista. Lo encontrás en «Archivados».');
        emitChange('client', 'clients'); await this.load(true);
      } catch (e) { this.error = this.msg(e); app().toast('error', 'No se pudo completar', this.error); }
      this.busy = false;
    },

    // ---- detalle (contactos, accesos, onboarding, actividad)
    async loadDetail() {
      const cid = this.cid, gen = ++this.detailGen; if (!cid) return;
      this.detailError = '';
      try { const d = await api().detail(app().tenant.id, cid); if (gen === this.detailGen && cid === this.cid) this.detail = d; }
      catch (e) { if (gen === this.detailGen) this.detailError = this.msg(e); }
    },
    async run(fn, { err = 'error', ok, okDetail = '', table: t, reload = true } = {}) {
      this.itemBusy = true; this[err] = '';
      try { const r = await fn(); if (ok) app().toast('success', ok, okDetail); if (t) emitChange(t, 'clients'); if (reload) await this.loadDetail(); this.itemBusy = false; return r ?? true; }
      catch (e) { this[err] = this.msg(e); this.itemBusy = false; return false; }
    },
    get contacts() { return (this.detail?.contacts || []).slice().sort((a, b) => (b.is_primary - a.is_primary) || a.name.localeCompare(b.name, 'es')); },
    get primary() { return this.contacts.find(x => x.is_primary) || null; },
    editContact(c = null) {
      this.ctError = ''; this.ctField = '';
      this.ct = c ? { ...c, email: c.email || '', phone: c.phone || '', role: c.role || '', notes: c.notes || '' }
        : { id: null, client_id: this.cid, name: '', role: '', email: '', phone: '', whatsapp: false, is_primary: !this.contacts.length, notes: '' };
      this.ctOrig = JSON.stringify(this.ct);
      this.$nextTick(() => document.getElementById('cl-ct-name')?.focus());
    },
    async saveContact() {
      const row = normalizeContact({ ...this.ct, client_id: this.cid }), v = validateContact(row);
      if (v) { this.ctError = v.message; this.ctField = v.field; return document.getElementById('cl-ct-' + v.field)?.focus(); }
      if (await this.run(() => api().saveContact(app().tenant.id, row), { err: 'ctError', ok: row.id ? 'Contacto actualizado' : 'Contacto agregado', okDetail: row.name, table: 'contact' })) this.ct = null;
    },
    askRemoveContact(c) {
      this.ask({ title: '¿Quitar a ' + c.name + '?', desc: 'Se borra el contacto de la ficha del cliente. El historial no cambia.', label: 'Quitar contacto',
        run: () => this.run(() => api().removeContact(app().tenant.id, c.id), { err: 'ctError', ok: 'Contacto quitado', okDetail: c.name, table: 'contact' }) });
    },

    get accessList() { return (this.detail?.access || []).slice().sort((a, b) => ACCESS_STATUS.indexOf(a.status) - ACCESS_STATUS.indexOf(b.status) || this.lbl('accessPlatform', a.platform).localeCompare(this.lbl('accessPlatform', b.platform), 'es')); },
    get accessGranted() { return (this.detail?.access || []).filter(a => a.status === 'granted').length; },
    editAccess(a = null) {
      this.acError = ''; this.acField = '';
      this.ac = a ? { ...a, account_ref: a.account_ref || '', notes: a.notes || '', granted_on: a.granted_on || '' }
        : { id: null, client_id: this.cid, platform: 'meta_bm', account_ref: '', status: 'requested', granted_on: '', notes: '' };
      this.acOrig = JSON.stringify(this.ac);
      this.$nextTick(() => document.getElementById('cl-ac-platform')?.focus());
    },
    async saveAccess() {
      const row = normalizeAccess({ ...this.ac, client_id: this.cid }, this.today), v = validateAccess(row);
      if (v) { this.acError = v.message; this.acField = v.field; return document.getElementById('cl-ac-' + v.field)?.focus(); }
      if (await this.run(() => api().saveAccess(app().tenant.id, row), { err: 'acError', ok: row.id ? 'Acceso actualizado' : 'Acceso registrado', okDetail: this.lbl('accessPlatform', row.platform), table: 'client_access' })) this.ac = null;
    },
    grant(a) { return this.run(() => api().grantAccess(app().tenant.id, a.id, this.today), { err: 'acError', ok: 'Acceso otorgado', okDetail: this.lbl('accessPlatform', a.platform), table: 'client_access' }); },
    askRemoveAccess(a) {
      this.ask({ title: '¿Quitar el acceso a ' + this.lbl('accessPlatform', a.platform) + '?', desc: 'Se borra solo del registro. Si todavía tenemos acceso en la plataforma, quitalo allá también.', label: 'Quitar del registro',
        run: () => this.run(() => api().removeAccess(app().tenant.id, a.id), { err: 'acError', ok: 'Acceso quitado del registro', table: 'client_access' }) });
    },

    get items() { return (this.detail?.items || []).slice().sort((a, b) => a.position - b.position); },
    get itemsDone() { return this.items.filter(i => i.done_at).length; },
    get itemsPct() { return this.pct(this.itemsDone, this.items.length); },
    toggleItem(i) { return this.run(() => api().setItemDone(app().tenant.id, i.id, !i.done_at, app().me?.id), { err: 'itemError', table: 'onboarding_item' }); },
    async addItem() {
      const t = this.newItem.trim(), v = validateItemTitle(t); if (v) { this.itemError = v; return document.getElementById('cl-new-item')?.focus(); }
      const pos = this.items.reduce((m, i) => Math.max(m, i.position), -1) + 1;
      if (await this.run(() => api().addItem(app().tenant.id, this.cid, t, pos), { err: 'itemError', table: 'onboarding_item' })) { this.newItem = ''; this.$nextTick(() => document.getElementById('cl-new-item')?.focus()); }
    },
    startRename(i) { this.editItem = { id: i.id, title: i.title }; this.itemError = ''; this.$nextTick(() => document.getElementById('cl-item-edit')?.focus()); },
    async saveRename() {
      const e = this.editItem; if (!e) return; const i = this.items.find(x => x.id === e.id);
      if (!i || e.title.trim() === i.title) { this.editItem = null; return; }
      const v = validateItemTitle(e.title); if (v) { this.itemError = v; return; }
      if (await this.run(() => api().renameItem(app().tenant.id, e.id, e.title.trim()), { err: 'itemError', table: 'onboarding_item' })) this.editItem = null;
    },
    askRemoveItem(i) {
      this.ask({ title: '¿Quitar «' + i.title + '»?', desc: 'Se borra el ítem del checklist de onboarding.', label: 'Quitar ítem', run: () => this.removeItem(i) });
    },
    removeItem(i) { return this.run(() => api().removeItem(app().tenant.id, i.id), { err: 'itemError', ok: 'Ítem quitado', okDetail: i.title, table: 'onboarding_item' }); },
    async moveItem(i, dir) {
      const list = this.items, k = list.findIndex(x => x.id === i.id), j = k + dir; if (j < 0 || j >= list.length) return;
      let a = list[k], b = list[j];
      if (a.position === b.position) { a = { ...a, position: k }; b = { ...b, position: j }; }   // posiciones repetidas: se ordenan por índice
      await this.run(() => api().swapItems(app().tenant.id, a, b), { err: 'itemError', table: 'onboarding_item' });
      this.$nextTick(() => document.getElementById(`cl-item-${i.id}-${dir < 0 ? 'up' : 'down'}`)?.focus());
    },

    get activity() { return (this.detail?.activity || []).slice().sort((a, b) => String(b.happened_at).localeCompare(String(a.happened_at))); },
    async addActivity() {
      const a = { client_id: this.cid, kind: this.act.kind, body: this.act.body.trim(), happened_at: this.act.happened_at ? new Date(this.act.happened_at).toISOString() : '' };
      const v = validateActivity(a); if (v) { this.actError = v; return document.getElementById('cl-act-body')?.focus(); }
      if (await this.run(() => api().addActivity(app().tenant.id, a, app().me?.id), { err: 'actError', ok: 'Se agregó al historial', okDetail: this.lbl('activityKind', a.kind), table: 'activity' }))
        this.act = { kind: a.kind, body: '', happened_at: localInput() };
    },

    // ---- proyectos, consumo y rentabilidad
    get clientProjects() {
      const order = { active: 0, paused: 1, done: 2, cancelled: 3 };
      return this.projects.filter(p => p.client_id === this.cid && !p.archived_at)
        .sort((a, b) => (b.kind === 'retainer') - (a.kind === 'retainer') || (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.name.localeCompare(b.name, 'es'));
    },
    async loadWork(force = false) {
      const cid = this.cid; if (!cid || (!force && this.workFor === cid)) return;
      const gen = ++this.workGen; this.workLoading = true; this.workError = '';
      try {
        const ids = this.projects.filter(p => p.client_id === cid).map(p => p.id);
        const [w, dv] = await Promise.all([api().work(app().tenant.id, cid, ids, A.addMonths(this.period, -4), { to: this.today, expenses: this.canFinance, rates: this.canFinance }),
          this.hoursOn ? null : api().deliverables(app().tenant.id, ids)]);
        if (gen === this.workGen && cid === this.cid) { this.work = { ...w, deliverables: dv?.deliverables || [], logs: dv?.logs || [] }; this.workFor = cid; }
      } catch (e) { if (gen === this.workGen) this.workError = this.msg(e); }
      if (gen === this.workGen) this.workLoading = false;
    },
    /** Módulo Horas encendido. Apagado: cada proyecto muestra el avance de sus entregables en lugar del consumo de horas. */
    get hoursOn() { void app().settings; return app().hoursOn; },   // lee settings para que la vista se entere cuando se prende o apaga el módulo
    get burns() {
      const w = this.work, ac = this.alertCfg, hours = this.hoursOn;
      return this.clientProjects.map(p => ({ ...p, burn: hours && w && ['active', 'paused'].includes(p.status)
        ? projectBurn(p, w.entries, this.fees, this.today, { warnPct: ac.burn_warn_pct ?? 80, critPct: ac.burn_crit_pct ?? 100 }) : null,
        dl: !hours && w && ['active', 'paused'].includes(p.status) ? projectDelivery(p, w.deliverables, w.logs, this.today) : null,
        fee: p.kind === 'retainer' ? A.feeFor(p, this.period, this.fees) : Number(p.fee_cents) || 0 }));
    },
    burnWidth(b) { return Number.isFinite(b.pct) ? Math.min(100, Math.max(0, b.pct)) : 100; },
    burnText(b) {
      if (!b.total) return b.used ? this.fmtHours(b.used) + ' h cargadas, sin horas incluidas' : 'Sin presupuesto de horas';
      return this.fmtHours(b.used) + ' de ' + this.fmtHours(b.total) + ' h · ' + this.pctText(b.pct, 0);
    },
    paceLabel(p) { return PACE_TEXT[p] || ''; },
    async openProject(id) { if (await app().go('projects')) instanceOf('projects')?.openProject?.(id); },
    async newProject() { const cid = this.cid; if (await app().go('projects')) instanceOf('projects')?.openCreate?.({ client_id: cid }); },
    get profit() {
      if (!this.work || !this.canFinance) return null;
      const projects = this.projects.filter(p => p.client_id === this.cid), w = this.work, base = cfg.CURRENCY || 'ARS', currency = cfg.REPORT_CURRENCY || base;
      const ctx = { rates: w.rates, base, fees: this.fees, entries: w.entries, expenses: w.expenses };
      const r = profitRows(projects, this.today, currency, ctx);
      const curs = [currency, ...projects.map(p => p.currency), ...w.entries.map(e => e.rate_currency || base), ...w.expenses.map(x => x.currency)];
      const missing = r.rows.some(x => x.missing_fx) || r.closed.missing_fx ? missingRates(curs, w.rates, base, r.periods.map(p => A.periodEnd(p) < this.today ? A.periodEnd(p) : this.today)) : [];
      const converted = curs.some(c => c && c !== currency);
      return { ...r, currency, missing, converted, any: r.rows.some(x => x.revenue || x.cost) };
    },
    monthName(p) {
      try { const t = new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(A.dayNum(p) * 864e5).replace(' de ', ' '); return t.charAt(0).toUpperCase() + t.slice(1); }
      catch { return p.slice(0, 7); }
    },
    pctOrDash(v) { return v == null ? '—' : this.pctText(v, 0); },
    approx(profit) { return profit?.converted ? '≈ ' : ''; },
    rateText(c, cur) { return c == null ? '—' : this.fmtCentsShort(c, cur) + '/h'; },

    // ---- facturación
    get clientInvoices() {
      const g = this.alertCfg.invoice_overdue_grace_days || 0;
      return this.invoices.filter(i => i.client_id === this.cid).map(i => ({ ...i, shown: A.invoiceDisplayStatus(i, this.today, g), balance: A.balanceOf(i) }))
        .sort((a, b) => String(b.issue_date || b.created_at || '').localeCompare(String(a.issue_date || a.created_at || '')));
    },
    invClass(s) { return INV_CLASS[s] || ''; },
    async openInvoice(id) { if (await app().go('invoices')) instanceOf('invoices')?.openInvoice?.(id); },
    async newInvoice() { const cid = this.cid; if (await app().go('invoices')) instanceOf('invoices')?.openCreate?.({ client_id: cid }); },
    async goInvoices() { await app().go('invoices'); },
    async openKpis() { const cid = this.cid; if (await app().go('reports')) instanceOf('reports')?.openKpis?.({ client_id: cid }); },

    // ---- portal del cliente (link privado sin login: docs/DATA-MODEL.md → share_link)
    async loadPortal() {
      const cid = this.cid, gen = ++this.portalGen; this.portal = null; this.portalLoaded = false; this.portalError = '';
      if (!cid || !this.canPortal) return;
      try { const l = await api().portalLink(app().tenant.id, cid); if (gen === this.portalGen) { this.portal = l; this.portalLoaded = true; } }
      catch (e) { if (gen === this.portalGen) { this.portalError = this.missingFeature(e, 'de la Fase 2 (share_link)') || this.msg(e); this.portalLoaded = true; } }
    },
    get portalUrl() { return this.portal ? shareUrl(this.portal.token, { demo }) : ''; },
    get portalMessage() { return `Hola${this.primary ? ' ' + this.primary.name.split(/\s+/)[0] : ''}! Te comparto el portal de ${this.current?.name || 'tu empresa'} con ${app().tenant?.name || 'la agencia'}: ahí ves el trabajo del mes, los contenidos para aprobar, las facturas y los resultados. ${this.portalUrl}`; },
    get portalWa() { const base = this.primary?.whatsapp && waLink(this.primary.phone) || 'https://wa.me/'; return base + '?text=' + encodeURIComponent(this.portalMessage); },
    get portalMail() { return 'mailto:' + encodeURIComponent(this.primary?.email || '') + '?subject=' + encodeURIComponent('Tu portal con ' + (app().tenant?.name || 'la agencia')) + '&body=' + encodeURIComponent(this.portalMessage); },
    async portalRun(fn, ok, okDetail = '') {
      if (this.portalBusy) return; this.portalBusy = true; this.portalError = '';
      try { await fn(); app().toast('success', ok, okDetail); emitChange('share_link', 'clients'); await this.loadPortal(); }
      catch (e) { this.portalError = this.missingFeature(e, 'de la Fase 2 (share_link)') || this.msg(e); }
      this.portalBusy = false;
    },
    createPortal() { const c = this.current; if (!c || this.portal) return; return this.portalRun(() => api().createPortalLink(app().tenant.id, c.id, 'Portal de ' + c.name), 'Link del portal creado', 'Copialo y mandáselo al cliente.'); },
    revokePortal() {
      const l = this.portal; if (!l) return;
      this.ask({ title: '¿Desactivar el link del portal?', desc: 'El cliente ya no va a poder entrar con este link. Podés crear uno nuevo cuando quieras.', label: 'Desactivar',
        run: () => this.portalRun(() => api().revokeLink(app().tenant.id, l.id), 'Link desactivado') });
    },
    regeneratePortal() {
      const l = this.portal, c = this.current; if (!l || !c) return;
      this.ask({ title: '¿Generar un link nuevo?', desc: 'El link actual deja de funcionar. Vas a tener que mandarle el nuevo al cliente.', label: 'Generar link nuevo',
        run: () => this.portalRun(async () => { await api().createPortalLink(app().tenant.id, c.id, 'Portal de ' + c.name); await api().revokeLink(app().tenant.id, l.id); },
          'Link nuevo generado', 'El anterior ya no funciona.') });
    },
    async copyPortal() {
      try { await navigator.clipboard.writeText(this.portalUrl); app().toast('success', 'Link copiado', 'Pegalo en WhatsApp o en un mail.'); }
      catch { this.$refs.portalUrl?.select?.(); app().toast('info', 'Copialo a mano', 'Quedó seleccionado: usá Ctrl+C (o ⌘C).'); }
    },

    // ---- estrategia del cliente (resumen; se edita en Estrategia)
    async loadStrategy() {
      const cid = this.cid, gen = ++this.stratGen; this.strat = null; this.stratLoaded = false; this.stratError = '';
      if (!cid) return;
      try { const s = await api().strategy(app().tenant.id, cid); if (gen === this.stratGen) { this.strat = s; this.stratLoaded = true; } }
      catch (e) { if (gen === this.stratGen) { this.stratError = this.missingFeature(e, '20261106000100_strategy') || this.msg(e); this.stratLoaded = true; } }
    },
    get canStrategy() { return app().isEnabled('strategy') && app().hasAny('clientes:view', 'contenidos:view'); },
    /** Lo que usa el equipo al producir (tono, colores, tipografías, pilares, qué sí / qué no): el mismo resumen que la «Guía de marca» de Contenidos. */
    get stratGuide() { return brandGuide(this.strat); },
    get stratPct() { return this.strat ? strategyCompleteness(this.strat) : 0; },
    get stratMissing() { return missingSections(this.strat); },
    stratLabel(st) { return { draft: 'Borrador', in_review: 'Enviada al cliente', approved: 'Aprobada' }[st] || 'Sin estrategia'; },
    stratClass(st) { return { in_review: 'warn', approved: 'ok' }[st] || ''; },
    async openStrategy() { const cid = this.cid; if (await app().go('strategy')) setTimeout(() => instanceOf('strategy')?.openStrategy(cid, { from: 'clients' }), 50); },
    /** La lista de estrategias de todos los clientes (ya no está en el menú lateral). */
    async openStrategies() { if (await app().go('strategy')) setTimeout(() => instanceOf('strategy')?.closeEditor(true), 50); },

    // ---- confirmación
    ask(box) { this.confirmBox = { destructive: true, ...box }; this.$refs.confirm.showModal(); },
    async confirmRun() { const f = this.confirmBox.run; this.$refs.confirm.close(); if (f) await f(); },

    // ---- atajos y paleta
    onKey(e) {
      if (app().page !== 'clients') return;
      const drawer = this.$refs.drawer;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && drawer?.open && !this.$refs.confirm.open && !this.ct && !this.ac) { e.preventDefault(); if (this.dirty && !this.readOnly) this.save(); return; }
      if (shortcutBlocked(e)) return;
      if (e.key === '/') { e.preventDefault(); this.$refs.search?.focus(); }
      else if (e.key.toLowerCase() === 'c' && this.canManage) { e.preventDefault(); this.openCreate(); }
    },
    search(q) {
      if (!q || !this.clients.length) return [];
      return this.clients.filter(c => !c.archived_at && matchClient(c, q)).slice(0, 6).map(c => ({
        label: c.name, sub: [c.legal_name, c.cuit && A.fmtCuit(c.cuit)].filter(Boolean).join(' · ') || this.lbl('clientStatus', c.status), icon: 'building',
        run: () => this.openClient(c.id) }));
    },
    commands() { return this.canManage ? [{ label: 'Crear cliente', icon: 'plus', run: () => this.openCreate() }] : []; },
  };
}

register({
  id: 'clients', path: 'clientes', label: 'Clientes', icon: 'building', group: 'Clientes', order: 20,
  permission: ['clientes:view'], template: '/views/clients.html', component: clientsPage,
  badge: () => Alpine.store('counts').clients,
  search: q => instanceOf('clients')?.search(q) || [],
  commands: () => instanceOf('clients')?.commands() || [],
});
