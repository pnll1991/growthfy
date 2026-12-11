// node --test tests/  — funciones puras del módulo Clientes (js/modules/clients.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';

// core.js lee window/location al importarse: con ?demo no crea el cliente de Supabase.
globalThis.window ??= {};
globalThis.location ??= { search: '?demo', hash: '' };
const C = await import('../js/modules/clients.js');
const X = await import('../js/data/text.js');

const base = { name: 'Panadería López', tax_condition: 'RI', cuit: '30712345671', country: 'AR', currency: 'ARS', status: 'active', health: 'good' };
const norm = d => C.normalizeClient(d, '2026-11-03');

test('normalizeClient: CUIT sin guiones, fecha de inicio al activar y baja solo si está perdido', () => {
  const r = norm({ ...base, cuit: '30-71234567-1', name: '  Panadería López ', churned_on: '2026-10-01' });
  assert.equal(r.cuit, '30712345671');
  assert.equal(r.name, 'Panadería López');
  assert.equal(r.started_on, '2026-11-03');
  assert.equal(r.churned_on, null);
  assert.equal(norm({ ...base, status: 'onboarding' }).started_on, null);
  assert.equal(norm({ ...base, started_on: '2026-01-05' }).started_on, '2026-01-05');
  assert.equal(norm({ ...base, status: 'churned', churned_on: '2026-10-01' }).churned_on, '2026-10-01');
  assert.equal(norm({ ...base, legal_name: '   ' }).legal_name, null);
});

test('validateClient: nombre, CUIT opcional pero válido si se carga, web https, baja con fecha', () => {
  assert.equal(C.validateClient(norm(base)), null);
  assert.equal(C.validateClient(norm({ ...base, name: 'A' })).field, 'name');
  assert.equal(C.validateClient(norm({ ...base, cuit: '' })), null);
  for (const tax of ['RI', 'MONO', 'EXENTO', 'CF', 'EXTERIOR']) assert.equal(C.validateClient(norm({ ...base, cuit: '', tax_condition: tax, country: tax === 'EXTERIOR' ? 'UY' : 'AR' })), null, tax);
  assert.equal(norm({ ...base, cuit: '' }).cuit, null);
  assert.equal(C.validateClient(norm({ ...base, cuit: '30712345675' })).field, 'cuit');
  assert.equal(C.validateClient(norm({ ...base, cuit: '', tax_condition: 'EXTERIOR', country: 'UY' })), null);
  assert.equal(C.validateClient(norm({ ...base, cuit: '', tax_condition: 'CF' })), null);
  assert.equal(C.validateClient(norm({ ...base, website: 'http://x.com' })).field, 'website');
  assert.equal(C.validateClient(norm({ ...base, website: 'https://panaderialopez.com.ar' })), null);
  assert.equal(C.validateClient(norm({ ...base, status: 'churned' })).field, 'churned_on');
  assert.equal(C.validateClient(norm({ ...base, status: 'churned', started_on: '2026-05-01', churned_on: '2026-04-01' })).field, 'churned_on');
  assert.equal(C.validateClient(norm({ ...base, tax_condition: 'XX' })).field, 'tax_condition');
});

test('domicilio e identificación tributaria en su país (Factura E)', () => {
  // el domicilio es de cualquier cliente; la identificación tributaria, solo de los del exterior
  const ar = norm({ ...base, address: '  Av. Siempre Viva 742, CABA ', foreign_tax_id: 'X-1' });
  assert.equal(ar.address, 'Av. Siempre Viva 742, CABA'); assert.equal(ar.foreign_tax_id, null);
  assert.equal(norm(base).address, null);
  const uy = norm({ ...base, cuit: '', tax_condition: 'EXTERIOR', country: 'UY', address: 'Rambla 123, Montevideo', foreign_tax_id: ' 217654320018 ' });
  assert.equal(uy.foreign_tax_id, '217654320018'); assert.equal(C.validateClient(uy), null);
  assert.equal(norm({ ...base, country: 'cl', foreign_tax_id: '76.123.456-7' }).foreign_tax_id, '76.123.456-7', 'país distinto de AR también es del exterior');
  assert.equal(C.isForeign({ tax_condition: 'EXTERIOR', country: 'AR' }), true);
  assert.equal(C.isForeign({ tax_condition: 'RI', country: 'US' }), true);
  assert.equal(C.isForeign({ tax_condition: 'RI', country: 'AR' }), false);
  assert.equal(C.isForeign(null), false);
  // límites: los de la base (300 y 20) y el de ARCA para la identificación
  assert.equal(C.validateClient(norm({ ...base, address: 'x'.repeat(300) })), null);
  const long = C.clientErrors(norm({ ...base, cuit: '', tax_condition: 'EXTERIOR', country: 'UY', address: 'x'.repeat(301), foreign_tax_id: '1'.repeat(21) }));
  assert.deepEqual(long.map(e => e.field), ['address', 'foreign_tax_id']);
  assert.match(long[0].message, /hasta 300/); assert.match(long[1].message, /hasta 20/);
  assert.equal(C.validateClient(norm({ ...base, cuit: '', tax_condition: 'EXTERIOR', country: 'UY', foreign_tax_id: '1'.repeat(20) })), null);
});

test('aviso del país para la Factura E: sin código de ARCA no se emite desde Growthfy', () => {
  assert.equal(C.exportCountryHint({ tax_condition: 'RI', country: 'AR' }), '');
  assert.equal(C.exportCountryHint({ tax_condition: 'EXTERIOR', country: 'UY' }), '');
  assert.match(C.exportCountryHint({ tax_condition: 'EXTERIOR', country: 'ZW' }), /todavía no tiene el código de ARCA de ese país/);
  assert.match(C.exportCountryHint({ tax_condition: 'EXTERIOR', country: 'AR' }), /Elegí el país/);
  // todos los países que ofrece la ficha (salvo Argentina) tienen código de ARCA
  for (const iso of Object.keys(C.COUNTRIES)) if (iso !== 'AR') assert.equal(C.exportCountryHint({ tax_condition: 'EXTERIOR', country: iso }), '', iso);
});

test('clientPatch: las columnas de la Factura E solo viajan si cambiaron (la app anda sin la migración)', () => {
  const row = norm(base);
  assert.equal('address' in C.clientPatch(row), false); assert.equal('foreign_tax_id' in C.clientPatch(row), false);
  assert.equal(C.clientPatch(row).name, row.name);
  assert.equal(C.clientPatch({ ...row, address: 'Calle 1' }).address, 'Calle 1');
  assert.equal('address' in C.clientPatch({ ...row, address: 'Calle 1' }, { address: 'Calle 1' }), false);
  assert.equal(C.clientPatch({ ...row, address: null }, { address: 'Calle 1' }).address, null, 'borrar el domicilio sí se manda');
  assert.equal(C.clientPatch({ ...row, foreign_tax_id: 'A1' }, { foreign_tax_id: null }).foreign_tax_id, 'A1');
  assert.equal(C.isMissingColumn({ code: 'PGRST204' }), true); assert.equal(C.isMissingColumn({ code: '42703' }), true); assert.equal(C.isMissingColumn({ code: '23514' }), false);
});

test('contactos: email, teléfono y enlaces', () => {
  assert.equal(C.validateContact(C.normalizeContact({ name: 'Ana', email: 'ana@x.com' })), null);
  assert.equal(C.validateContact(C.normalizeContact({ name: 'Ana', email: 'mal' })).field, 'email');
  assert.equal(C.validateContact(C.normalizeContact({ name: '' })).field, 'name');
  assert.equal(C.normalizeContact({ name: 'Ana', whatsapp: true, phone: '' }).whatsapp, false);
  assert.equal(X.waLink('+54 9 11 5555-1234'), 'https://wa.me/5491155551234');
  assert.equal(X.waLink(''), '');
  assert.equal(X.telHref('+54 9 11 5555-1234'), 'tel:+5491155551234');
});

test('accesos: nunca contraseñas; otorgado completa la fecha', () => {
  assert.equal(C.validateAccess({ platform: 'meta_bm', status: 'requested', account_ref: 'BM 123', notes: null }), null);
  assert.equal(C.validateAccess({ platform: 'meta_bm', status: 'granted', notes: 'password: 1234' }).field, 'notes');
  assert.equal(C.validateAccess({ platform: 'meta_bm', status: 'granted', account_ref: 'clave = hola' }).field, 'account_ref');
  assert.equal(C.validateAccess({ platform: 'nada', status: 'granted' }).field, 'platform');
  assert.equal(C.normalizeAccess({ platform: 'ga4', status: 'granted' }, '2026-11-03').granted_on, '2026-11-03');
  assert.equal(C.normalizeAccess({ platform: 'ga4', status: 'requested', granted_on: '2026-01-01' }, '2026-11-03').granted_on, null);
});

test('onboarding y actividad', () => {
  assert.equal(C.validateItemTitle('  '), 'Escribí el ítem del checklist.');
  assert.equal(C.validateItemTitle('Kickoff'), '');
  const now = Date.parse('2026-11-03T12:00:00Z');
  assert.equal(C.validateActivity({ kind: 'call', body: 'Hola', happened_at: '2026-11-03T11:00:00Z' }, now), '');
  assert.match(C.validateActivity({ kind: 'call', body: 'Hola', happened_at: '2026-11-04T11:00:00Z' }, now), /futura/);
  assert.match(C.validateActivity({ kind: 'call', body: ' ', happened_at: '2026-11-03T11:00:00Z' }, now), /qué pasó/);
  assert.match(C.validateActivity({ kind: 'fax', body: 'x', happened_at: '2026-11-03T11:00:00Z' }, now), /tipo/);
});

test('fee mensual y saldo por moneda (nunca se mezclan)', () => {
  const projects = [
    { id: 'p1', client_id: 'c1', kind: 'retainer', status: 'active', currency: 'ARS', fee_cents: 100, start_on: '2026-01-01', end_on: null },
    { id: 'p2', client_id: 'c1', kind: 'retainer', status: 'active', currency: 'USD', fee_cents: 50, start_on: '2026-01-01', end_on: null },
    { id: 'p3', client_id: 'c1', kind: 'retainer', status: 'paused', currency: 'ARS', fee_cents: 999, start_on: '2026-01-01', end_on: null },
    { id: 'p4', client_id: 'c1', kind: 'retainer', status: 'active', currency: 'ARS', fee_cents: 70, start_on: '2025-01-01', end_on: '2026-06-30' },
    { id: 'p5', client_id: 'c1', kind: 'one_off', status: 'active', currency: 'ARS', fee_cents: 500, start_on: '2026-11-01', end_on: null },
  ];
  const fees = [{ project_id: 'p1', effective_on: '2026-01-01', fee_cents: 80 }, { project_id: 'p1', effective_on: '2026-10-01', fee_cents: 120 }];
  assert.deepEqual(C.monthlyFees(projects, 'c1', '2026-11-01', fees), [{ currency: 'ARS', cents: 120 }, { currency: 'USD', cents: 50 }]);
  const inv = [
    { client_id: 'c1', status: 'issued', currency: 'ARS', total_cents: 1000, paid_cents: 400, due_date: '2026-10-01' },
    { client_id: 'c1', status: 'issued', currency: 'ARS', total_cents: 500, paid_cents: 0, due_date: '2026-12-01' },
    { client_id: 'c1', status: 'paid', currency: 'USD', total_cents: 300, paid_cents: 300, due_date: '2026-09-01' },
    { client_id: 'c1', status: 'draft', currency: 'USD', total_cents: 300, paid_cents: 0, due_date: null },
    { client_id: 'c2', status: 'issued', currency: 'ARS', total_cents: 9, paid_cents: 0, due_date: '2026-01-01' },
  ];
  const b = C.balances(inv, 'c1', '2026-11-03');
  assert.deepEqual(b.open, [{ currency: 'ARS', cents: 1100 }]);
  assert.deepEqual(b.overdue, [{ currency: 'ARS', cents: 600 }]);
  assert.equal(b.overdueCount, 1);
});

test('búsqueda y filtros', () => {
  const c = { name: 'Café Martínez', legal_name: 'Martínez S.A.', cuit: '30712345671', industry: 'Gastronomía' };
  assert.ok(C.matchClient(c, 'cafe'));
  assert.ok(C.matchClient(c, 'GASTRO'));
  assert.ok(C.matchClient(c, '30-7123'));
  assert.ok(!C.matchClient(c, 'panadería'));
  assert.equal(C.statusGroup('onboarding'), 'active');
  assert.equal(C.statusGroup('paused'), 'paused');
  assert.equal(C.safeHttps('http://x.com'), '');
});

test('consumo y rentabilidad del cliente', () => {
  const p = { id: 'p1', client_id: 'c1', kind: 'retainer', status: 'active', currency: 'USD', fee_cents: 100000, hours_budget_minutes: 600, rollover: 'none', start_on: '2026-01-01', end_on: null };
  const entries = [{ project_id: 'p1', date: '2026-11-02', minutes: 300, billable: true, cost_rate_cents: 1000, rate_currency: 'USD' }];
  const b = C.projectBurn(p, entries, [], '2026-11-03');
  assert.equal(b.used, 300); assert.equal(b.total, 600); assert.equal(b.pace, 'warn');   // 50 % con el 10 % del mes transcurrido
  const r = C.profitRows([p], '2026-11-03', 'USD', { rates: [], base: 'USD', fees: [], entries, expenses: [] });
  assert.equal(r.rows.length, 4); assert.equal(r.rows[0].period, '2026-11-01'); assert.equal(r.rows[0].current, true);
  assert.equal(r.rows[0].revenue, 100000); assert.equal(r.rows[0].labor, 5000);
  assert.equal(r.closed.revenue, 300000);
  assert.deepEqual(C.missingRates(['ARS', 'USD', 'EUR'], [{ currency: 'USD', on_date: '2026-01-01', rate: 1000 }], 'ARS', ['2026-11-30']), ['EUR']);
});

test('la pausa conserva los ingresos de los meses cerrados y respeta los ajustes de fee', () => {
  const p = { id: 'mensual', kind: 'retainer', status: 'paused', currency: 'USD', fee_cents: 130000, start_on: '2026-01-01' };
  const fees = [{ project_id: p.id, effective_on: '2026-01-01', fee_cents: 100000 }, { project_id: p.id, effective_on: '2026-11-01', fee_cents: 130000 }];
  const { rows, closed } = C.profitRows([p], '2026-12-11', 'USD', { fees });
  assert.deepEqual(rows.map(r => r.revenue), [0, 130000, 100000, 100000]);
  assert.equal(rows[0].revenue_to_date, 0);
  assert.equal(closed.revenue, 330000);
});

test('la ficha acumula las horas anteriores al trimestre para el tope sin sumar costos de esos meses', async t => {
  const p = { id: 'puntual', client_id: 'empresa', kind: 'one_off', status: 'active', pricing: 'capped', currency: 'USD', start_on: '2026-01-02',
    hourly_rate_cents: 10000, hours_budget_minutes: 600 };
  const today = '2026-12-11', query = C.clientWorkQuery([p], today, { hours: true, finance: true });
  setDemoPersona('m1');
  for (const [date, minutes] of [['2026-03-20', 540], ['2026-08-31', 60], ['2026-09-01', 30], ['2026-12-05', 120]]) {
    const e = table('time_entry').insert({ project_id: p.id, date, minutes, billable: true, cost_rate_cents: 5000, rate_currency: 'USD' });
    t.after(() => table('time_entry').remove(e.id));
  }
  const old = table('expense').insert({ project_id: p.id, date: '2026-03-20', amount_cents: 500, currency: 'USD' });
  t.after(() => table('expense').remove(old.id));
  const work = await C.demoApi.work(null, p.client_id, query);
  assert.deepEqual(work.expenses, []);
  assert.equal(C.projectBurn(p, work.entries, [], today).used, 750);
  const { rows, closed } = C.profitRows([p], today, 'USD', work);
  assert.deepEqual(rows.map(r => r.revenue), [0, 0, 0, 0]);
  assert.equal(rows[0].cost, 10000);
  assert.equal(closed.cost, 2500);
  setDemoPersona('m5');
  t.after(() => setDemoPersona('m1'));
  const ops = await C.demoApi.work(null, p.client_id, C.clientWorkQuery([p], today, { hours: true, finance: false }));
  assert.equal(C.projectBurn(p, ops.entries, [], today).used, 750);
  assert.ok(ops.entries.every(e => e.labor_cents == null && !e.cost_rate_cents));
  assert.deepEqual(ops.rates, []);
});

test('el historial adicional se limita a los puntuales que necesitan consumo o tope y se divide en tramos de hasta diez años', () => {
  const one = { id: 'fijo', kind: 'one_off', pricing: 'fixed', status: 'active', start_on: '2010-04-23' };
  const projects = [one, { ...one, id: 'tope', pricing: 'capped', archived_at: '2026-10-01', start_on: '2025-11-02' },
    { ...one, id: 'mensual', kind: 'retainer' }, { ...one, id: 'finalizado', status: 'done' }];
  const ranges = (hours, finance) => C.clientWorkQuery(projects, '2026-12-11', { hours, finance }).ranges;
  assert.deepEqual(ranges(false, false), []);
  assert.deepEqual(ranges(false, true).slice(1), [{ p_from: '2025-11-01', p_to: '2026-08-31', p_project_ids: ['tope'] }]);
  assert.deepEqual(ranges(true, false).slice(1), [
    { p_from: '2016-11-01', p_to: '2026-10-31', p_project_ids: ['fijo'] },
    { p_from: '2010-04-01', p_to: '2016-10-31', p_project_ids: ['fijo'] },
  ]);
  assert.deepEqual(ranges(true, true).slice(1).map(r => r.p_project_ids), [['fijo', 'tope'], ['fijo']]);
});

test('clientErrors: devuelve todos los campos con error (uno por campo) y validateClient el primero', () => {
  const r = norm({ ...base, name: 'X', cuit: '123' });
  const errs = C.clientErrors(r);
  assert.deepEqual(errs.map(e => e.field), ['name', 'cuit']);
  assert.equal(C.validateClient(r).field, 'name');
  assert.deepEqual(C.clientErrors(norm(base)), []);
  assert.equal(C.validateClient(norm(base)), null);
});

test('projectDelivery: avance de entregables del proyecto (sin el módulo Horas)', () => {
  const today = '2026-11-20';
  const ret = { id: 'p1', kind: 'retainer', status: 'active', start_on: '2026-01-01', end_on: null };
  const dls = [{ id: 'd1', project_id: 'p1', name: 'Posteos', quantity: 8, position: 1 }, { id: 'd2', project_id: 'p1', name: 'Informe', quantity: 2, position: 2 },
    { id: 'dx', project_id: 'otro', name: 'Ajeno', quantity: 5, position: 1 }];
  const logs = [{ deliverable_id: 'd1', period: '2026-11-01', done: 1 }, { deliverable_id: 'd1', period: '2026-10-01', done: 8 }, { deliverable_id: 'dx', period: '2026-11-01', done: 5 }];
  // mensual: cuenta solo el mes en curso y solo sus entregables; 1 de 10 con el mes avanzado = atrasado
  const a = C.projectDelivery(ret, dls, logs, today);
  assert.equal(a.done, 1); assert.equal(a.planned, 10); assert.equal(Math.round(a.pct), 10);
  assert.equal(a.pace, 'behind'); assert.equal(a.tone, 'warn'); assert.equal(a.label, 'Atrasado');
  assert.ok(a.elapsed > 60 && a.elapsed < 70);
  // completo
  const full = C.projectDelivery(ret, dls, [{ deliverable_id: 'd1', period: '2026-11-01', done: 9 }, { deliverable_id: 'd2', period: '2026-11-01', done: 2 }], today);
  assert.equal(full.pct, 100); assert.equal(full.label, 'Completo'); assert.equal(full.tone, 'ok');
  // al día
  const ok = C.projectDelivery(ret, dls, [{ deliverable_id: 'd1', period: '2026-11-01', done: 6 }], today);
  assert.equal(ok.label, 'Al día'); assert.equal(ok.tone, 'ok');
  // sin entregables definidos: planned 0 y sin ritmo (la vista dice «Sin entregables definidos»)
  const none = C.projectDelivery({ ...ret, id: 'p9' }, dls, logs, today);
  assert.equal(none.planned, 0); assert.equal(none.pace, null); assert.equal(none.label, '');
  assert.equal(C.projectDelivery(ret, undefined, undefined, today).planned, 0);
  // un mensual que no corre este mes no muestra nada
  assert.equal(C.projectDelivery({ ...ret, start_on: '2026-12-01' }, dls, logs, today), null);
  // puntual: suma lo entregado hasta hoy contra el total
  const one = { id: 'p2', kind: 'one_off', status: 'active', start_on: '2026-10-01', end_on: '2026-12-31' };
  const o = C.projectDelivery(one, [{ id: 'd3', project_id: 'p2', name: 'Landing', quantity: 4, position: 1 }],
    [{ deliverable_id: 'd3', period: '2026-10-01', done: 1 }, { deliverable_id: 'd3', period: '2026-11-01', done: 2 }], today);
  assert.equal(o.done, 3); assert.equal(o.planned, 4); assert.equal(o.pct, 75); assert.equal(o.label, 'Al día');
});

// ---------------------------------------------------------------- archivar y eliminar (20261220000100_client_delete)
const { table, setDemoPersona } = await import('../js/demo/db.js');
const fails = async (fn, re) => assert.rejects(fn, e => { assert.match(e.message, re); return true; });

test('deleteImpact: facturas, horas y gastos lo impiden; el resto se cuenta como lo que se borra o lo que queda sin cliente', () => {
  const c = { id: 'c1', name: 'Global Solutions', archived_at: null };
  const rows = {
    project: [{ id: 'p1', client_id: 'c1' }, { id: 'p2', client_id: 'otro' }],
    task: [{ id: 't1', project_id: 'p1' }, { id: 't2', client_id: 'c1' }, { id: 't3', project_id: 'p2' }],
    content_item: [{ id: 'k1', client_id: 'c1' }], contact: [{ client_id: 'c1' }, { client_id: 'c1' }], onboarding_item: [{ client_id: 'c1' }],
    client_strategy: [{ client_id: 'c1' }], deal: [{ client_id: 'c1' }, { client_id: null }], proposal: [{ client_id: 'c1' }],
  };
  const free = C.deleteImpact(c, rows);
  assert.equal(free.can_delete, true);
  assert.deepEqual(free.blockers, { invoices: 0, time_entries: 0, expenses: 0 });
  assert.deepEqual(free.deletes, { projects: 1, tasks: 2, content_items: 1, contacts: 2, accesses: 0, onboarding_items: 1, activities: 0, kpi_snapshots: 0, share_links: 0, strategy: 1 });
  assert.deepEqual(free.unlinks, { deals: 1, proposals: 1 });
  assert.deepEqual(C.deleteImpactText(free), { blockers: [], deletes: ['1 proyecto', '2 tareas', '1 contenido', '2 contactos', '1 ítem de onboarding', '1 estrategia'], unlinks: ['1 oportunidad', '1 propuesta'] });
  // una factura en borrador también cuenta; las horas y los gastos del proyecto, y la factura de otro cliente con una línea de este proyecto
  const busy = C.deleteImpact(c, { ...rows, invoice: [{ id: 'i1', client_id: 'c1', status: 'draft' }, { id: 'i2', client_id: 'otro' }, { id: 'i3', client_id: 'otro' }],
    invoice_line: [{ invoice_id: 'i3', project_id: 'p1' }], time_entry: [{ project_id: 'p1' }, { project_id: 'p2' }], expense: [{ client_id: 'c1' }, { project_id: 'p1' }, { client_id: 'otro' }] });
  assert.equal(busy.can_delete, false);
  assert.deepEqual(busy.blockers, { invoices: 2, time_entries: 1, expenses: 2 });
  assert.equal(C.deleteBlockedText(busy), 'No se puede eliminar a «Global Solutions»: tiene 2 facturas, 1 carga de horas, 2 gastos. Archivalo para sacarlo de las listas sin perder ese historial.');
  assert.equal(C.deleteImpact({ ...c, archived_at: '2026-11-01' }, {}).client.archived, true);
});

test('confirmsName: el nombre escrito tal cual, sin distinguir mayúsculas ni espacios de más', () => {
  assert.equal(C.confirmsName(' global SOLUTIONS ', 'Global Solutions'), true);
  assert.equal(C.confirmsName('Global', 'Global Solutions'), false);
  assert.equal(C.confirmsName('', 'Global Solutions'), false);
  assert.equal(C.confirmsName('', ''), false);
  assert.equal(C.confirmsName(undefined, null), false);
});

test('isClientAdmin: archivar y eliminar piden clientes:manage y agencia:manage (dueño o dirección)', () => {
  const has = list => p => list.includes(p);
  assert.deepEqual(C.CLIENT_ADMIN, ['clientes:manage', 'agencia:manage']);
  assert.equal(C.isClientAdmin(has(['clientes:manage', 'agencia:manage'])), true);
  assert.equal(C.isClientAdmin(has(['clientes:manage'])), false);   // account manager
  assert.equal(C.isClientAdmin(has(['agencia:manage'])), false);
  assert.equal(C.isClientAdmin(has([])), false);
});

test('demo: solo la dirección archiva, restaura y elimina; con facturas u horas no se elimina; el borrado se lleva lo del cliente', async () => {
  const api = C.demoApi, withData = table('invoice').list()[0].client_id;
  setDemoPersona('m1');
  const cl = table('client').insert({ name: 'Demo Client', tax_condition: 'RI', country: 'AR', currency: 'ARS', status: 'onboarding', health: 'good', is_internal: false, archived_at: null });
  const p = table('project').insert({ client_id: cl.id, name: 'Proyecto de prueba', kind: 'one_off', status: 'active', currency: 'ARS', archived_at: null });
  const t1 = table('task').insert({ project_id: p.id, title: 'Del proyecto', status: 'pending' }), t2 = table('task').insert({ client_id: cl.id, title: 'Suelta', status: 'pending' });
  const ct = table('contact').insert({ client_id: cl.id, name: 'Contacto' }), deal = table('deal').insert({ client_id: cl.id, title: 'Upsell', stage: 'lead' });
  try {
    setDemoPersona('m2');   // account manager: edita clientes, pero no archiva ni elimina
    await fails(() => api.setArchived(null, cl.id, true), /Solo la dirección de la agencia puede archivar/);
    await fails(() => api.deletePreview(null, cl.id), /Solo la dirección de la agencia puede eliminar/);
    await fails(() => api.remove(null, cl.id, 'Demo Client'), /Solo la dirección de la agencia puede eliminar/);
    setDemoPersona('m3');   // especialista
    await fails(() => api.setArchived(null, cl.id, true), /No tenés permiso/);
    setDemoPersona('m1');   // dirección
    assert.ok((await api.setArchived(null, cl.id, true)).archived_at);
    assert.equal((await api.setArchived(null, cl.id, false)).archived_at, null);
    const blocked = await api.deletePreview(null, withData);
    assert.equal(blocked.can_delete, false);
    await fails(() => api.remove(null, withData, blocked.client.name), /No se puede eliminar a .*: tiene .*Archivalo/);
    assert.ok(table('client').get(withData), 'el cliente con historial sigue ahí');
    const imp = await api.deletePreview(null, cl.id);
    assert.equal(imp.can_delete, true);
    assert.deepEqual([imp.deletes.projects, imp.deletes.tasks, imp.deletes.contacts, imp.unlinks.deals], [1, 2, 1, 1]);
    await fails(() => api.remove(null, cl.id, 'Demo'), /escribí el nombre del cliente tal cual/);
    assert.ok(table('client').get(cl.id), 'sin el nombre no se borra');
    assert.equal((await api.remove(null, cl.id, 'demo client')).deleted, true);
    for (const [tb, id] of [['client', cl.id], ['project', p.id], ['task', t1.id], ['task', t2.id], ['contact', ct.id]]) assert.equal(table(tb).get(id), null, tb + ' borrado');
    assert.equal(table('deal').get(deal.id).client_id, null, 'la oportunidad queda, sin cliente');
  } finally {
    setDemoPersona('m1');
    for (const [tb, id] of [['task', t1.id], ['task', t2.id], ['contact', ct.id], ['project', p.id], ['deal', deal.id], ['client', cl.id]]) if (table(tb).get(id)) table(tb).remove(id);
  }
});

test('withClientArchive: los proyectos de un cliente archivado salen de selectores y tableros como si estuvieran archivados', async () => {
  const A = await import('../js/data/agency.js');
  const clients = [{ id: 'c1', archived_at: '2026-11-01T00:00:00Z' }, { id: 'c2', archived_at: null }];
  const projects = [{ id: 'p1', client_id: 'c1', archived_at: null }, { id: 'p2', client_id: 'c2', archived_at: null }, { id: 'p3', client_id: 'c1', archived_at: '2026-01-01T00:00:00Z' }];
  const out = A.withClientArchive(projects, clients);
  assert.deepEqual(out.map(p => [p.id, !!p.archived_at, !!p.client_archived]), [['p1', true, true], ['p2', false, false], ['p3', true, false]]);
  assert.equal(projects[0].archived_at, null, 'no toca las filas originales');
  assert.equal(A.withClientArchive(projects, [clients[1]]), projects, 'sin clientes archivados devuelve lo mismo');
  assert.deepEqual([...A.archivedClientIds(clients)], ['c1']);
});

// ---------------------------------------------------------------- compartir el portal (20261223000300, clientes:portal)
test('demo: «Operaciones y contenido» ve, copia y crea el link del portal, pero no lo rota ni lo desactiva', async () => {
  const api = C.demoApi;
  const rejects = (fn, re) => assert.rejects(fn, e => { assert.match(e.message, re); return true; });
  setDemoPersona('m5');   // Camila: OPS (clientes:view + clientes:portal, sin clientes:manage)
  const c = table('client').list(x => !x.is_internal && !x.archived_at && !table('share_link').list(l => l.client_id === x.id && l.kind === 'portal' && !l.revoked_at).length)[0];
  assert.ok(c, 'hay un cliente sin portal en la demo');
  assert.equal(await api.portalLink(null, c.id), null);
  const l = await api.createPortalLink(null, c.id, 'Portal de ' + c.name);
  assert.ok(l.token, 'crea el link');
  assert.equal((await api.portalLink(null, c.id)).id, l.id, 'y lo ve');
  assert.equal((await api.createPortalLink(null, c.id, 'otro')).id, l.id, 'si ya hay uno, devuelve el mismo (no rota)');
  await rejects(() => api.revokeLink(null, l.id), /permiso/);
  await rejects(() => api.update(c.id, { name: 'Otro nombre' }), /permiso/);
  setDemoPersona('m3');   // especialista: sin clientes:portal
  await rejects(() => api.portalLink(null, c.id), /permiso/);
  setDemoPersona('m1');
  await api.revokeLink(null, l.id);   // la dueña sí
  setDemoPersona('m1');
});
