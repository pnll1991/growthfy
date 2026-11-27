// Tests del importador de planillas (js/data/import.js): CSV, codificación, separador, fechas, números, duraciones, monedas,
// personas, «Cliente · Proyecto», mapeo de columnas, presets de Harvest y ClickUp, y armado de filas por tipo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as I from '../js/data/import.js';

test('parseCsv: comillas, comillas escapadas, saltos de línea dentro de comillas, CRLF y filas vacías', () => {
  const rows = I.parseCsv('a,b,c\r\n"x, y","dice ""hola""","línea 1\nlínea 2"\r\n\r\n1,2,3', ',');
  assert.deepEqual(rows, [['a', 'b', 'c'], ['x, y', 'dice "hola"', 'línea 1\nlínea 2'], ['1', '2', '3']]);
  assert.deepEqual(I.parseCsv('﻿a;b\n1;2', ';'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(I.parseCsv('a,b\n1,', ','), [['a', 'b'], ['1', '']]);
});

test('detectDelimiter: coma, punto y coma y tabulación (lo pegado de Sheets/Excel); ignora separadores entre comillas', () => {
  assert.equal(I.detectDelimiter('Fecha;Horas;Nota\n01/02/2026;1,5;"a, b"\n'), ';');
  assert.equal(I.detectDelimiter('Fecha\tHoras\n01/02/2026\t1:30\n'), '\t');
  assert.equal(I.detectDelimiter('Date,Hours,Notes\n2026-02-01,1.5,"uno; dos"\n'), ',');
  assert.equal(I.detectDelimiter('"Nombre, completo";Email\n"Ana, B";a@b.c'), ';');
});

test('decodeBytes: UTF-8 con y sin BOM, Latin-1 de respaldo y UTF-16 de Excel', () => {
  const utf8 = new TextEncoder().encode('Año;Señal\n');
  assert.deepEqual(I.decodeBytes(utf8), { text: 'Año;Señal\n', encoding: 'UTF-8' });
  assert.equal(I.decodeBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8])).text, 'Año;Señal\n');
  const latin = new Uint8Array([0x41, 0xf1, 0x6f]);   // «Año» en Latin-1
  assert.deepEqual(I.decodeBytes(latin), { text: 'Año', encoding: 'Latin-1' });
  const u16 = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0xf1, 0x00]);
  assert.equal(I.decodeBytes(u16).text, 'Añ');
});

test('fechas: dd/mm/aaaa, aaaa-mm-dd, mm/dd/aaaa; fechas que no existen; años de 2 dígitos; hora pegada', () => {
  assert.deepEqual(I.parseDate('31/12/2026'), { date: '2026-12-31' });
  assert.deepEqual(I.parseDate('2026-02-03'), { date: '2026-02-03' });
  assert.deepEqual(I.parseDate('02/03/2026', 'mdy'), { date: '2026-02-03' });
  assert.deepEqual(I.parseDate('3/2/26'), { date: '2026-02-03' });
  assert.deepEqual(I.parseDate('11/05/2026, 9:30:00 AM', 'mdy'), { date: '2026-11-05' });
  assert.deepEqual(I.parseDate('31/02/2026'), { error: 'la fecha 31/02/2026 no existe' });
  assert.deepEqual(I.parseDate('29/02/2028'), { date: '2028-02-29' });
  assert.match(I.parseDate('mañana').error, /no se entiende/);
  assert.deepEqual(I.parseDate(''), { date: null });
});

test('detectDateOrder: decide con un día > 12, avisa si es ambiguo o si hay los dos formatos', () => {
  assert.deepEqual(I.detectDateOrder(['01/02/2026', '25/02/2026']), { order: 'dmy', ambiguous: false, mixed: false });
  assert.deepEqual(I.detectDateOrder(['01/02/2026', '02/25/2026']), { order: 'mdy', ambiguous: false, mixed: false });
  assert.deepEqual(I.detectDateOrder(['01/02/2026', '03/04/2026']), { order: 'dmy', ambiguous: true, mixed: false });
  assert.equal(I.detectDateOrder(['01/02/2026', '03/04/2026'], 'mdy').order, 'mdy');
  assert.equal(I.detectDateOrder(['25/01/2026', '01/25/2026']).mixed, true);
  assert.deepEqual(I.detectDateOrder(['2026-01-02']), { order: 'ymd', ambiguous: false, mixed: false });
});

test('números: «1.234,56» y «1,234.56»; los ambiguos («1.500») según el estilo de la planilla', () => {
  assert.equal(I.parseNumber('1.234,56'), 1234.56);
  assert.equal(I.parseNumber('1,234.56'), 1234.56);
  assert.equal(I.parseNumber('1.250.000'), 1250000);
  assert.equal(I.parseNumber('1,250,000', 'en'), 1250000);
  assert.equal(I.parseNumber('1,5'), 1.5);
  assert.equal(I.parseNumber('12.25'), 12.25);
  assert.equal(I.parseNumber('1.500', 'es'), 1500);
  assert.equal(I.parseNumber('1.500', 'en'), 1.5);
  assert.equal(I.parseNumber('1,500', 'en'), 1500);
  assert.equal(I.parseNumber('(1.200)'), -1200);
  assert.equal(I.parseNumber('-15'), -15);
  assert.equal(I.parseNumber('abc'), null);
  assert.equal(I.detectNumberStyle(['1.500', '2.300,50']), 'es');
  assert.equal(I.detectNumberStyle(['1,500', '2,300.50']), 'en');
  assert.equal(I.detectNumberStyle(['1.500'], 'en'), 'en');
});

test('dinero y monedas: símbolos y códigos', () => {
  assert.deepEqual(I.parseMoney('US$ 1.500,50'), { cents: 150050, currency: 'USD' });
  assert.deepEqual(I.parseMoney('$ 450.000'), { cents: 45000000, currency: null });
  assert.deepEqual(I.parseMoney('€1,200.00', 'en'), { cents: 120000, currency: 'EUR' });
  assert.deepEqual(I.parseMoney('R$ 300'), { cents: 30000, currency: 'BRL' });
  assert.deepEqual(I.parseMoney(''), { cents: null, currency: null });
  assert.match(I.parseMoney('mucho').error, /no es un número/);
  assert.equal(I.currencyOf('Dólares'), 'USD');
  assert.equal(I.currencyOf('usd'), 'USD');
  assert.equal(I.currencyOf('Pesos'), 'ARS');
});

test('duraciones: «1:30», «1,5», «90m», «1h 30m», ClickUp en milisegundos; ceros y más de 24 h son error', () => {
  for (const [v, m] of [['1:30', 90], ['1:30:00', 90], ['1,5', 90], ['1.5', 90], ['90m', 90], ['90 min', 90], ['1h 30m', 90], ['1h30', 90], ['2 hs', 120], ['0:45', 45], ['8', 480]])
    assert.deepEqual(I.parseDurationText(v), { minutes: m }, v);
  assert.deepEqual(I.parseDurationText('5400000', 'en', 'ms'), { minutes: 90 });
  assert.match(I.parseDurationText('0').error, /mayor a 0/);
  assert.match(I.parseDurationText('25:00').error, /24 horas/);
  assert.match(I.parseDurationText('un rato').error, /no se entiende/);
});

const members = [{ id: 'm1', name: 'Sofía Ibarra', email: 'sofia@impulso.com' }, { id: 'm2', name: 'Tomás Herrera', email: 'tomas@impulso.com' },
  { id: 'm3', name: 'Tomás Gil', email: 'tgil@impulso.com' }];
test('personas: por email, por nombre sin acentos ni mayúsculas, por nombre de pila único; ambiguas y desconocidas', () => {
  assert.deepEqual(I.matchPerson('SOFIA@impulso.com', members), { id: 'm1' });
  assert.deepEqual(I.matchPerson('sofia ibarra', members), { id: 'm1' });
  assert.deepEqual(I.matchPerson('Sofía', members), { id: 'm1' });
  assert.match(I.matchPerson('Tomás', members).error, /más de una persona/);
  assert.match(I.matchPerson('Juan', members).error, /no encontramos a «Juan»/);
  assert.match(I.matchPerson('x@y.com', members).error, /email x@y.com/);
});

const clients = [{ id: 'c1', name: 'Panadería López', legal_name: 'López Hnos. S.H.', currency: 'ARS' }, { id: 'c2', name: 'Nómade Hostels', currency: 'USD' }];
const projects = [{ id: 'p1', name: 'Redes sociales', client_id: 'c1' }, { id: 'p2', name: 'Redes sociales', client_id: 'c2' }, { id: 'p3', name: 'Web', client_id: 'c2' }];
test('«Cliente · Proyecto» y búsqueda de proyectos', () => {
  assert.deepEqual(I.splitClientProject('Panadería López · Redes sociales'), { client: 'Panadería López', project: 'Redes sociales' });
  assert.deepEqual(I.splitClientProject('Nómade Hostels - Web'), { client: 'Nómade Hostels', project: 'Web' });
  assert.deepEqual(I.splitClientProject('Web'), { client: '', project: 'Web' });
  const ctx = { clients, projects };
  assert.equal(I.findProject('', 'Web', ctx).project.id, 'p3');
  assert.equal(I.findProject('', 'Redes sociales', ctx).ambiguous, true);
  assert.equal(I.findProject('', 'panaderia lopez · redes sociales', ctx).project.id, 'p1');
  assert.equal(I.findProject('López Hnos. S.H.', 'Redes sociales', ctx).project.id, 'p1');
  assert.deepEqual(I.findProject('Cliente Nuevo', 'SEO', ctx), { client: null, clientName: 'Cliente Nuevo', name: 'SEO' });
});

test('autoMap: sinónimos en español e inglés; presets de Harvest y ClickUp', () => {
  const es = ['Fecha', 'Persona', 'Cliente', 'Proyecto', 'Horas', 'Descripción'];
  assert.deepEqual(I.autoMap(es, 'time'), { date: 0, person: 1, client: 2, project: 3, duration: 4, note: 5 });
  const harvest = ['Date', 'Client', 'Project', 'Project Code', 'Task', 'Notes', 'Hours', 'Hours Rounded', 'Billable?', 'Invoiced?', 'First Name', 'Last Name', 'Billable Rate'];
  assert.equal(I.detectPreset(harvest, 'time'), 'harvest');
  const hm = I.autoMap(harvest, 'time', 'harvest');
  assert.equal(hm.duration, 6); assert.equal(hm.first_name, 10); assert.equal(hm.last_name, 11); assert.equal(hm.billable, 8); assert.equal(hm.note, 5);
  const clickup = ['Username', 'Task Name', 'List Name', 'Folder Name', 'Space Name', 'Start Text', 'Stop Text', 'Time Tracked', 'Time Tracked Text', 'Description'];
  assert.equal(I.detectPreset(clickup, 'time'), 'clickup');
  const cm = I.autoMap(clickup, 'time', 'clickup');
  assert.deepEqual([cm.person, cm.task, cm.project, cm.client, cm.date, cm.duration], [0, 1, 2, 3, 5, 7]);
  assert.deepEqual(I.missingRequired('time', { date: 0 }), ['Proyecto', 'Duración']);
  const inv = I.autoMap(['Nro', 'Cliente', 'Fecha de emisión', 'Neto', 'IVA %', 'Total', 'Cobrado'], 'invoices');
  assert.deepEqual(inv, { number: 0, client: 1, issue_date: 2, subtotal: 3, tax_pct: 4, total: 5, paid: 6 });
});

test('plantillas: CSV con BOM y «;», que el propio importador vuelve a leer sin errores de formato', () => {
  for (const k of I.KINDS) {
    const csv = I.templateCsv(k);
    assert.ok(csv.startsWith('﻿'));
    const t = I.readTable(csv);
    assert.equal(t.delimiter, ';');
    const map = I.autoMap(t.headers, k);
    assert.deepEqual(I.missingRequired(k, map), [], k);
    assert.equal(Object.keys(map).length, t.headers.length, 'todas las columnas de la plantilla se reconocen: ' + k);
  }
});

const ctx = { clients, projects, members, meId: 'm1', canAllTime: true, base: 'ARS', today: '2026-11-05', rates: [{ currency: 'USD', on_date: '2026-01-01', rate: 1000 }],
  invoices: [{ external_number: 'A-0001-00000001' }], canCreateClients: true, canCreateProjects: true };
const build = (kind, csv, opts = {}, c = ctx) => { const t = I.readTable(csv); return I.buildRows(kind, t.headers, t.rows, I.autoMap(t.headers, kind, opts.preset), c, opts); };

test('proyectos: dos responsables (Responsable y Segundo responsable); con uno solo, como antes', () => {
  const r = build('projects', [
    'Cliente;Proyecto;Tipo;Fee o precio;Responsable;Segundo responsable',
    'Panadería López;Ads;Puntual;100.000;sofia@impulso.com;tomas@impulso.com',
    'Panadería López;Mail;Puntual;100.000;Sofía;',
    'Panadería López;Web;Puntual;100.000;;tomas@impulso.com',
    'Panadería López;Blog;Puntual;100.000;Sofía;sofia@impulso.com',
    'Panadería López;Video;Puntual;100.000;Sofía;Juan',
  ].join('\n'));
  assert.deepEqual(r.rows.slice(0, 4).map(x => [x.data.owner_id, x.data.co_owner_id]), [['m1', 'm2'], ['m1', null], ['m2', null], ['m1', null]],
    'sin principal el segundo pasa a principal; la misma persona dos veces, una (como la base)');
  assert.match(r.rows[4].errors.join(' '), /no encontramos a «Juan»/);
  assert.deepEqual(I.autoMap(['Responsable', 'Responsable 2'], 'projects'), { owner: 0, co_owner: 1 });
});

test('horas: errores en español con la fila, proyectos por «Cliente · Proyecto», personas, propias', () => {
  const r = build('time', [
    'Fecha;Persona;Proyecto;Horas;Nota',
    '03/11/2026;sofia@impulso.com;Panadería López · Redes sociales;1:30;Grilla',
    '31/02/2026;Sofía;Web;1,5;',
    '04/11/2026;Juan;Web;90m;',
    '04/11/2026;Tomás Herrera;Redes sociales;2;',
    '04/11/2026;Tomás Herrera;Web;0;',
  ].join('\n'));
  assert.deepEqual(r.counts, { ok: 1, error: 4, skip: 0, creates: 0 });
  assert.deepEqual(r.rows[0].data, { member_id: 'm1', project_id: 'p1', project_key: undefined, date: '2026-11-03', minutes: 90, billable: true, note: 'Grilla' });
  assert.deepEqual(I.rowMessages(r.rows[1]), ['Fila 3: la fecha 31/02/2026 no existe']);
  assert.match(r.rows[2].errors[0], /no encontramos a «Juan»/);
  assert.match(r.rows[3].errors[0], /más de un proyecto «Redes sociales»/);
  assert.match(r.rows[4].errors[0], /mayor a 0/);
  const own = build('time', 'Fecha;Persona;Proyecto;Horas\n03/11/2026;Tomás Herrera;Web;1', {}, { ...ctx, canAllTime: false });
  assert.match(own.rows[0].errors[0], /solo podés importar tus propias horas/);
  const mine = build('time', 'Fecha;Proyecto;Horas\n03/11/2026;Web;1', {}, { ...ctx, canAllTime: false });
  assert.equal(mine.rows[0].data.member_id, 'm1');
});

test('horas: crear clientes y proyectos que faltan solo si se elige (y se reutilizan entre filas)', () => {
  const csv = 'Fecha;Cliente;Proyecto;Horas\n03/11/2026;Cliente Nuevo;SEO;1\n04/11/2026;Cliente Nuevo;SEO;2\n04/11/2026;Nómade Hostels;Ads;1';
  const no = build('time', csv);
  assert.match(no.rows[0].errors[0], /«Cliente Nuevo · SEO» no existe: elegí «Crear los proyectos que faltan»/);
  const yes = build('time', csv, { createProjects: true, createClients: true });
  assert.equal(yes.counts.ok, 3);
  assert.equal(yes.newClients.length, 1);
  assert.deepEqual(yes.newProjects.map(p => [p.client_name, p.name, p.client_id || p.client_key]), [['Cliente Nuevo', 'SEO', 'cliente nuevo'], ['Nómade Hostels', 'Ads', 'c2']]);
  assert.equal(yes.rows[1].data.project_key, yes.rows[0].data.project_key);
  assert.deepEqual(yes.rows[0].creates, ['cliente «Cliente Nuevo»', 'proyecto «Cliente Nuevo · SEO»']);
});

test('horas: Harvest (fechas ISO, horas decimales con punto, nombre y apellido separados) y ClickUp (ms, mm/dd)', () => {
  const h = build('time', 'Date,Client,Project,Task,Notes,Hours,Billable?,First Name,Last Name\n2026-11-02,Nómade Hostels,Web,Diseño,Home,1.25,Yes,Tomás,Herrera\n2026-11-03,Nómade Hostels,Web,,,0.5,No,Sofía,Ibarra',
    { preset: 'harvest' });
  assert.equal(h.counts.ok, 2);
  assert.deepEqual([h.rows[0].data.minutes, h.rows[0].data.member_id, h.rows[0].data.note, h.rows[1].data.billable], [75, 'm2', 'Diseño — Home', false]);
  const c = build('time', 'Username,Task Name,List Name,Folder Name,Start Text,Time Tracked,Time Tracked Text\nSofía Ibarra,Banner,Web,Nómade Hostels,"11/04/2026, 9:00:00 AM",5400000,1h 30m',
    { preset: 'clickup', dateOrder: 'mdy' });
  assert.deepEqual([c.rows[0].status, c.rows[0].data.date, c.rows[0].data.minutes, c.rows[0].data.project_id], ['ok', '2026-11-04', 90, 'p3']);
});

test('clientes: CUIT, condición fiscal, duplicados en la base y en el archivo, contacto', () => {
  const r = build('clients', [
    'Nombre;CUIT;Condición fiscal;Moneda;Email;Teléfono',
    'Café Central;30-71234567-1;Responsable inscripto;ARS;hola@cafe.com;1155551234',
    'Mal CUIT;30-71234567-2;RI;ARS;;',
    'Panadería López;;;;;',
    'Café Central;;;;;',
    'Rara;;Marciano;;mal-email;',
  ].join('\n'));
  assert.equal(r.rows[0].status, 'ok');
  assert.deepEqual([r.rows[0].data.cuit, r.rows[0].data.tax_condition, r.rows[0].data.contact.email], ['30712345671', 'RI', 'hola@cafe.com']);
  assert.match(r.rows[1].errors[0], /CUIT 30-71234567-2 no es válido/);
  assert.equal(r.rows[2].status, 'skip');
  assert.match(r.rows[3].warnings[0], /ya está en la fila 2/);
  assert.deepEqual(r.rows[4].errors, ['la condición fiscal «Marciano» no se entiende', 'el email «mal-email» no es válido']);
});

test('proyectos: mensual con fee, puntual por hora, cliente nuevo y existentes salteados', () => {
  const r = build('projects', [
    'Cliente;Proyecto;Tipo;Fee o precio;Tarifa por hora;Horas;Inicio',
    'Panadería López;SEO;Mensual;$ 300.000;;20;01/10/2026',
    'Cliente Nuevo;Landing;Puntual;;US$ 30;;',
    'Panadería López;Redes sociales;Mensual;100;;;',
    'Panadería López;Sin fee;Mensual;;;;',
  ].join('\n'), { createClients: true });
  assert.deepEqual(r.rows[0].data, { client_id: 'c1', client_key: undefined, name: 'SEO', kind: 'retainer', status: 'active', currency: 'ARS', fee_cents: 30000000, pricing: 'fixed',
    hourly_rate_cents: null, hours_budget_minutes: 1200, start_on: '2026-10-01', end_on: null, owner_id: null, co_owner_id: null });
  assert.deepEqual([r.rows[1].data.pricing, r.rows[1].data.hourly_rate_cents, r.rows[1].data.currency, r.rows[1].data.client_key, r.rows[1].data.start_on], ['hourly', 3000, 'USD', 'cliente nuevo', '2026-11-05']);
  assert.equal(r.rows[2].status, 'skip');
  assert.match(r.rows[3].errors[0], /necesita el fee mensual/);
  assert.equal(r.newClients[0].currency, 'USD');
});

test('facturas: neto + IVA = total, total sin neto, cobradas, duplicadas, tipo de cambio y fechas futuras', () => {
  const r = build('invoices', [
    'Número;Cliente;Fecha;Moneda;Neto;IVA %;Total;Cobrado;Fecha de cobro;Estado',
    'A-1;Panadería López;05/09/2026;ARS;1.000,00;21;1.210,00;1.210,00;10/09/2026;',
    'A-2;Panadería López;05/10/2026;ARS;;21;1.210,00;;;Cobrada',
    'A-3;Panadería López;05/10/2026;ARS;1.000,00;21;1.200,00;;;',
    'A-0001-00000001;Panadería López;05/10/2026;ARS;100;0;;;;',
    'A-1;Panadería López;05/10/2026;ARS;100;0;;;;',
    'U-1;Nómade Hostels;05/10/2025;USD;100;0;;;;',
    'U-2;Nómade Hostels;05/10/2026;;100;0;;;;',
    'F-1;Panadería López;05/12/2026;ARS;100;0;;;;',
    'P-1;Panadería López;05/10/2026;ARS;100;0;;50;;Parcial',
  ].join('\n'));
  const d = i => r.rows[i].data;
  assert.equal(r.rows[0].status, 'ok');
  assert.deepEqual([d(0).lines[0].unit_cents, d(0).tax_pct, d(0).total_cents, d(0).paid_cents, d(0).paid_on], [100000, 21, 121000, 121000, '2026-09-10']);
  assert.deepEqual([d(1).lines[0].unit_cents, d(1).total_cents, d(1).paid_cents], [100000, 121000, 121000]);
  assert.match(r.rows[1].warnings[0], /sin fecha de cobro/);
  assert.match(r.rows[2].errors[0], /el total no cierra: 1\.000,00 \+ IVA 21 % = 1\.210,00 y la planilla dice 1\.200,00/);
  assert.match(r.rows[3].errors[0], /ya se importó antes/);
  assert.match(r.rows[4].errors[0], /repetida \(también en la fila 2\)/);
  assert.match(r.rows[5].errors[0], /falta el tipo de cambio de USD al 05\/10\/2025/);
  assert.equal(r.rows[6].status, 'ok'); assert.equal(d(6).currency, 'USD');   // moneda del cliente; hay cotización desde enero 2026
  assert.match(r.rows[7].errors[0], /es futura/);
  assert.deepEqual([r.rows[8].status, d(8).paid_cents], ['ok', 5000]);
});

test('chunks: tandas del tamaño pedido', () => {
  assert.deepEqual(I.chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(I.chunks([], 2), []);
});

// ---------------------------------------------------------------- sin Horas (js/modules/import.js; importa core.js, que lee window/location)
test('importKinds: sin el módulo Horas no se ofrece importar horas', async () => {
  globalThis.window ??= globalThis;
  globalThis.location ??= { search: '?demo', hash: '' };
  const { importKinds, kindsText } = await import('../js/modules/import.js');
  assert.deepEqual(importKinds(true), I.KINDS); assert.deepEqual(importKinds(), I.KINDS);
  assert.notEqual(importKinds(true), I.KINDS, 'devuelve una copia');
  assert.deepEqual(importKinds(false), I.KINDS.filter(k => k !== 'time'));
  assert.ok(I.KINDS.includes('time'));
  assert.equal(kindsText(importKinds(true)), 'clientes, proyectos, horas y facturas');
  assert.equal(kindsText(importKinds(false)), 'clientes, proyectos y facturas');
  assert.equal(kindsText(importKinds(false), 'o'), 'clientes, proyectos o facturas');
  assert.equal(kindsText(['clients']), 'clientes'); assert.equal(kindsText([]), '');
});
