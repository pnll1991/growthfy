// Datos de ejemplo en la cuenta (docs/DATA-MODEL.md → «Datos de ejemplo»): cargar, borrar y saber qué filas son de ejemplo.
// Lo usan Inicio (aviso y primeros pasos), Clientes (marca «Ejemplo») y Configuración. En producción, las RPC load_sample_data /
// remove_sample_data y la tabla sample_record; en la demo, lo mismo en memoria con las mismas reglas y mensajes (js/data/sample.js).
import { demo, db, check } from './core.js';
import { demoDb, table, requirePerm, delay, fail, demoMeId, demoToday, ONBOARDING_TEMPLATE, nowIso } from './demo/db.js';
import * as A from './data/agency.js';
import { planRemoval } from './data/sample.js';

const tid = () => window.Alpine?.store('app')?.tenant?.id;

// ---------------------------------------------------------------- demo
const records = () => (demoDb.sample_record ||= []);
const track = (t, rows) => { for (const r of rows) records().push({ table_name: t, row_id: r.id, position: records().length + 1 }); };
const isWorkday = d => { const w = new Date(A.dayNum(d) * 864e5).getUTCDay(); return w !== 0 && w !== 6; };
const MULT = { ARS: 1000, CLP: 900, COP: 4000, PYG: 7000, UYU: 40, MXN: 18, BRL: 5, PEN: 4, BOB: 7 };
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

function demoLoad() {
  requirePerm('agencia:manage', 'No tenés permiso para cargar datos de ejemplo.');
  if (records().length) fail('Los datos de ejemplo ya están cargados.', '23505');
  const me = demoMeId(), today = demoToday(), month = A.periodOf(today), cur = demoDb.settings.currency || 'ARS', m = MULT[cur] || 1;
  const note = 'Cliente de ejemplo: lo podés borrar desde Inicio.';
  const client = (name, tax_condition, status, health, industry, started_on) => table('client').insert({ name, legal_name: null, cuit: null, tax_condition, country: 'AR',
    currency: cur, status, health, owner_id: me, industry, website: null, notes: note, started_on, churned_on: null, archived_at: null, is_internal: false });
  const cs = [client('Panadería La Espiga', 'RI', 'active', 'good', 'Gastronomía', A.addMonths(month, -2)),
    client('Estudio Ríos & Asociados', 'RI', 'active', 'watch', 'Servicios profesionales', A.addMonths(month, -1)),
    client('Verde Market', 'MONO', 'onboarding', 'good', 'E-commerce', A.addDays(today, -20))];
  track('client', cs);
  const onb = cs.flatMap(c => ONBOARDING_TEMPLATE.map((title, position) => table('onboarding_item').insert({ client_id: c.id, title, position,
    done_at: c === cs[0] ? nowIso() : null, done_by: c === cs[0] ? me : null })));
  track('onboarding_item', onb);
  const P = { status: 'active', currency: cur, pricing: 'fixed', hourly_rate_cents: null, rollover_cap_minutes: null, adjust_index: 'none', adjust_every_months: null,
    adjust_pct: null, next_adjust_on: null, end_on: null, owner_id: me, archived_at: null };
  const ps = [table('project').insert({ ...P, client_id: cs[0].id, name: 'Redes y pauta mensual', kind: 'retainer', fee_cents: 900 * m * 100, hours_budget_minutes: 1800, rollover: 'next_month', start_on: A.addMonths(month, -2) }),
    table('project').insert({ ...P, client_id: cs[1].id, name: 'SEO y contenidos', kind: 'retainer', fee_cents: 600 * m * 100, hours_budget_minutes: 1200, rollover: 'none', start_on: A.addMonths(month, -1) }),
    table('project').insert({ ...P, client_id: cs[2].id, name: 'Rediseño de la tienda online', kind: 'one_off', fee_cents: 2400 * m * 100, hours_budget_minutes: 4800, rollover: 'none',
      start_on: A.addDays(today, -20), end_on: A.addDays(today, 40) })];
  track('project', ps);
  track('project_fee', ps.filter(p => p.kind === 'retainer').map(p => table('project_fee').insert({ project_id: p.id, effective_on: A.periodOf(p.start_on), fee_cents: p.fee_cents, reason: 'alta' })));
  const T = [[0, 'Calendario de publicaciones del mes', 'in_progress', 'high', -6, 2], [0, 'Reporte mensual de pauta', 'pending', 'normal', 1, 5], [0, 'Campaña de fin de mes', 'review', 'normal', -3, 1],
    [1, 'Auditoría SEO técnica', 'done', 'normal', -12, -5], [1, 'Artículo para el blog', 'in_progress', 'normal', -2, 3],
    [2, 'Wireframes de la home', 'done', 'high', -18, -9], [2, 'Diseño de la ficha de producto', 'in_progress', 'high', -8, 4], [2, 'Carga de productos', 'pending', 'low', 3, 12]];
  const ts = T.map(([pi, title, status, priority, d0, d1], i) => table('task').insert({ project_id: ps[pi].id, client_id: ps[pi].client_id, title, description: null, status, priority,
    assigned_to: me, start_date: A.addDays(today, d0), end_date: A.addDays(today, d1), estimate_minutes: null, position: i + 1, out_of_scope: false, created_by: me,
    done_at: status === 'done' ? nowIso() : null }));
  track('task', ts);
  const mem = demoDb.members.find(x => x.id === me) || {}, firstTask = [ts[0], ts[4], ts[6]];
  const days = []; for (let k = 13; k >= 1; k--) { const d = A.addDays(today, -k); if (isWorkday(d)) days.push(d); }
  const entry = (d, pi, task, minutes) => table('time_entry').insert({ member_id: me, project_id: ps[pi].id, task_id: task?.id ?? null, date: d, minutes, billable: true, note: 'Ejemplo',
    cost_rate_cents: mem.cost_rate_cents || 0, bill_rate_cents: mem.bill_rate_cents || 0, rate_currency: mem.rate_currency || 'ARS', invoice_id: null });
  const es = [];
  days.forEach((d, i) => { es.push(entry(d, i % 3, firstTask[i % 3], [150, 120, 180, 90, 135][i % 5])); if (i % 2 === 0) es.push(entry(d, (i + 1) % 3, null, 60)); });
  track('time_entry', es);
  const line = { quantity: 1, unit_cents: 900 * m * 100, kind: 'fee', project_id: ps[0].id, period: month, expense_id: null,
    description: `Redes y pauta mensual · ${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}` };
  line.amount_cents = A.lineAmount(1, line.unit_cents);
  const inv = table('invoice').insert({ client_id: cs[0].id, number: null, status: 'draft', issue_date: null, due_date: null, currency: cur, fx_rate: 1, tax_pct: 21,
    ...A.invoiceTotals([line], 21), fiscal_type: 'A', fiscal_number: null, cae: null, notes: 'Factura de ejemplo: queda en borrador.', paid_cents: 0, paid_at: null, billing_entity_id: null });
  track('invoice', [inv]);
  track('invoice_line', [table('invoice_line').insert({ ...line, invoice_id: inv.id })]);
  return { clients: 3, projects: 3, tasks: ts.length, time_entries: es.length, invoices: 1 };
}

function demoRemove(keepUsed) {
  requirePerm('agencia:manage', 'No tenés permiso para borrar los datos de ejemplo.');
  const recs = records();
  if (!recs.length) fail('No hay datos de ejemplo para borrar.', 'P0002');
  const rowsOf = t => { try { return table(t).rows() || []; } catch (_) { return []; } };
  const plan = planRemoval(recs, rowsOf);
  if (plan.blocked && !keepUsed) { const e = new Error(plan.message); e.code = '23514'; e.hint = 'keep_used'; throw e; }
  let removed = 0;
  for (const r of [...recs].sort((a, b) => b.position - a.position)) {
    if (plan.keep.has(r.table_name + ':' + r.row_id)) continue;
    const rows = rowsOf(r.table_name), i = rows.findIndex(x => x.id === r.row_id);
    if (i >= 0) { rows.splice(i, 1); removed++; }
  }
  recs.length = 0;
  return { removed, kept: plan.keep.size };
}

// ---------------------------------------------------------------- interfaz común
let cache = null;   // { tenant, promise }
/** Qué filas son de ejemplo: { count, has(table, id), ids(table) }. null si la base todavía no tiene la migración (no se muestra nada). */
export function sampleInfo({ fresh = false } = {}) {
  const t = demo ? 'demo' : tid();
  if (!fresh && cache && cache.tenant === t) return cache.promise;
  const promise = (async () => {
    let rows;
    if (demo) { await delay(40); rows = records().map(r => ({ table_name: r.table_name, row_id: r.row_id })); }
    else {
      try { rows = check(await db.from('sample_record').select('table_name, row_id').eq('tenant_id', t).limit(2000)) || []; }
      catch (_) { return null; }
    }
    const set = new Set(rows.map(r => r.table_name + ':' + r.row_id));
    return { count: rows.length, has: (table, id) => set.has(table + ':' + id), ids: table => rows.filter(r => r.table_name === table).map(r => r.row_id) };
  })();
  cache = { tenant: t, promise };
  return promise;
}
const changed = () => {
  cache = null;
  for (const table of ['sample_record', 'client', 'project', 'task', 'time_entry', 'invoice']) window.dispatchEvent(new CustomEvent('gf:data-changed', { detail: { table } }));
};
/** Carga el set de ejemplo (agencia:manage). Devuelve los conteos. */
export async function loadSampleData() {
  const out = demo ? (await delay(350), demoLoad()) : check(await db.rpc('load_sample_data'));
  changed(); return out;
}
/** Borra los datos de ejemplo. Si hay cosas reales colgando, falla con hint = 'keep_used' salvo que keepUsed sea true. */
export async function removeSampleData(keepUsed = false) {
  const out = demo ? (await delay(300), demoRemove(keepUsed)) : check(await db.rpc('remove_sample_data', { p_keep_used: keepUsed }));
  changed(); return out;
}
