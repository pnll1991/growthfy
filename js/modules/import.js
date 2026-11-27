// Módulo Importar datos: clientes, proyectos, horas y facturas históricas desde planillas (CSV o pegado desde Google Sheets / Excel),
// con presets para los exports de Harvest y ClickUp. Pasos: archivo → columnas → revisión → importar → resumen (con «Deshacer»).
// Parseo y validación: js/data/import.js (puro, tests/import.test.mjs). Base: import_begin / import_rows / undo_import (docs/DATA-MODEL.md → «Importación»).
//
// Las filas se mandan en tandas (CHUNK) para mostrar el progreso; cada tanda es atómica en la base. Si una falla, se deshace el lote entero
// (undo_import), así una importación entra completa o no entra.
// Otros módulos lo abren con `instanceOf('import')?.openImport('clients' | 'projects' | 'time' | 'invoices')`, o con el evento
// `gf:import` ({ detail: { kind } }) desde un botón de su vista.
import { app, emitChange, demo, db, check, helpers, register, instanceOf, tid, downloadFile } from '../core.js';
import { table, delay, fail, deny, demoHas, demoMeId, demoDb, demoSettings, uid, nowIso, ONBOARDING_TEMPLATE } from '../demo/db.js';
import * as A from '../data/agency.js';
import * as I from '../data/import.js';
import { toCsv } from '../data/text.js';

const KIND_NOUN = { clients: 'clientes', projects: 'proyectos', time: 'horas', invoices: 'facturas' };
const KIND_ICON = { clients: 'building', projects: 'briefcase', time: 'timer', invoices: 'receipt' };   // los mismos íconos que el menú lateral
const ENTITY_LABEL = { client: ['cliente', 'clientes'], contact: ['contacto', 'contactos'], project: ['proyecto', 'proyectos'], time_entry: ['hora cargada', 'horas cargadas'],
  invoice: ['factura', 'facturas'], payment: ['cobro', 'cobros'] };
const MAIN_ENTITY = { clients: 'client', projects: 'project', time: 'time_entry', invoices: 'invoice' };
const can = kind => I.KIND_PERMS[kind].some(p => app().has(p));
/** Cantidades → «3 clientes, 1 contacto». */
export const countsText = counts => Object.entries(counts || {}).filter(([, n]) => n > 0)
  .map(([k, n]) => `${n} ${ENTITY_LABEL[k]?.[n === 1 ? 0 : 1] || k}`).join(', ');

/** Fila de vista previa → objeto que va a import_rows (sin las referencias internas). */
export function payloadOf(kind, r, ids) {
  const d = r.data, line = r.line;
  if (kind === 'clients') { const { contact, ...rest } = d; return { _line: line, ...rest, ...(contact ? { contact } : {}) }; }
  if (kind === 'projects') { const { client_key, ...rest } = d; return { _line: line, ...rest, client_id: d.client_id || ids.clients[client_key] }; }
  if (kind === 'time') { const { project_key, ...rest } = d; return { _line: line, ...rest, project_id: d.project_id || ids.projects[project_key] }; }
  const { client_key, ...rest } = d; return { _line: line, ...rest, client_id: d.client_id || ids.clients[client_key] };
}

// ================================================================ API real (Supabase)
const parse = r => (typeof r === 'string' ? JSON.parse(r) : r);
/** PostgREST devuelve hasta 1000 filas por pedido: pide de a páginas. */
async function fetchAll(build) {
  const out = []; for (let i = 0; ; i += 1000) { const rows = check(await build().range(i, i + 999)); out.push(...rows); if (rows.length < 1000) return out; }
}
const realApi = {
  async context(kind) {
    const t = tid();
    const opt = (cond, build) => (cond ? fetchAll(build) : Promise.resolve([]));
    const [clients, projects, members, invoices, rates] = await Promise.all([
      fetchAll(() => db.from('client').select('id, name, legal_name, currency, archived_at, is_internal').eq('tenant_id', t).order('id')),
      opt(kind !== 'clients', () => db.from('project').select('id, name, client_id, currency, archived_at').eq('tenant_id', t).order('id')),
      db.from(app().memberTable).select('id, name, email, active').eq('tenant_id', t).eq('kind', 'human').then(check),   // sin los agentes de IA
      opt(kind === 'invoices', () => db.from('invoice').select('external_number').eq('tenant_id', t).not('external_number', 'is', null).order('id')),
      opt(kind === 'invoices', () => db.from('fx_rate').select('currency, on_date, rate').eq('tenant_id', t).order('on_date')),
    ]);
    return { clients, projects, members, invoices, rates };
  },
  async begin(kind, file) { return check(await db.rpc('import_begin', { p_kind: kind, p_file_name: file || null })); },
  async rows(batch, entity, rows) { return parse(check(await db.rpc('import_rows', { p_batch: batch, p_entity: entity, p_rows: rows }))).ids; },
  async undo(batch) { return parse(check(await db.rpc('undo_import', { p_batch: batch }))).deleted; },
  async batches() {
    return check(await db.from('import_batch').select('id, kind, file_name, created_by, counts, undone_at, created_at').eq('tenant_id', tid())
      .order('created_at', { ascending: false }).limit(20));
  },
};

// ================================================================ API de la demo (mismas reglas y mensajes que la base)
const demoBatches = [], demoRows = [];   // import_batch / import_row en memoria (hasta recargar)
const NO_PERM = { clients: 'clientes', projects: 'proyectos', time: 'horas', invoices: 'facturas' };
const kindOk = kind => I.KIND_PERMS[kind].some(p => demoHas(p));
const manageOk = kind => (kind === 'time' ? demoHas('horas:manage_all') : kindOk(kind));
const rowErr = (line, msg) => fail(`Fila ${line ?? '?'}: ${msg}`, '23514');
const ownBatch = id => {
  const b = demoBatches.find(x => x.id === id);
  if (!b || b.created_by !== demoMeId()) fail('La importación no existe o no es tuya.', 'P0002');
  if (b.undone_at) fail('Esta importación ya se deshizo.');
  return b;
};
const track = (b, entity, ids) => { for (const id of ids) demoRows.push({ batch_id: b.id, entity, entity_id: id }); if (ids.length) b.counts = { ...b.counts, [entity]: (b.counts[entity] || 0) + ids.length }; };
const idsOf = (b, entity) => demoRows.filter(r => r.batch_id === b.id && r.entity === entity).map(r => r.entity_id).filter(id => table(entity).get(id));
const range = (line, name) => rowErr(line, `hay un dato fuera de rango (${name}).`);

/** Valida una fila como la base y devuelve la función que la escribe (así una tanda entra completa o no entra). */
function demoPlan(entity, r, ctx) {
  const line = r._line, base = demoSettings().currency;
  if (entity === 'client') {
    if (!demoHas('clientes:manage')) rowErr(line, 'no tenés permiso para crear este registro.');
    const name = String(r.name || '').trim();
    if (name.length < 1 || name.length > 160) range(line, 'client_name_len');
    if (r.cuit && !A.validCuit(r.cuit)) rowErr(line, 'El CUIT no es válido: revisá los 11 dígitos.');
    if ((r.status || 'active') === 'churned' && !r.churned_on) rowErr(line, 'Para dar de baja un cliente indicá la fecha de baja.');
    if (!/^[A-Z]{3}$/.test(r.currency || base)) range(line, 'client_currency_check');
    return () => {
      const c = table('client').insert({ name, legal_name: r.legal_name || null, cuit: r.cuit || null, tax_condition: r.tax_condition || 'CF', country: 'AR',
        currency: r.currency || base, status: r.status || 'active', health: 'good', owner_id: r.owner_id || null, industry: r.industry || null, website: r.website || null,
        notes: r.notes || null, started_on: r.started_on || null, churned_on: r.churned_on || null, archived_at: null, is_internal: false });
      (demoSettings()?.onboarding_template || ONBOARDING_TEMPLATE).forEach((title, position) => table('onboarding_item').insert({ client_id: c.id, title, position, done_at: null, done_by: null }));
      let contact = null;
      if (r.contact) contact = table('contact').insert({ client_id: c.id, name: String(r.contact.name || name).trim(), role: null, email: r.contact.email || null, phone: r.contact.phone || null,
        whatsapp: false, is_primary: true, notes: null }).id;
      return { id: c.id, contact };
    };
  }
  if (entity === 'project') {
    if (!demoHas('proyectos:manage')) rowErr(line, 'no tenés permiso para crear este registro.');
    const c = table('client').get(r.client_id); if (!c) rowErr(line, 'una referencia no existe (cliente, proyecto o persona).');
    const name = String(r.name || '').trim(); if (name.length < 1 || name.length > 160) range(line, 'project_name_len');
    if (!['retainer', 'one_off'].includes(r.kind)) range(line, 'project_kind_check');
    if ((r.fee_cents ?? 0) < 0) range(line, 'project_fee_check');
    const pricing = r.kind === 'retainer' ? 'fixed' : r.pricing || 'fixed';
    if (['hourly', 'capped'].includes(pricing) && r.hourly_rate_cents == null) rowErr(line, 'Indicá la tarifa por hora del proyecto.');
    if (pricing === 'capped' && r.hours_budget_minutes == null) rowErr(line, 'Indicá el tope de horas del proyecto.');
    const start = r.start_on || app().today;
    if (r.end_on && r.end_on < start) rowErr(line, 'La fecha de fin no puede ser anterior a la de inicio.');
    return () => {
      const p = table('project').insert({ client_id: r.client_id, name, kind: r.kind, status: r.status || 'active', currency: r.currency || base, fee_cents: r.fee_cents ?? 0, pricing,
        hourly_rate_cents: r.hourly_rate_cents ?? null, hours_budget_minutes: r.hours_budget_minutes ?? null, rollover: 'none', rollover_cap_minutes: null, adjust_index: 'none',
        adjust_every_months: null, adjust_pct: null, next_adjust_on: null, start_on: start, end_on: r.end_on || null, ...A.normalizeOwners(r.owner_id || null, r.co_owner_id || null), archived_at: null });
      if (p.kind === 'retainer') table('project_fee').insert({ project_id: p.id, effective_on: A.periodOf(p.start_on), fee_cents: p.fee_cents, reason: 'alta' });
      return { id: p.id };
    };
  }
  if (entity === 'time_entry') {
    const me = demoMeId(), member_id = r.member_id || me;
    if (!(demoHas('horas:manage_all') || (member_id === me && demoHas('horas:own')))) rowErr(line, 'no tenés permiso para crear este registro.');
    const mem = demoDb.members.find(m => m.id === member_id); if (!mem) rowErr(line, 'una referencia no existe (cliente, proyecto o persona).');
    const p = table('project').get(r.project_id); if (!p) rowErr(line, 'una referencia no existe (cliente, proyecto o persona).');
    if (!(Number.isInteger(r.minutes) && r.minutes >= 1 && r.minutes <= 1440)) range(line, 'time_entry_minutes_check');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date || '')) rowErr(line, 'un dato no tiene el formato esperado.');
    if (r.note && r.note.length > 1000) range(line, 'time_entry_note_len');
    const internal = !!table('client').get(p.client_id)?.is_internal;
    return () => ({ id: table('time_entry').insert({ member_id, project_id: p.id, task_id: null, date: r.date, minutes: r.minutes, billable: internal ? false : r.billable !== false,
      note: r.note || null, cost_rate_cents: mem.cost_rate_cents, bill_rate_cents: mem.bill_rate_cents, rate_currency: mem.rate_currency, invoice_id: null }).id });
  }
  // invoice
  if (!demoHas('facturacion:manage')) rowErr(line, 'no tenés permiso para crear este registro.');
  const cl = table('client').get(r.client_id); if (!cl) rowErr(line, 'una referencia no existe (cliente, proyecto o persona).');
  if (!r.issue_date) rowErr(line, 'falta la fecha de emisión.');
  const ext = String(r.external_number || '').trim(); if (!ext) rowErr(line, 'falta el número de la factura.');
  if (table('invoice').rows().some(x => x.external_number && x.external_number.trim().toLowerCase() === ext.toLowerCase()) || ctx.ext.has(ext.toLowerCase())) rowErr(line, 'esa factura ya se importó antes.');
  ctx.ext.add(ext.toLowerCase());
  const lines = (r.lines || []).map(l => ({ description: String(l.description || '').trim() || 'Factura importada', quantity: l.quantity ?? 1, unit_cents: l.unit_cents, project_id: l.project_id || null }));
  if (!lines.length) rowErr(line, 'la factura no tiene importe.');
  const currency = r.currency || base, tax_pct = Number(r.tax_pct) || 0, tot = A.invoiceTotals(lines.map(l => ({ ...l, amount_cents: A.lineAmount(l.quantity, l.unit_cents) })), tax_pct);
  if (tot.total_cents <= 0) rowErr(line, 'el total tiene que ser mayor a cero.');
  if (r.total_cents != null && Math.abs(tot.total_cents - r.total_cents) > 1) rowErr(line, `el total no cierra: con las líneas y el IVA da ${tot.total_cents / 100} y la planilla dice ${r.total_cents / 100}.`);
  const fx = currency === base ? 1 : r.fx_rate || A.rateOn(table('fx_rate').rows(), currency, r.issue_date, base);
  if (!(fx > 0)) rowErr(line, `falta el tipo de cambio de ${currency} al ${r.issue_date.split('-').reverse().join('/')}: agregá la columna «Tipo de cambio» o cargalo en Configuración.`);
  const paid = Math.min(Number(r.paid_cents) || 0, tot.total_cents);
  return () => {
    const inv = table('invoice').insert({ client_id: cl.id, number: null, external_number: ext, status: paid >= tot.total_cents ? 'paid' : 'issued', issue_date: r.issue_date,
      due_date: r.due_date || A.addDays(r.issue_date, 15), currency, fx_rate: fx, tax_pct, ...tot, fiscal_type: r.fiscal_type || 'none', fiscal_number: r.fiscal_number || null,
      cae: r.cae || null, notes: r.notes || null, paid_cents: paid, paid_at: paid >= tot.total_cents ? nowIso() : null, billing_entity_id: null });
    for (const l of lines) table('invoice_line').insert({ invoice_id: inv.id, ...l, amount_cents: A.lineAmount(l.quantity, l.unit_cents), period: null, expense_id: null, kind: 'other' });
    let pay = null;
    if (paid > 0) pay = table('payment').insert({ invoice_id: inv.id, date: r.paid_on || r.issue_date, amount_cents: paid, currency, fx_rate: fx, method: r.method || 'other',
      reference: null, note: 'Cobro importado', idempotency_key: uid('imp') }).id;
    return { id: inv.id, payment: pay };
  };
}

/** ¿Algo de lo importado ya se usó? (los mismos motivos y textos que private.import_blocker) */
function demoBlocker(b) {
  const te = new Set(demoRows.filter(r => r.batch_id === b.id && r.entity === 'time_entry').map(r => r.entity_id));
  const inv = new Set(demoRows.filter(r => r.batch_id === b.id && r.entity === 'invoice').map(r => r.entity_id));
  const pay = new Set(demoRows.filter(r => r.batch_id === b.id && r.entity === 'payment').map(r => r.entity_id));
  const proj = new Set(demoRows.filter(r => r.batch_id === b.id && r.entity === 'project').map(r => r.entity_id));
  const cli = new Set(demoRows.filter(r => r.batch_id === b.id && r.entity === 'client').map(r => r.entity_id));
  const con = new Set(demoRows.filter(r => r.batch_id === b.id && r.entity === 'contact').map(r => r.entity_id));
  const invs = table('invoice').rows(), dmy = d => d.split('-').reverse().join('/');
  for (const e of table('time_entry').rows()) if (te.has(e.id) && e.invoice_id) {
    const i = invs.find(x => x.id === e.invoice_id);
    if (i && i.status !== 'void') return `las horas del ${dmy(e.date)} ya están facturadas (factura ${i.number != null ? 'N° ' + i.number : i.external_number || 'en borrador'}). Sacalas primero de esa factura.`;
  }
  for (const i of invs) if (inv.has(i.id)) {
    if (i.status === 'void') return `la factura ${i.external_number} ya se anuló.`;
    if (table('payment').rows().some(p => p.invoice_id === i.id && !pay.has(p.id))) return `la factura ${i.external_number} tiene cobros cargados después de importarla. Borralos primero.`;
    if (table('time_entry').rows().some(e => e.invoice_id === i.id)) return `la factura ${i.external_number} ya tiene horas marcadas como facturadas.`;
  }
  for (const p of table('project').rows()) if (proj.has(p.id)) {
    const used = table('time_entry').rows().some(e => e.project_id === p.id && !te.has(e.id)) || table('task').rows().some(t => t.project_id === p.id)
      || table('invoice_line').rows().some(l => l.project_id === p.id && !inv.has(l.invoice_id)) || table('expense').rows().some(x => x.project_id === p.id)
      || table('allocation').rows().some(x => x.project_id === p.id) || table('content_item').rows().some(x => x.project_id === p.id)
      || table('project_fee').rows().filter(f => f.project_id === p.id).length > 1;
    if (used) return `el proyecto «${p.name}» ya tiene datos nuevos (horas, tareas, facturas, gastos o ajustes). Borralos primero o dejá la importación como está.`;
  }
  for (const c of table('client').rows()) if (cli.has(c.id)) {
    const by = (t, extra = () => true) => table(t).rows().some(x => x.client_id === c.id && extra(x));
    const used = by('project', x => !proj.has(x.id)) || by('invoice', x => !inv.has(x.id)) || by('contact', x => !con.has(x.id)) || by('expense') || by('activity')
      || by('client_access') || by('onboarding_item', x => !!x.done_at) || by('task') || by('deal') || by('proposal') || by('content_item') || by('kpi_snapshot')
      || by('share_link') || by('client_strategy');
    if (used) return `el cliente «${c.name}» ya tiene datos nuevos (proyectos, facturas, contactos, notas…). Borralos primero o dejá la importación como está.`;
  }
  return null;
}

const demoApi = {
  async context() {
    await delay(160);
    return {
      clients: table('client').list().map(c => ({ id: c.id, name: c.name, legal_name: c.legal_name, currency: c.currency, archived_at: c.archived_at, is_internal: c.is_internal })),
      projects: table('project').list().map(p => ({ id: p.id, name: p.name, client_id: p.client_id, currency: p.currency, archived_at: p.archived_at })),
      members: table('member').list(m => m.kind !== 'ai').map(m => ({ id: m.id, name: m.name, email: m.email, active: m.active })),
      invoices: table('invoice').list(i => i.external_number).map(i => ({ external_number: i.external_number })),
      rates: table('fx_rate').list(),
    };
  },
  async begin(kind, file) {
    await delay(120);
    if (!I.KINDS.includes(kind)) fail('Tipo de importación desconocido.', '22023');
    if (!kindOk(kind)) deny(`No tenés permiso para importar ${NO_PERM[kind]}.`);
    const b = { id: uid('imp'), kind, file_name: file ? String(file).slice(0, 200) : null, created_by: demoMeId(), counts: {}, undone_at: null, created_at: nowIso() };
    demoBatches.unshift(b); return b.id;
  },
  async rows(batchId, entity, rows) {
    await delay(180);
    const b = ownBatch(batchId);
    if (!kindOk(b.kind)) deny('No tenés permiso para importar esto.');
    const allowed = entity === 'client' || (entity === 'project' && ['projects', 'time'].includes(b.kind)) || (entity === 'time_entry' && b.kind === 'time') || (entity === 'invoice' && b.kind === 'invoices');
    if (!allowed) fail('Este lote no importa ese tipo de filas.', '22023');
    if (rows.length > 500) fail('Mandá las filas de a 500 como máximo.', '22023');
    const ctx = { ext: new Set() };
    const plans = rows.map(r => demoPlan(entity, r, ctx));          // primero se valida todo…
    const done = plans.map(run => run());                             // …y después se escribe
    track(b, entity, done.map(x => x.id));
    track(b, 'contact', done.map(x => x.contact).filter(Boolean));
    track(b, 'payment', done.map(x => x.payment).filter(Boolean));
    return done.map(x => x.id);
  },
  async undo(batchId) {
    await delay(200);
    const b = demoBatches.find(x => x.id === batchId);
    if (!b || !(b.created_by === demoMeId() || manageOk(b.kind))) fail('La importación no existe o no tenés acceso.', 'P0002');
    if (b.undone_at) fail('Esta importación ya se deshizo.');
    const why = demoBlocker(b); if (why) fail('No se puede deshacer: ' + why);
    const need = { payment: 'facturacion:manage', invoice: 'facturacion:manage', project: 'proyectos:manage', contact: 'clientes:manage', client: 'clientes:manage' };
    const me = demoMeId(), ids = Object.fromEntries(['payment', 'invoice', 'time_entry', 'project', 'contact', 'client'].map(e => [e, idsOf(b, e)]));
    for (const [e, list] of Object.entries(ids)) {
      if (!list.length) continue;
      const ok = e === 'time_entry' ? list.every(id => demoHas('horas:manage_all') || (demoHas('horas:own') && table('time_entry').get(id).member_id === me)) : demoHas(need[e]);
      if (!ok) deny(`No tenés permiso para deshacer toda esta importación (${{ payment: 'cobros', invoice: 'facturas', time_entry: 'horas', project: 'proyectos', contact: 'contactos', client: 'clientes' }[e]}).`);
    }
    // todo o nada: ya se validó todo; ahora se borra en orden
    for (const id of ids.payment) table('payment').remove(id);
    const drop = (t, pred) => { const a = table(t).rows(); for (let i = a.length - 1; i >= 0; i--) if (pred(a[i])) a.splice(i, 1); };
    const invSet = new Set(ids.invoice), projSet = new Set(ids.project), cliSet = new Set(ids.client);
    drop('invoice_line', l => invSet.has(l.invoice_id)); drop('invoice', i => invSet.has(i.id));
    for (const id of ids.time_entry) table('time_entry').remove(id);
    drop('project_fee', f => projSet.has(f.project_id)); drop('project', p => projSet.has(p.id));
    for (const id of ids.contact) table('contact').remove(id);
    drop('onboarding_item', o => cliSet.has(o.client_id)); drop('client', c => cliSet.has(c.id));
    b.undone_at = nowIso();
    return Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, v.length]).filter(([, n]) => n > 0));
  },
  async batches() {
    await delay(80);
    return demoBatches.filter(b => b.created_by === demoMeId() || manageOk(b.kind)).slice(0, 20).map(b => ({ ...b, counts: { ...b.counts } }));
  },
};
const api = () => (demo ? demoApi : realApi);

// ================================================================ componente
const STEPS = [['file', 'Archivo'], ['map', 'Columnas'], ['review', 'Revisión'], ['run', 'Importar']];
const EMPTY = () => ({ fileName: '', text: '', encoding: '', headers: [], rows: [], delimiter: ',', map: {}, preset: null, dateOrder: 'dmy', dateInfo: null,
  numberStyle: '', createClients: true, createProjects: false });

/** Tipos de importación que se ofrecen: sin el módulo Horas (`hours: false`) no se importan horas. */
export const importKinds = (hours = true) => (hours ? [...I.KINDS] : I.KINDS.filter(k => k !== 'time'));
/** «clientes, proyectos, horas y facturas» según los tipos que se ofrecen. */
export function kindsText(kinds, last = 'y') { const n = kinds.map(k => KIND_NOUN[k]); return n.length > 1 ? n.slice(0, -1).join(', ') + ' ' + last + ' ' + n[n.length - 1] : n[0] || ''; }

function importPage() {
  return {
    ...helpers, I, STEPS,
    step: 'file', kind: '', paste: '', dragging: false, error: '', ...EMPTY(),
    ctx: null, ctxLoading: false, result: null, filter: 'all', busy: false,
    progress: { done: 0, total: 0, label: '' }, summary: null, batchId: null,
    history: [], historyLoading: false, members: [], undoTarget: null, undoBusy: false, undoError: '',

    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'import') this.loadHistory(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => { this.reset(); this.history = []; maybeLoad(); });
      window.addEventListener('gf:import', async e => { const kind = e.detail?.kind; if (await app().go('import')) this.openImport(kind); });
      maybeLoad();
    },
    /** ¿La agencia carga horas? Con el módulo Horas apagado no se ofrece importar horas. */
    get hoursOn() { void app().settings; return app().hoursOn !== false; },   // `settings` es reactivo: al guardar los módulos la vista se entera
    get offered() { return importKinds(this.hoursOn); },
    get headText() { return 'Traé tus datos desde planillas' + (this.hoursOn ? ', Harvest o ClickUp' : '') + '. Revisás todo antes de importar.'; },   // qué se puede traer lo dicen las tarjetas de abajo
    get deniedHint() { return 'Hace falta poder editar ' + kindsText(this.offered, 'o') + '. Pedíselo a quien administra tu agencia.'; },
    get kinds() { return this.offered.map(k => ({ id: k, label: I.KIND_LABELS[k], icon: KIND_ICON[k], ok: can(k), hint: this.kindHint(k), denied: this.deniedText(k) })); },
    kindHint(k) {
      return { clients: 'Nombre, CUIT, condición fiscal, moneda y un contacto.', projects: this.hoursOn ? 'Mensuales y puntuales, con fee o precio y horas.' : 'Mensuales y puntuales, con fee o precio.',
        time: 'Planillas propias o los exports de Harvest y ClickUp.', invoices: 'Facturas ya emitidas o cobradas, con su número original.' }[k];
    },
    deniedText(k) { return { clients: 'Necesitás poder editar clientes.', projects: 'Necesitás poder editar proyectos.', time: 'Necesitás poder cargar horas.', invoices: 'Necesitás poder emitir facturas.' }[k]; },
    get anyKind() { return this.offered.some(can); },
    get stepIndex() { return STEPS.findIndex(s => s[0] === this.step); },

    /** Público: abre el importador en el paso 1 con el tipo elegido. */
    openImport(kind) {
      this.reset();
      if (this.offered.includes(kind) && can(kind)) this.kind = kind;
      this.$nextTick(() => document.getElementById('imp-file-zone')?.focus());
    },
    reset() { Object.assign(this, { step: 'file', paste: '', error: '', ...EMPTY(), ctx: null, result: null, filter: 'all', busy: false, summary: null, batchId: null,
      progress: { done: 0, total: 0, label: '' } }); },
    commands() {
      return this.offered.filter(can).map(k => ({ label: 'Importar ' + KIND_NOUN[k] + ' desde una planilla', icon: 'import', run: async () => { if (await app().go('import')) this.openImport(k); } }));
    },

    // ---- paso 1: archivo
    pickKind(k) { if (this.offered.includes(k) && can(k)) { this.kind = k; this.error = ''; } },
    downloadTemplate(k = this.kind) {
      downloadFile(`plantilla-${KIND_NOUN[k]}.csv`, I.templateCsv(k));
    },
    async onFile(file) {
      if (!file) return;
      this.error = '';
      if (file.size > 5 * 1024 * 1024) { this.error = 'El archivo pasa de 5 MB. Partilo en dos o exportá menos columnas.'; return; }
      if (/\.(xlsx?|ods|numbers)$/i.test(file.name)) { this.error = 'Ese es un archivo de Excel. Guardalo como CSV («Archivo → Guardar como → CSV») o copiá las celdas y pegalas abajo.'; return; }
      const { text, encoding } = I.decodeBytes(new Uint8Array(await file.arrayBuffer()));
      this.load(text, file.name, encoding);
    },
    onDrop(e) { this.dragging = false; this.onFile(e.dataTransfer?.files?.[0]); },
    usePaste() { if (!this.paste.trim()) { this.error = 'Pegá las celdas copiadas (con la fila de encabezados).'; return; } this.load(this.paste, 'Pegado', 'texto'); },
    async load(text, name, encoding) {
      if (!this.kind) { this.error = 'Elegí qué vas a importar.'; return; }
      const t = I.readTable(text);
      if (!t.headers.length || !t.rows.length) { this.error = 'No encontramos filas: la primera fila tienen que ser los encabezados y abajo los datos.'; return; }
      if (t.rows.length > I.MAX_ROWS) { this.error = `Tiene ${this.num(t.rows.length, 0)} filas: el máximo es ${this.num(I.MAX_ROWS, 0)} por archivo. Partilo en partes.`; return; }
      const preset = I.detectPreset(t.headers, this.kind);
      Object.assign(this, { fileName: name, text, encoding, headers: t.headers, rows: t.rows, delimiter: t.delimiter, preset, map: I.autoMap(t.headers, this.kind, preset) });
      const info = I.dateOrderFor(this.kind, t.rows, this.map, preset);
      this.dateInfo = info; this.dateOrder = info.order;
      this.step = 'map';
      this.loadCtx();
    },
    get delimiterText() { return { ',': 'coma', ';': 'punto y coma', '\t': 'tabulación' }[this.delimiter] || this.delimiter; },
    async loadCtx() {
      this.ctxLoading = true;
      try { this.ctx = await api().context(this.kind); }
      catch (e) { this.error = this.msg(e); app().toast('error', 'No se pudieron leer los datos actuales', this.msg(e)); }
      this.ctxLoading = false;
    },

    // ---- paso 2: columnas
    get fields() { return I.FIELDS[this.kind] || []; },
    sample(key) { const i = this.map[key]; if (i == null || i === '') return ''; return this.rows.slice(0, 3).map(r => r[i]).filter(Boolean).join(' · ').slice(0, 80); },
    setMap(key, v) {
      const m = { ...this.map };
      if (v === '' || v == null) delete m[key];
      else { const i = Number(v); for (const k of Object.keys(m)) if (m[k] === i) delete m[k]; m[key] = i; }
      this.map = m;
      const info = I.dateOrderFor(this.kind, this.rows, this.map, this.preset); this.dateInfo = info; if (!info.ambiguous) this.dateOrder = info.order;
    },
    get missing() { return I.missingRequired(this.kind, this.map); },
    /** Horas sin columna Persona: son todas de quien importa. */
    get timeAreMine() { return this.kind === 'time' && this.map.person == null && this.map.first_name == null && this.map.last_name == null; },
    get unmapped() { const used = new Set(Object.values(this.map)); return this.headers.filter((_, i) => !used.has(i)); },
    get canCreateClients() { return app().has('clientes:manage'); },
    get canCreateProjects() { return app().has('proyectos:manage'); },
    toReview() {
      if (this.missing.length) { this.error = 'Falta elegir la columna de: ' + this.missing.join(', ') + '.'; return; }
      if (!this.ctx) { this.error = 'Todavía estamos leyendo tus datos actuales. Probá de nuevo en un segundo.'; return; }
      this.error = ''; this.build(); this.step = 'review'; this.filter = this.result.counts.error ? 'error' : 'all';
    },
    build() {
      const c = this.ctx, me = app().me?.id;
      this.result = I.buildRows(this.kind, this.headers, this.rows, this.map, {
        clients: c.clients.filter(x => !x.is_internal || this.kind !== 'clients'), projects: c.projects, members: c.members, invoices: c.invoices, rates: c.rates,
        meId: me, canAllTime: app().has('horas:manage_all'), base: app().settings?.currency || 'ARS', today: app().today,
        canCreateClients: this.canCreateClients, canCreateProjects: this.canCreateProjects,
      }, { dateOrder: this.dateOrder, numberStyle: this.numberStyle || undefined, createClients: this.createClients, createProjects: this.createProjects, preset: this.preset });
    },
    rebuild() { if (this.step === 'review') this.build(); },

    // ---- paso 3: revisión
    get shownRows() {
      const r = this.result?.rows || [];
      const list = this.filter === 'all' ? r : this.filter === 'creates' ? r.filter(x => x.status === 'ok' && x.creates.length) : r.filter(x => x.status === this.filter);
      return list.slice(0, 300);
    },
    get filteredCount() {
      const r = this.result?.rows || [];
      return this.filter === 'all' ? r.length : this.filter === 'creates' ? r.filter(x => x.status === 'ok' && x.creates.length).length : r.filter(x => x.status === this.filter).length;
    },
    get okCount() { return this.result?.counts.ok || 0; },
    get createsText() {
      const r = this.result; if (!r) return '';
      const parts = [];
      if (r.newClients.length) parts.push(this.plural(r.newClients.length, 'cliente nuevo', 'clientes nuevos'));
      if (r.newProjects.length) parts.push(this.plural(r.newProjects.length, 'proyecto nuevo', 'proyectos nuevos') + ' (puntuales, sin precio: completalos después)');
      return parts.join(' y ');
    },
    get dateHelp() {
      if (!this.dateInfo) return '';
      if (this.dateInfo.mixed) return 'Hay fechas en los dos formatos (dd/mm y mm/dd): revisá las filas con error.';
      if (this.dateInfo.ambiguous) return 'Ninguna fecha deja claro si es día/mes o mes/día (todas tienen el día ≤ 12). Confirmá el formato.';
      return '';
    },
    downloadErrors() {
      const rows = (this.result?.rows || []).filter(r => r.status === 'error');
      const csv = toCsv(['Fila', 'Errores', ...this.headers], rows.map(r => [r.line, r.errors.join(' · '), ...this.rows[r.line - 2]]));
      downloadFile('filas-con-error.csv', csv);
    },

    // ---- paso 4: importar
    async run() {
      if (this.busy || !this.okCount) return;
      this.busy = true; this.step = 'run'; this.error = '';
      const r = this.result, rows = r.rows.filter(x => x.status === 'ok');
      const total = r.newClients.length + r.newProjects.length + rows.length;
      this.progress = { done: 0, total, label: 'Preparando…' };
      const ids = { clients: {}, projects: {} }, entity = MAIN_ENTITY[this.kind];
      let batch = null;
      try {
        batch = await api().begin(this.kind, this.fileName);
        this.batchId = batch;
        for (const part of I.chunks(r.newClients)) {
          this.progress.label = 'Creando clientes nuevos…';
          const got = await api().rows(batch, 'client', part.map(c => ({ _line: null, name: c.name, currency: c.currency, status: 'active', tax_condition: 'CF' })));
          part.forEach((c, i) => { ids.clients[c.key] = got[i]; });
          this.progress.done += part.length;
        }
        for (const part of I.chunks(r.newProjects)) {
          this.progress.label = 'Creando proyectos nuevos…';
          const firstDate = key => rows.filter(x => x.data.project_key === key).map(x => x.data.date).sort()[0] || app().today;
          const got = await api().rows(batch, 'project', part.map(p => ({ _line: null, client_id: p.client_id || ids.clients[p.client_key], name: p.name, kind: 'one_off',
            pricing: 'fixed', fee_cents: 0, currency: p.currency, start_on: firstDate(p.key) })));
          part.forEach((p, i) => { ids.projects[p.key] = got[i]; });
          this.progress.done += part.length;
        }
        for (const part of I.chunks(rows)) {
          this.progress.label = `Importando ${KIND_NOUN[this.kind]}… (${this.num(this.progress.done, 0)} de ${this.num(total, 0)})`;
          await api().rows(batch, entity, part.map(x => payloadOf(this.kind, x, ids)));
          this.progress.done += part.length;
        }
        this.progress.label = 'Listo';
        this.summary = { ok: true, batch, kind: this.kind, imported: rows.length, skipped: r.counts.skip, errors: r.counts.error,
          newClients: r.newClients.length, newProjects: r.newProjects.length, file: this.fileName };
        app().toast('success', 'Importación terminada', this.plural(rows.length, 'fila importada', 'filas importadas'));
        for (const t of ['client', 'project', 'time_entry', 'invoice']) emitChange(t, 'import');
      } catch (e) {
        let rolled = !batch;
        if (batch) { try { await api().undo(batch); rolled = true; } catch (_) { rolled = false; } }
        this.summary = { ok: false, error: this.msg(e), rolled, batch };
        app().toast('error', rolled ? 'No se importó nada' : 'La importación quedó a medias', this.msg(e));
        if (rolled && batch) for (const t of ['client', 'project', 'time_entry', 'invoice']) emitChange(t, 'import');
      }
      this.busy = false;
      this.loadHistory();
    },
    get progressPct() { return this.progress.total ? Math.round((this.progress.done / this.progress.total) * 100) : 0; },
    goTo() { app().go(this.summary?.kind); },
    get goLabel() { return { clients: 'Ver clientes', projects: 'Ver proyectos', time: 'Ver horas', invoices: 'Ver facturación' }[this.summary?.kind] || 'Ver'; },

    // ---- historial y deshacer
    async loadHistory() {
      if (!this.anyKind) return;
      this.historyLoading = true;
      try {
        const [list, ctx] = await Promise.all([api().batches(), this.members.length ? null : api().context('clients').catch(() => null)]);
        this.history = list; if (ctx) this.members = ctx.members;
      } catch (e) { if (!this.missingFeature(e, '20261118000100_import.sql')) console.warn(e); this.history = []; }
      this.historyLoading = false;
    },
    who(id) { return this.members.find(m => m.id === id)?.name || ''; },
    countsText,
    askUndo(b) { this.undoTarget = b; this.undoError = ''; this.$refs.undoDialog.showModal(); },
    async confirmUndo() {
      const b = this.undoTarget; if (!b || this.undoBusy) return;
      this.undoBusy = true; this.undoError = '';
      try {
        const del = await api().undo(b.id);
        this.$refs.undoDialog.close();
        app().toast('success', 'Importación deshecha', countsText(del) ? 'Se borró: ' + countsText(del) + '.' : 'No quedaba nada para borrar.');
        if (this.summary?.batch === b.id) this.summary = { ...this.summary, undone: true };
        for (const t of ['client', 'project', 'time_entry', 'invoice']) emitChange(t, 'import');
        this.loadHistory();
      } catch (e) {
        this.undoError = this.missingFeature(e, '20261118000100_import.sql') || this.msg(e);
        app().toast('error', 'No se pudo deshacer', this.undoError);
      }
      this.undoBusy = false;
    },
    undoCurrent() { const b = this.history.find(x => x.id === this.summary?.batch) || { id: this.summary?.batch, kind: this.summary?.kind, counts: {} }; this.askUndo(b); },
  };
}

register({
  id: 'import', dataName: 'importPage', path: 'importar', label: 'Importar datos', icon: 'import', group: 'Agencia', order: 92,
  permission: ['clientes:manage', 'proyectos:manage', 'horas:own', 'horas:manage_all', 'facturacion:manage'],
  template: '/views/import.html', component: importPage,
  commands: () => instanceOf('import')?.commands() || [],
});
