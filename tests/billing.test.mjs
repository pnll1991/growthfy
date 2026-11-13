// node --test tests/  — funciones puras de Facturación y Gastos (js/modules/invoices.js, js/modules/expenses.js).
// Los módulos importan core.js, que lee window/location al cargar: se simula lo mínimo de un navegador en modo demo.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= { APP_CONFIG: {} };
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const I = await import('../js/modules/invoices.js');
const X = await import('../js/modules/expenses.js');
const A = await import('../js/data/agency.js');

test('comprobante y alícuota por defecto', () => {
  assert.deepEqual(I.defaultFiscal('EXTERIOR'), { fiscal_type: 'E', tax_pct: 0 });
  assert.deepEqual(I.defaultFiscal('RI'), { fiscal_type: 'A', tax_pct: 21 });
  for (const t of ['MONO', 'EXENTO', 'CF']) assert.deepEqual(I.defaultFiscal(t), { fiscal_type: 'B', tax_pct: 21 });
  // agencia monotributista: siempre C sin IVA (salvo exportación)
  assert.deepEqual(I.defaultFiscal('RI', 'MONO'), { fiscal_type: 'C', tax_pct: 0 });
  assert.deepEqual(I.defaultFiscal('EXTERIOR', 'MONO'), { fiscal_type: 'E', tax_pct: 0 });
  assert.equal(I.taxForType('E', 21), 0);
  assert.equal(I.taxForType('A', 0), 21);
  assert.equal(I.taxForType('B', 10.5), 10.5);
  assert.equal(I.taxForType('none', 21), null);
});

test('importes y cantidades escritos a mano', () => {
  assert.equal(A.toCents('9.000'), 900000);
  assert.equal(A.toCents('1.234.567'), 123456700);
  assert.equal(A.toCents('1.234,56'), 123456);
  assert.equal(A.toCents('1234.5'), 123450);
  assert.equal(A.toCents('$ 900,00'), 90000);
  assert.equal(A.toCents(''), null);
  assert.equal(I.parseQty('1,5'), 1.5);
  assert.equal(I.parseQty('x'), null);
  assert.equal(A.centsToInput(900000, 2), '9.000,00');
  assert.equal(A.toCents(A.centsToInput(123456, 2)), 123456);
});

const clients = [{ id: 'c1', name: 'Panadería', is_internal: false }, { id: 'c0', name: 'Interno', is_internal: true }, { id: 'c2', name: 'Clínica', is_internal: false }];
const projects = [
  { id: 'p1', client_id: 'c1', name: 'Social', kind: 'retainer', status: 'active', currency: 'ARS', fee_cents: 900000, start_on: '2026-01-01', end_on: null },
  { id: 'p0', client_id: 'c0', name: 'Interno', kind: 'retainer', status: 'active', currency: 'ARS', fee_cents: 1, start_on: '2026-01-01', end_on: null },
  { id: 'p2', client_id: 'c2', name: 'Ads', kind: 'retainer', status: 'paused', currency: 'ARS', fee_cents: 5, start_on: '2026-01-01', end_on: null },
  { id: 'p3', client_id: 'c2', name: 'Landing', kind: 'one_off', status: 'active', currency: 'ARS', fee_cents: 5, start_on: '2026-01-01', end_on: null },
  { id: 'p4', client_id: 'c2', name: 'Nuevo', kind: 'retainer', status: 'active', currency: 'USD', fee_cents: 100000, start_on: '2026-11-10', end_on: null },
];
const fees = [{ project_id: 'p1', effective_on: '2026-10-01', fee_cents: 950000 }];

test('meses por facturar', () => {
  const today = '2026-11-03';
  let out = I.unbilledPeriods({ projects, clients, invoices: [], lines: [], fees, today });
  assert.deepEqual(out.map(t => t.project_id + ':' + t.period), ['p1:2026-10-01', 'p4:2026-11-01', 'p1:2026-11-01']);   // mes más viejo primero; dentro del mes, por cliente
  assert.equal(out[0].fee_cents, 950000);               // fee vigente del período (project_fee)
  assert.equal(out.find(t => t.project_id === 'p4').currency, 'USD');
  // facturado en una factura no anulada → ya no aparece; si la factura se anula, vuelve
  const lines = [{ invoice_id: 'i1', kind: 'fee', project_id: 'p1', period: '2026-10-01' }, { invoice_id: 'i2', kind: 'fee', project_id: 'p1', period: '2026-11-01' }];
  out = I.unbilledPeriods({ projects, clients, invoices: [{ id: 'i1', status: 'issued' }, { id: 'i2', status: 'void' }], lines, fees, today });
  assert.deepEqual(out.filter(t => t.project_id === 'p1').map(t => t.period), ['2026-11-01']);
  // una línea que no es de fee no cuenta
  assert.equal(I.isPeriodBilled('p1', '2026-10-01', [{ ...lines[0], kind: 'other' }], [{ id: 'i1', status: 'draft' }]), false);
  assert.equal(I.isPeriodBilled('p1', '2026-10-01', lines, [{ id: 'i1', status: 'draft' }]), true);
});

test('gastos re-facturables pendientes', () => {
  const expenses = [
    { id: 'x1', client_id: 'c1', currency: 'ARS', amount_cents: 100, rebillable: true, invoice_id: null, date: '2026-10-05', description: 'Pauta' },
    { id: 'x2', client_id: 'c1', currency: 'ARS', amount_cents: 50, rebillable: true, invoice_id: null, date: '2026-10-01', description: 'Pauta 2' },
    { id: 'x3', client_id: 'c1', currency: 'USD', amount_cents: 7, rebillable: true, invoice_id: null, date: '2026-10-01', description: 'Stock' },
    { id: 'x4', client_id: 'c1', currency: 'ARS', amount_cents: 9, rebillable: true, invoice_id: 'i1', date: '2026-10-01', description: 'Ya facturado' },
    { id: 'x5', client_id: 'c2', currency: 'ARS', amount_cents: 9, rebillable: false, invoice_id: null, date: '2026-10-01', description: 'No se cobra' },
    { id: 'x6', client_id: null, currency: 'ARS', amount_cents: 9, rebillable: true, invoice_id: null, date: '2026-10-01', description: 'Sin cliente' },
  ];
  const g = I.pendingExpenses({ expenses, clients });
  assert.deepEqual(g.map(x => x.key), ['c1|ARS', 'c1|USD']);
  assert.equal(g[0].total_cents, 150);
  assert.deepEqual(g[0].items.map(x => x.id), ['x2', 'x1']);   // el más viejo primero
  const l = I.expenseLine({ ...expenses[0], supplier: 'Meta', project_id: 'p1' });
  assert.equal(l.kind, 'expense'); assert.equal(l.expense_id, 'x1'); assert.equal(l.amount_cents, 100); assert.match(l.description, /Re-facturación: Pauta \(Meta\)/);
});

test('validación de cobros', () => {
  const ok = { status: 'issued', amount_cents: 500, balance_cents: 1000, date: '2026-11-03', issue_date: '2026-11-01', fx_rate: 1, currency: 'ARS', baseCurrency: 'ARS' };
  assert.equal(I.paymentError(ok), '');
  assert.equal(I.paymentError({ ...ok, amount_cents: 1000 }), '');
  assert.equal(I.paymentError({ ...ok, amount_cents: 1001 }), 'El cobro supera el saldo de la factura.');
  assert.match(I.paymentError({ ...ok, amount_cents: 0 }), /mayor a cero/);
  assert.match(I.paymentError({ ...ok, amount_cents: null }), /mayor a cero/);
  assert.match(I.paymentError({ ...ok, status: 'draft' }), /emitidas/);
  assert.match(I.paymentError({ ...ok, status: 'paid' }), /cobrada/);
  assert.match(I.paymentError({ ...ok, date: '2026-10-30' }), /anterior a la emisión/);
  assert.match(I.paymentError({ ...ok, currency: 'USD', fx_rate: null }), /tipo de cambio de USD/);
  assert.equal(I.paymentError({ ...ok, currency: 'USD', fx_rate: 1400 }), '');
  assert.equal(I.fxDifference(10000, 1450, 1400), 500000);   // US$ 100 cobrados con el dólar 50 pesos más alto
  assert.equal(I.fxDifference(10000, null, 1400), null);
});

test('validación de borradores', () => {
  const line = { description: 'Fee', quantity: 1, unit_cents: 1000, amount_cents: 1000, kind: 'fee', project_id: 'p1', period: '2026-11-01' };
  const f = { client_id: 'c1', currency: 'ARS', tax_pct: 21, lines: [line] };
  assert.equal(I.draftError(f, { issuing: true }), '');
  assert.equal(I.draftError({ ...f, client_id: '' }), 'Elegí el cliente.');
  assert.match(I.draftError({ ...f, lines: [{ ...line, description: ' ' }] }), /Línea 1: escribí la descripción/);
  assert.match(I.draftError({ ...f, lines: [{ ...line, quantity: 0 }] }), /cantidad/);
  assert.match(I.draftError({ ...f, lines: [{ ...line, project_id: null }] }), /proyecto/);
  assert.equal(I.draftError({ ...f, lines: [] }), '');
  assert.match(I.draftError({ ...f, lines: [] }, { issuing: true }), /al menos una línea/);
  assert.match(I.draftError({ ...f, issue_date: '2026-11-10', due_date: '2026-11-01' }), /vencimiento/);
  assert.equal(I.duplicatedPeriod([line, { ...line }]).project_id, 'p1');
  assert.equal(I.duplicatedPeriod([line, { ...line, period: '2026-12-01' }]), null);
  assert.equal(I.periodLabel('2026-11-01'), 'noviembre 2026');
  assert.equal(I.feeDescription({ name: 'Social + Ads' }, '2026-11-01'), 'Social + Ads — noviembre 2026');
  // descripciones viejas con el período en ISO
  assert.equal(I.prettyPeriods('Ads + email marketing — 2026-09'), 'Ads + email marketing — septiembre 2026');
  assert.equal(I.prettyPeriods('Social - 2026-11'), 'Social — noviembre 2026'.replace('—', '-'));
  assert.equal(I.prettyPeriods('Sitio web — anticipo 50 %'), 'Sitio web — anticipo 50 %');
  assert.equal(I.prettyPeriods('Fee 2026-11-15'), 'Fee 2026-11-15', 'una fecha completa no se toca');
});

test('validación por campo: el primer mensaje coincide con draftError', () => {
  const line = { description: '', quantity: 0, unit_cents: null, amount_cents: 0, kind: 'fee', period: '2026-11-01', project_id: null };
  const f = { client_id: '', currency: 'ARS', tax_pct: 21, lines: [line] };
  const e = I.draftFieldErrors(f, { issuing: true });
  assert.deepEqual(Object.keys(e), ['client', 'l0_description', 'l0_qty', 'l0_unit', 'l0_project', 'total']);
  assert.equal(I.draftError(f, { issuing: true }), e.client);
  assert.deepEqual(I.draftFieldErrors({ ...f, client_id: 'c1', lines: [] }, { issuing: true }), { lines: 'Agregá al menos una línea antes de emitir.' });
  const p = { status: 'issued', amount_cents: 2000, balance_cents: 1000, date: '', issue_date: '2026-11-01', fx_rate: null, currency: 'USD', baseCurrency: 'ARS' };
  assert.deepEqual(Object.keys(I.paymentFieldErrors(p)), ['amount', 'date', 'fx']);
  assert.equal(I.paymentError(p), 'El cobro supera el saldo de la factura.');
});

test('hoja impresa: siempre comprobante interno; el IVA solo se discrimina en A y E', () => {
  for (const t of ['A', 'B', 'C', 'E', 'none']) {
    const l = I.printLayout({ fiscal_type: t, fiscal_number: '0003-00001234', cae: '76000000007919' });
    assert.equal(l.internal, true, t);
    assert.match(l.title, /COMPROBANTE INTERNO — NO VÁLIDO COMO FACTURA/);
    assert.match(l.fiscalRef, /^Comprobante fiscal informado: 0003-00001234 \(CAE 76000000007919\), emitido desde ARCA/);
  }
  assert.equal(I.printLayout({ fiscal_type: 'A' }).itemizeTax, true);
  assert.equal(I.printLayout({ fiscal_type: 'E' }).itemizeTax, true);
  for (const t of ['B', 'C']) { const l = I.printLayout({ fiscal_type: t }); assert.equal(l.itemizeTax, false); assert.equal(l.taxNote, 'IVA incluido'); }
  assert.equal(I.printLayout({ fiscal_type: 'B' }).fiscalRef, '', 'sin número ni CAE no hay referencia fiscal');
  // B: los precios salen con IVA y las líneas suman exacto el total
  const inv = { fiscal_type: 'B', tax_pct: 21, total_cents: 20001 };
  const ls = I.printLines([{ description: 'A — 2026-09', unit_cents: 8264, amount_cents: 8264 }, { description: 'B', unit_cents: 8264, amount_cents: 8264 }], inv);
  assert.equal(ls[0].description, 'A — septiembre 2026');
  assert.equal(ls[0].unit_cents, 9999);
  assert.equal(ls.reduce((a, l) => a + l.amount_cents, 0), 20001);
  assert.equal(I.printLines([{ description: 'x', unit_cents: 100, amount_cents: 100 }], { fiscal_type: 'A', tax_pct: 21, total_cents: 121 })[0].amount_cents, 100, 'en A no se toca');
});

test('gastos: validación y totales', () => {
  const x = { kind: 'ad_spend', description: 'Pauta Meta', date: '2026-11-02', amount_cents: 1000, currency: 'ARS', fx_rate: 1, client_id: 'c1', project_id: 'p1', pass_through: true, rebillable: true };
  assert.equal(X.expenseError(x, { projects }), '');
  assert.match(X.expenseError({ ...x, description: 'a' }), /al menos 2/);
  assert.match(X.expenseError({ ...x, amount_cents: 0 }, { projects }), /mayor a cero/);
  assert.match(X.expenseError({ ...x, project_id: 'p3' }, { projects }), /no es de ese cliente/);
  assert.match(X.expenseError({ ...x, client_id: null, project_id: null }, { projects }), /por cuenta del cliente/);
  assert.deepEqual(Object.keys(X.expenseFieldErrors({ ...x, description: '', amount_cents: null, client_id: null, project_id: null }, { projects })), ['description', 'amount', 'client']);
  assert.match(X.expenseError({ ...x, client_id: null, project_id: null, pass_through: false }, { projects }), /re-facturarlo/);
  assert.match(X.expenseError({ ...x, currency: 'USD', fx_rate: null }, { projects }), /tipo de cambio de USD/);
  const rates = [{ currency: 'USD', on_date: '2026-11-01', rate: 1000 }];
  const list = [{ ...x, amount_cents: 100000 }, { ...x, pass_through: false, currency: 'USD', amount_cents: 1000 }, { ...x, currency: 'EUR', amount_cents: 5 }];
  const t = X.expenseTotals(list, 'USD', { rates, base: 'ARS' });
  assert.deepEqual(t.byCurrency.map(g => g.currency), ['ARS', 'USD', 'EUR']);
  assert.equal(t.converted, 1100);           // $ 1.000 → US$ 1 + US$ 10
  assert.equal(t.passThrough, 100);
  assert.equal(t.agency, 1000);
  assert.deepEqual(t.missing, ['EUR']);      // sin cotización de EUR: no se suma en silencio
});

test('docLabel y howToPay: mismo nombre en hoja y recibo; «Cómo pagar» solo con saldo', () => {
  assert.equal(I.docLabel({ number: 49 }), 'Factura interna N.º 0049');
  assert.equal(I.docLabel({ number: null }), 'Proforma');
  const ag = { payment_instructions: ' Titular: X\nAlias: y.z ', payment_link: 'https://pago.example/abc' };
  const inv = { status: 'issued', total_cents: 1000, paid_cents: 0 };
  assert.deepEqual(I.howToPay(inv, ag), { text: 'Titular: X\nAlias: y.z', link: 'https://pago.example/abc' });
  assert.equal(I.howToPay({ ...inv, paid_cents: 1000 }, ag), null, 'cobrada: no se pide pagar');
  assert.equal(I.howToPay({ ...inv, status: 'draft' }, ag), null);
  assert.equal(I.howToPay({ ...inv, status: 'void' }, ag), null);
  assert.deepEqual(I.howToPay(inv, { payment_link: 'http://inseguro.example' }), null, 'solo https');
  assert.equal(I.howToPay(inv, {}), null);
});

test('entidades facturadoras: validación de la ficha y datos del emisor', () => {
  assert.deepEqual(I.entityErrors({ name: 'Norte SRL', cuit: '' }), {});
  assert.deepEqual(I.entityErrors({ name: 'Norte SRL', cuit: '30-71234567-1' }), {});
  assert.ok(I.entityErrors({ name: '  ' }).name);
  assert.ok(I.entityErrors({ name: 'X', cuit: '30-71234567-2' }).cuit, 'dígito verificador inválido');
  const ag = { name: 'Agencia', legal_name: 'Agencia SA', cuit: '30712345671', tax_condition: 'RI', address: 'Calle 1', logo_url: 'x.png' };
  assert.equal(I.issuerOf(ag, null), ag, 'sin entidad: los datos de la agencia');
  const e = I.issuerOf(ag, { name: 'Norte SRL', legal_name: '', cuit: '20123456786', tax_condition: 'MONO', address: 'Av 2', city: 'Rosario' });
  assert.deepEqual([e.name, e.legal_name, e.cuit, e.tax_condition, e.address, e.logo_url], ['Norte SRL', 'Norte SRL', '20123456786', 'MONO', 'Av 2, Rosario', 'x.png']);
});

test('datos del emisor (RG 1415): Ingresos Brutos e inicio de actividades en la ficha, la hoja y el aviso', () => {
  // la ficha de la entidad: opcionales, hasta 40 caracteres y sin fechas futuras
  const ok = { name: 'Norte SRL' };
  assert.deepEqual(I.entityErrors({ ...ok, gross_income: 'Convenio Multilateral 901-123456-7', activity_start: '2019-03-01' }, '2026-11-13'), {});
  assert.deepEqual(I.entityErrors({ ...ok, gross_income: '', activity_start: '' }, '2026-11-13'), {});
  assert.deepEqual(I.entityErrors({ ...ok, gross_income: 'x'.repeat(40), activity_start: '2026-11-13' }, '2026-11-13'), {}, '40 caracteres y hoy entran');
  assert.match(I.entityErrors({ ...ok, gross_income: 'x'.repeat(41) }).gross_income, /40 caracteres/);
  assert.match(I.entityErrors({ ...ok, activity_start: '2026-11-14' }, '2026-11-13').activity_start, /futura/);
  assert.deepEqual(I.entityErrors({ ...ok, activity_start: '2026-11-14' }), {}, 'sin «hoy» no se compara');
  assert.match(I.entityErrors({ ...ok, activity_start: '13/11/2020' }, '2026-11-13').activity_start, /no es válida/);
  assert.match(I.entityErrors({ ...ok, activity_start: '1850-01-01' }, '2026-11-13').activity_start, /no es válida/);
  assert.deepEqual(Object.keys(I.entityErrors({ name: '', cuit: '1', gross_income: 'x'.repeat(41), activity_start: '2999-01-01' }, '2026-11-13')), ['name', 'cuit', 'gross_income', 'activity_start']);

  // el emisor: con entidad son los datos de la entidad, sin heredar los de la agencia
  const ag = { name: 'Agencia', legal_name: 'Agencia SA', cuit: '30712345671', tax_condition: 'RI', address: 'Calle 1', gross_income: '901-111111-1', activity_start: '2015-06-30' };
  assert.deepEqual(I.issuerLines(I.issuerOf(ag, null)), ['Ingresos Brutos: 901-111111-1', 'Inicio de actividades: 30/06/2015']);
  const withData = I.issuerOf(ag, { name: 'Norte SRL', gross_income: 'Exento', activity_start: '2021-08-15' });
  assert.deepEqual([withData.gross_income, withData.activity_start], ['Exento', '2021-08-15']);
  assert.deepEqual(I.issuerLines(withData), ['Ingresos Brutos: Exento', 'Inicio de actividades: 15/08/2021']);
  const bare = I.issuerOf(ag, { name: 'Norte SRL' });
  assert.deepEqual([bare.gross_income, bare.activity_start], ['', ''], 'la entidad sin datos no usa los de la agencia');
  assert.deepEqual(I.issuerLines(bare), []);
  assert.deepEqual(I.issuerLines(I.issuerOf(ag, { name: 'Norte SRL', gross_income: '  ', activity_start: '2021-08-15' })), ['Inicio de actividades: 15/08/2021'], 'solo lo cargado');
  assert.deepEqual(I.issuerLines(null), []);
  assert.equal(I.dmy('2019-03-01'), '01/03/2019'); assert.equal(I.dmy(''), ''); assert.equal(I.dmy(null), '');

  // el aviso de pantalla: solo en una factura fiscal (CAE de producción)
  const d = { kind: 'invoice', status: 'authorized', environment: 'produccion', point_of_sale: 3, cbte_nro: 6, cbte_tipo: 1, cae: '76451234567890', cae_due: '2026-11-22' };
  const real = I.printLayout({ fiscal_type: 'A' }, d), prueba = I.printLayout({ fiscal_type: 'A' }, { ...d, environment: 'homologacion' }), interno = I.printLayout({ fiscal_type: 'A' }, null);
  assert.equal(I.issuerDataWarning(real, {}), 'A la hoja le faltan Ingresos Brutos e inicio de actividades del emisor: cargalos en Configuración → Datos fiscales.');
  assert.equal(I.issuerDataWarning(real, { gross_income: 'Exento' }), 'A la hoja le falta el inicio de actividades del emisor: cargalo en Configuración → Datos fiscales.');
  assert.equal(I.issuerDataWarning(real, { activity_start: '2019-03-01' }, 'Norte SRL'), 'A la hoja le falta Ingresos Brutos del emisor: cargalo en la ficha de la entidad «Norte SRL» (Facturación → Entidades).');
  assert.equal(I.issuerDataWarning(real, bare, 'Norte SRL'), 'A la hoja le faltan Ingresos Brutos e inicio de actividades del emisor: cargalos en la ficha de la entidad «Norte SRL» (Facturación → Entidades).');
  assert.equal(I.issuerDataWarning(real, ag), '', 'con los dos datos no hay aviso');
  assert.equal(I.issuerDataWarning(prueba, {}), '', 'un CAE de homologación no es una factura fiscal');
  assert.equal(I.issuerDataWarning(interno, {}), '', 'un comprobante interno tampoco');
  assert.equal(I.issuerDataWarning(null, {}), '');
});

test('tipo de cambio impreso: 1 unidad de la moneda de la factura en moneda base, sin invertir', async t => {
  // los formateadores de core.js usan el idioma y la moneda base de la agencia: acá, los de una agencia argentina
  const C = await import('../js/core.js'), before = { LOCALE: C.cfg.LOCALE, CURRENCY: C.cfg.CURRENCY };
  Object.assign(C.cfg, { LOCALE: 'es-AR', CURRENCY: 'ARS' }); C.applyLocale();
  t.after(() => { Object.assign(C.cfg, before); C.applyLocale(); });
  const sp = s => s.replace(/\s/g, ' ');   // Intl separa el símbolo con un espacio duro
  const usd = { status: 'issued', currency: 'USD', fx_rate: 1234.5 };
  assert.equal(sp(I.fxLine(usd, 'ARS')), 'Tipo de cambio: 1 USD = $ 1.234,50');
  assert.equal(sp(I.fxLine({ ...usd, fx_rate: '1480' }, 'ARS')), 'Tipo de cambio: 1 USD = $ 1.480,00', 'la base devuelve numeric como texto');
  assert.equal(I.fxLine({ status: 'issued', currency: 'ARS', fx_rate: 1 }, 'ARS'), '', 'en moneda base no hay tipo de cambio');
  assert.equal(I.fxLine({ ...usd, fx_rate: null }, 'ARS'), ''); assert.equal(I.fxLine({ ...usd, fx_rate: 0 }, 'ARS'), '');
  assert.equal(I.fxLine({ ...usd, status: 'draft', fx_rate: 1 }, 'ARS'), '', 'el borrador todavía no tiene la cotización de la emisión');
  assert.equal(sp(I.fxLine({ status: 'paid', currency: 'EUR', fx_rate: 1.0834 }, 'USD')), 'Tipo de cambio: 1 EUR = 1,0834 USD', 'una cotización chica conserva sus decimales');
  assert.equal(I.fxLine(null, 'ARS'), ''); assert.equal(I.fxLine(usd, ''), '');
});
