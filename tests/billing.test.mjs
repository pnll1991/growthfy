// node --test tests/  — funciones puras de Facturación y Gastos (js/modules/invoices.js, js/modules/expenses.js).
// Los módulos importan core.js, que lee window/location al cargar: se simula lo mínimo de un navegador en modo demo.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= { APP_CONFIG: {} };
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const I = await import('../js/modules/invoices.js');
const X = await import('../js/modules/expenses.js');
const A = await import('../js/data/agency.js');
const ARCA = await import('../js/data/arca.js');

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
  for (const issuing of [false, true]) {
    const fee = { ...line, project_id: null, period: null };
    assert.deepEqual(Object.keys(I.draftFieldErrors({ ...f, lines: [fee] }, { issuing })), ['l0_project', 'l0_month']);
    assert.match(I.draftError({ ...f, lines: [{ ...fee, project_id: 'p1' }] }, { issuing }), /mes facturado/);
    assert.equal(I.draftError({ ...f, lines: [{ ...fee, kind: 'other' }] }, { issuing }), '');
  }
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

// ---------------------------------------------------------------- Factura E (exportación): configuración, hoja y demo
test('ARCA: punto de venta de exportación opcional, entre 1 y 99998 y distinto del otro', () => {
  const ok = { point_of_sale: '3', environment: 'homologacion' };
  assert.deepEqual(I.arcaConfigErrors({ ...ok, export_point_of_sale: '' }), {});
  assert.deepEqual(I.arcaConfigErrors({ ...ok, export_point_of_sale: null }), {});
  assert.deepEqual(I.arcaConfigErrors({ ...ok, export_point_of_sale: ' 4 ' }), {});
  assert.deepEqual(I.arcaConfigErrors({ ...ok, export_point_of_sale: 99998 }), {});
  for (const bad of ['0', '99999', '4,5', '1e2', '-2', 'abc']) assert.match(I.arcaConfigErrors({ ...ok, export_point_of_sale: bad }).export_point_of_sale, /entre 1 y 99998/, bad);
  assert.match(I.arcaConfigErrors({ ...ok, export_point_of_sale: '3' }).export_point_of_sale, /distinto/);
  assert.deepEqual(Object.keys(I.arcaConfigErrors({ point_of_sale: '', environment: 'homologacion', export_point_of_sale: '0' })), ['point_of_sale', 'export_point_of_sale']);
  // qué punto de venta usa cada factura
  const cfg = { point_of_sale: 3, export_point_of_sale: 4 };
  assert.equal(I.arcaPosFor({ fiscal_type: 'E' }, cfg), 4); assert.equal(I.arcaPosFor({ fiscal_type: 'A' }, cfg), 3);
  assert.equal(I.arcaPosFor({ fiscal_type: 'E' }, { point_of_sale: 3 }), null); assert.equal(I.arcaPosFor({ fiscal_type: 'E' }, null), null);
});

test('hoja impresa: domicilio del cliente en todas las facturas; del exterior, identificación tributaria y país', () => {
  assert.deepEqual(I.clientPrintLines({ tax_condition: 'RI', country: 'AR' }), []);
  assert.deepEqual(I.clientPrintLines({ tax_condition: 'RI', country: 'AR', address: ' Av. Corrientes 1234, CABA ', foreign_tax_id: 'no va' }), ['Av. Corrientes 1234, CABA']);
  assert.deepEqual(I.clientPrintLines({ tax_condition: 'EXTERIOR', country: 'UY', address: 'Rambla 123, Montevideo', foreign_tax_id: '217654320018' }),
    ['Rambla 123, Montevideo', 'Identificación tributaria: 217654320018', 'País: Uruguay']);
  assert.deepEqual(I.clientPrintLines({ tax_condition: 'EXTERIOR', country: 'US' }), ['País: Estados Unidos']);
  assert.deepEqual(I.clientPrintLines({ tax_condition: 'EXTERIOR', country: 'AR' }), []);
  assert.deepEqual(I.clientPrintLines(null), []);
  // Factura E con CAE de producción: comprobante fiscal con letra E, código 19 y el número del punto de venta de exportación
  const inv = { id: 'i', fiscal_type: 'E', status: 'issued', number: 9 };
  const doc = { invoice_id: 'i', kind: 'invoice', status: 'authorized', environment: 'produccion', point_of_sale: 4, cbte_tipo: 19, cbte_nro: 12, cae: '75123456789012', cae_due: '2026-11-23', qr_url: 'https://www.afip.gob.ar/fe/qr/?p=x' };
  const real = I.printLayout(inv, doc);
  assert.equal(real.internal, false); assert.equal(real.arca.name, 'Factura E'); assert.equal(real.arca.code, '19'); assert.equal(real.arca.number, '00004-00000012');
  assert.equal(real.title, 'Factura E N.º 00004-00000012'); assert.equal(real.itemizeTax, true); assert.equal(real.taxNote, '');
  assert.equal(I.printLayout(inv, { ...doc, environment: 'homologacion' }).test, true);
  assert.equal(ARCA.CBTE_NAME[ARCA.CBTE_TIPO.credit_note.E], 'Nota de crédito E');
});

test('demo: emitir la Factura E (tipo 19, punto de venta de exportación) y anularla con nota de crédito (tipo 21)', async () => {
  const { table } = await import('../js/demo/db.js');
  const api = I.demoApi, d = await api.load(), cfg = d.arcaConfigs.find(c => !c.billing_entity_id);
  assert.equal(cfg.point_of_sale, 3); assert.equal(cfg.export_point_of_sale, 4, 'la demo trae el punto de venta de exportación');
  const cl = d.clients.find(c => c.id === 'c3');
  assert.equal(cl.tax_condition, 'EXTERIOR'); assert.ok(cl.address && cl.foreign_tax_id && cl.country === 'UY', 'cliente del exterior con domicilio e identificación');
  const pending = d.invoices.filter(i => i.fiscal_type === 'E' && i.status === 'issued' && !i.cae && !i.fiscal_number);
  assert.equal(pending.length, 1, 'una Factura E emitida en Growthfy y sin CAE');
  const inv = pending[0], docOf = kind => table('arca_document').find(x => x.invoice_id === inv.id && x.kind === kind);
  assert.equal(inv.client_id, 'c3'); assert.equal(inv.tax_cents, 0); assert.equal(inv.issue_date, (await import('../js/demo/db.js')).demoToday());
  const client = table('client'), config = table('arca_config'), saved = { address: cl.address, foreign_tax_id: cl.foreign_tax_id };

  // sin punto de venta de exportación no se empieza (mismo texto que arca_service en la base) y no queda ningún comprobante
  config.update(cfg.id, { export_point_of_sale: null });
  await assert.rejects(api.arca('emit', { invoice_id: inv.id }), e => e.code === '23514' && /Falta el punto de venta de exportación de «.+»: cargalo en Entidades facturadoras → ARCA/.test(e.message));
  assert.ok(!docOf('invoice'));
  config.update(cfg.id, { export_point_of_sale: 4 });

  // sin domicilio o sin identificación tributaria: el intento queda con el error de buildRequest a la vista, sin CAE ni número
  client.update('c3', { address: null });
  let r = await api.arca('emit', { invoice_id: inv.id });
  assert.equal(r.doc.status, 'error'); assert.match(r.doc.message, /necesita el domicilio del cliente/); assert.equal(r.doc.cbte_tipo, 19); assert.equal(r.doc.point_of_sale, 4); assert.equal(r.doc.cbte_nro, null);
  client.update('c3', { address: saved.address, foreign_tax_id: null });
  r = await api.arca('emit', { invoice_id: inv.id });
  assert.equal(r.doc.status, 'error'); assert.match(r.doc.message, /identificación tributaria del cliente en su país/);
  assert.equal(table('invoice').get(inv.id).cae, null);
  assert.equal(I.arcaState(table('invoice').get(inv.id), table('arca_document').rows()).label, 'Error al emitir en ARCA');
  client.update('c3', saved);

  // con todo cargado: CAE simulado de homologación, tipo 19, primer número del punto de venta de exportación
  r = await api.arca('emit', { invoice_id: inv.id });
  assert.equal(r.doc.status, 'authorized'); assert.equal(r.doc.cbte_tipo, 19); assert.equal(r.doc.point_of_sale, 4); assert.equal(r.doc.cbte_nro, 1); assert.equal(r.doc.attempts, 3);
  assert.equal(r.doc.environment, 'homologacion'); assert.match(r.doc.cae, /^\d{14}$/);
  const after = table('invoice').get(inv.id);
  assert.equal(after.fiscal_number, '00004-00000001'); assert.equal(after.cae, r.doc.cae);
  const qr = ARCA.qrDecode(r.doc.qr_url);
  assert.equal(qr.tipoCmp, 19); assert.equal(qr.ptoVta, 4); assert.equal(qr.nroCmp, 1); assert.equal(qr.moneda, 'DOL'); assert.equal(qr.importe, inv.total_cents / 100);
  assert.equal('tipoDocRec' in qr, false, 'cliente del exterior: sin documento del receptor en el QR');
  assert.equal((await api.arca('emit', { invoice_id: inv.id })).doc.cae, r.doc.cae, 'emitir de nuevo devuelve el mismo comprobante');
  assert.equal(I.printLayout(after, r.doc).test, true, 'en la demo el CAE es de homologación: hoja de prueba');
  assert.equal(I.printLayout(after, { ...r.doc, environment: 'produccion' }).title, 'Factura E N.º 00004-00000001');

  // correlativo propio por punto de venta y tipo: una factura A de la misma agencia no usa el punto de venta de exportación
  const a = d.invoices.find(i => i.fiscal_type === 'A' && ['issued', 'paid'].includes(i.status));
  table('invoice').update(a.id, { cae: null, fiscal_number: null, issue_date: inv.issue_date });
  const ra = await api.arca('emit', { invoice_id: a.id });
  assert.equal(ra.doc.status, 'authorized', ra.doc.message); assert.equal(ra.doc.point_of_sale, 3); assert.equal(ra.doc.cbte_tipo, 1); assert.equal(ra.doc.cbte_nro, 1);
  assert.equal(table('invoice').get(a.id).fiscal_number, '00003-00000001');

  // nota de crédito E: tipo 21, mismo punto de venta que la factura, correlativo propio; anula la factura
  await assert.rejects(api.arca('credit_note', { invoice_id: inv.id, reason: '' }), /motivo/);
  const nc = (await api.arca('credit_note', { invoice_id: inv.id, reason: 'Se facturó dos veces' })).doc;
  assert.equal(nc.status, 'authorized'); assert.equal(nc.kind, 'credit_note'); assert.equal(nc.cbte_tipo, 21); assert.equal(nc.point_of_sale, 4); assert.equal(nc.cbte_nro, 1);
  assert.equal(ARCA.qrDecode(nc.qr_url).tipoCmp, 21);
  const voided = table('invoice').get(inv.id);
  assert.equal(voided.status, 'void'); assert.match(voided.notes, /Anulada con la nota de crédito 00004-00000001 \(CAE \d{14}\): Se facturó dos veces/);
  assert.equal(docOf('invoice').status, 'authorized');
});

test('demo: guardar el punto de venta de exportación aplica las mismas reglas que la base', async () => {
  const { table } = await import('../js/demo/db.js');
  const api = I.demoApi, cfg = table('arca_config').find(c => !c.billing_entity_id), before = { ...cfg };
  await assert.rejects(api.saveArcaConfig(cfg.id, { export_point_of_sale: 3 }), /distinto/);
  await assert.rejects(api.saveArcaConfig(cfg.id, { export_point_of_sale: 99999 }), /entre 1 y 99998/);
  await assert.rejects(api.saveArcaConfig(cfg.id, { point_of_sale: 4 }), /distinto/, 'tampoco el otro punto de venta puede pisar al de exportación');
  assert.equal(table('arca_config').get(cfg.id).export_point_of_sale, before.export_point_of_sale, 'un guardado rechazado no cambia nada');
  table('arca_config').update(cfg.id, { last_test_at: '2026-01-01T00:00:00Z', last_test_ok: true, last_test_message: 'ok' });
  let saved = await api.saveArcaConfig(cfg.id, { export_point_of_sale: 7 });
  assert.equal(saved.export_point_of_sale, 7); assert.equal(saved.last_test_at, null, 'cambiar el punto de venta de exportación borra la última prueba');
  assert.ok(saved.credentials_set_at, 'y no toca el certificado');
  saved = await api.saveArcaConfig(cfg.id, { export_point_of_sale: null });
  assert.equal(saved.export_point_of_sale, null);
  const t = await api.arca('test', { config_id: cfg.id });
  assert.doesNotMatch(t.message, /Exportación/);
  await api.saveArcaConfig(cfg.id, { export_point_of_sale: before.export_point_of_sale });
  assert.match((await api.arca('test', { config_id: cfg.id })).message, /Exportación: última Factura E del punto de venta 4/);
});

test('el borrador de la demo conserva el detalle y el gasto ante un error y los libera al eliminar', async t => {
  const { table } = await import('../js/demo/db.js');
  const api = I.demoApi;
  const x = table('expense').insert({ client_id: 'c1', description: 'Diseño', currency: 'ARS', amount_cents: 4000, rebillable: true });
  t.after(() => table('expense').remove(x.id));
  const f = { client_id: 'c1', currency: 'ARS', tax_pct: 21, fiscal_type: 'A', lines: [{ ...I.expenseLine(x), amount_cents: 1 }] };
  const id = await api.saveDraft(f);
  const detail = () => table('invoice_line').list(l => l.invoice_id === id);
  const original = detail();
  assert.equal(table('invoice').get(id).total_cents, 4840);
  assert.equal(original[0].amount_cents, 4000);
  await assert.rejects(api.saveDraft({ ...f, id, currency: 'USD' }, original), /Revisá los gastos/);
  await assert.rejects(api.saveDraft({ ...f, id, lines: [] }, []), /detalle cambió/);
  assert.deepEqual(detail(), original);
  assert.equal(table('expense').get(x.id).invoice_id, id);
  await api.removeDraft(id);
  assert.equal(table('expense').get(x.id).invoice_id, null);
  assert.deepEqual(detail(), []);
});
