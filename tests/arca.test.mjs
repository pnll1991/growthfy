// node --test tests/  — factura electrónica de ARCA: armado de la solicitud, SOAP, respuestas, reintento sin duplicar y QR (js/data/arca.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as R from '../js/data/arca.js';
import * as C from '../supabase/functions/arca/crypto.js';

const issuer = { name: 'Agencia Norte SRL', cuit: '30712345671', tax_condition: 'RI' };
const client = { name: 'Cliente Uno', cuit: '30712345671', tax_condition: 'RI' };
const inv = { fiscal_type: 'A', currency: 'ARS', fx_rate: 1, tax_pct: 21, subtotal_cents: 10000000, tax_cents: 2100000, total_cents: 12100000,
  issue_date: '2026-11-12', due_date: '2026-11-27' };
const lines = [{ kind: 'fee', period: '2026-11-01', amount_cents: 10000000 }];
const base = { invoice: inv, lines, client, issuer, today: '2026-11-12', point_of_sale: 3, cbte_nro: 6 };

test('el módulo de la app y el de la Edge Function son el mismo archivo', () => {
  assert.equal(readFileSync(new URL('../js/data/arca.js', import.meta.url), 'utf8'), readFileSync(new URL('../supabase/functions/arca/arca.js', import.meta.url), 'utf8'));
});

test('Factura A de servicios en pesos: IVA discriminado, período del fee, CUIT del cliente', () => {
  const { cab, det, error } = R.buildRequest(base);
  assert.equal(error, undefined);
  assert.deepEqual(cab, { CantReg: 1, PtoVta: 3, CbteTipo: 1 });
  assert.equal(det.Concepto, 2);
  assert.equal(det.DocTipo, 80); assert.equal(det.DocNro, 30712345671);
  assert.equal(det.CbteDesde, 6); assert.equal(det.CbteHasta, 6);
  assert.equal(det.CbteFch, '20261112');
  assert.deepEqual([det.FchServDesde, det.FchServHasta, det.FchVtoPago], ['20261101', '20261130', '20261127']);
  assert.deepEqual([det.ImpNeto, det.ImpIVA, det.ImpTotal], [100000, 21000, 121000]);
  assert.deepEqual(det.Iva, { AlicIva: [{ Id: 5, BaseImp: 100000, Importe: 21000 }] });
  assert.equal(det.MonId, 'PES'); assert.equal(det.MonCotiz, 1); assert.equal(det.CanMisMonExt, undefined);
  assert.equal(det.CondicionIVAReceptorId, 1);
});

test('Factura B a consumidor final sin CUIT y en dólares', () => {
  const { det, cab } = R.buildRequest({ ...base, invoice: { ...inv, fiscal_type: 'B', currency: 'USD', fx_rate: 1450.5 }, client: { name: 'Juan', tax_condition: 'CF' } });
  assert.equal(cab.CbteTipo, 6);
  assert.deepEqual([det.DocTipo, det.DocNro, det.CondicionIVAReceptorId], [99, 0, 5]);
  assert.deepEqual([det.MonId, det.MonCotiz, det.CanMisMonExt], ['DOL', 1450.5, 'N']);
  assert.equal(R.buildRequest({ ...base, base_currency: 'USD', invoice: { ...inv, fiscal_type: 'B', currency: 'USD', fx_rate: 1 } }).error.includes('moneda base'), true);
});

test('Factura C de monotributista: sin IVA, neto = total; varios meses de fee', () => {
  const { det, cab } = R.buildRequest({ ...base, issuer: { ...issuer, tax_condition: 'MONO' }, invoice: { ...inv, fiscal_type: 'C', tax_pct: 0, subtotal_cents: 5000000, tax_cents: 0, total_cents: 5000000 },
    client: { cuit: '20123456786', tax_condition: 'MONO' }, lines: [{ period: '2026-10-01' }, { period: '2026-11-01' }, { period: null }] });
  assert.equal(cab.CbteTipo, 11);
  assert.deepEqual([det.ImpNeto, det.ImpIVA, det.ImpTotal, det.Iva], [50000, 0, 50000, undefined]);
  assert.deepEqual([det.FchServDesde, det.FchServHasta, det.CondicionIVAReceptorId], ['20261001', '20261130', 6]);
});

test('nota de crédito: tipo 3 y comprobante asociado', () => {
  const { det, cab } = R.buildRequest({ ...base, kind: 'credit_note', today: '2026-11-14', original: { cbte_tipo: 1, point_of_sale: 3, cbte_nro: 5, cbte_fch: '2026-11-12' } });
  assert.equal(cab.CbteTipo, 3);
  assert.equal(det.CbteFch, '20261114');
  assert.deepEqual(det.CbtesAsoc, { CbteAsoc: [{ Tipo: 1, PtoVta: 3, Nro: 5, Cuit: '30712345671', CbteFch: '20261112' }] });
  assert.match(R.buildRequest({ ...base, kind: 'credit_note' }).error, /no tiene CAE/);
});

test('validaciones antes de llamar a ARCA (mismos textos en la demo y en la Edge Function)', () => {
  const e = over => R.buildRequest({ ...base, ...over }).error;
  assert.match(e({ invoice: { ...inv, fiscal_type: 'E' } }), /clientes del exterior/, 'la Factura E se arma con las reglas de exportación');
  assert.match(e({ invoice: { ...inv, fiscal_type: 'none' } }), /Sin comprobante fiscal/);
  assert.match(e({ invoice: { ...inv, number: null, external_number: 'A-0001-00000123' } }), /importada de otro sistema/);
  assert.match(e({ client: { tax_condition: 'RI' } }), /necesita el CUIT del cliente/);
  assert.match(e({ client: { cuit: '20123456786', tax_condition: 'MONO' } }), /solo para clientes responsables inscriptos/);
  assert.match(e({ issuer: { ...issuer, cuit: '30712345670' } }), /Falta el CUIT/);
  assert.match(e({ issuer: { ...issuer, tax_condition: 'MONO' } }), /emite Factura C/);
  assert.match(e({ invoice: { ...inv, fiscal_type: 'C' } }), /no C/);
  assert.match(e({ invoice: { ...inv, issue_date: '2026-10-20' } }), /hasta 10 días/);
  assert.match(e({ invoice: { ...inv, tax_pct: 19 } }), /alícuota/);
  assert.match(e({ invoice: { ...inv, currency: 'JPY' } }), /moneda JPY/);
  assert.match(e({ invoice: { ...inv, total_cents: 1 } }), /no cierran/);
  assert.equal(e({ invoice: { ...inv, due_date: '2026-11-01' } }), undefined);
  assert.equal(R.buildRequest({ ...base, invoice: { ...inv, due_date: '2026-11-01' } }).det.FchVtoPago, '20261112');   // nunca antes de la fecha del comprobante
});

test('XML de WSFEv1: listas repetidas, escape y sobre', () => {
  const { cab, det } = R.buildRequest(base);
  const xml = R.caeRequestXml({ token: 'T<1>', sign: 'S&', cuit: '30712345671' }, cab, det);
  assert.match(xml, /<ar:FECAESolicitar><ar:Auth><ar:Token>T&lt;1&gt;<\/ar:Token><ar:Sign>S&amp;<\/ar:Sign><ar:Cuit>30712345671<\/ar:Cuit><\/ar:Auth><ar:FeCAEReq>/);
  assert.match(xml, /<ar:Iva><ar:AlicIva><ar:Id>5<\/ar:Id><ar:BaseImp>100000<\/ar:BaseImp><ar:Importe>21000<\/ar:Importe><\/ar:AlicIva><\/ar:Iva>/);
  assert.match(R.toXml({ A: [{ x: 1 }, { x: 2 }] }), /^<ar:A><ar:x>1<\/ar:x><\/ar:A><ar:A><ar:x>2<\/ar:x><\/ar:A>$/);
  assert.match(R.lastXml({ token: 't', sign: 's', cuit: 1 }, 3, 1), /<ar:PtoVta>3<\/ar:PtoVta><ar:CbteTipo>1<\/ar:CbteTipo>/);
  assert.match(R.traXml('wsfe', Date.UTC(2026, 10, 12, 13, 0, 0)), /<generationTime>2026-11-12T09:50:00-03:00<\/generationTime><expirationTime>2026-11-12T10:10:00-03:00<\/expirationTime><\/header><service>wsfe<\/service>/);
});

const CAE_OK = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>
<FECAESolicitarResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FECAESolicitarResult><FeCabResp><Cuit>30712345671</Cuit><PtoVta>3</PtoVta><CbteTipo>1</CbteTipo>
<FchProceso>20261112101500</FchProceso><CantReg>1</CantReg><Resultado>A</Resultado><Reproceso>N</Reproceso></FeCabResp><FeDetResp><FECAEDetResponse>
<Concepto>2</Concepto><DocTipo>80</DocTipo><DocNro>30712345671</DocNro><CbteDesde>6</CbteDesde><CbteHasta>6</CbteHasta><CbteFch>20261112</CbteFch>
<Resultado>A</Resultado><Observaciones><Obs><Code>10217</Code><Msg>Observación &amp; aviso</Msg></Obs></Observaciones><CAE>76451234567890</CAE><CAEFchVto>20261122</CAEFchVto>
</FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse></soap:Body></soap:Envelope>`;
const CAE_R = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><FECAESolicitarResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FECAESolicitarResult>
<FeCabResp><Resultado>R</Resultado></FeCabResp><FeDetResp><FECAEDetResponse><CbteDesde>6</CbteDesde><CbteFch>20261112</CbteFch><Resultado>R</Resultado><CAE></CAE><CAEFchVto></CAEFchVto>
<Observaciones><Obs><Code>10016</Code><Msg>El numero o fecha del comprobante no se corresponde con el proximo a autorizar.</Msg></Obs></Observaciones></FECAEDetResponse></FeDetResp>
<Errors><Err><Code>10242</Code><Msg>El punto de venta no esta habilitado</Msg></Err></Errors></FECAESolicitarResult></FECAESolicitarResponse></soap:Body></soap:Envelope>`;

test('respuestas de ARCA: autorizada, rechazada, último número, consulta y WSAA', () => {
  const ok = R.parseCae(CAE_OK);
  assert.deepEqual([ok.result, ok.cae, ok.cae_due, ok.cbte_nro, ok.cbte_fch], ['A', '76451234567890', '2026-11-22', 6, '2026-11-12']);
  assert.deepEqual(ok.observations, [{ code: 10217, msg: 'Observación & aviso' }]);
  assert.equal(R.resultMessage(ok), 'Autorizada por ARCA con observaciones.');
  const bad = R.parseCae(CAE_R);
  assert.deepEqual([bad.result, bad.cae, bad.cae_due], ['R', null, null]);
  assert.equal(bad.errors[0].code, 10242);
  assert.match(R.resultMessage(bad), /^ARCA rechazó el comprobante: 10242 — El punto de venta no esta habilitado · 10016 — .*Revisá que el punto de venta exista/);
  assert.equal(R.parseLast('<x:FECompUltimoAutorizadoResult><PtoVta>3</PtoVta><CbteTipo>1</CbteTipo><CbteNro>41</CbteNro></x:FECompUltimoAutorizadoResult>').nro, 41);
  const q = R.parseQuery('<FECompConsultarResult><ResultGet><DocTipo>80</DocTipo><DocNro>30712345671</DocNro><CbteFch>20261112</CbteFch><ImpTotal>121000</ImpTotal>'
    + '<Resultado>A</Resultado><CodAutorizacion>76451234567890</CodAutorizacion><FchVto>20261122</FchVto></ResultGet></FECompConsultarResult>');
  assert.deepEqual([q.found, q.cae, q.cae_due, q.total], [true, '76451234567890', '2026-11-22', 121000]);
  assert.equal(R.parseQuery('<Errors><Err><Code>602</Code><Msg>No existen datos en nuestros registros</Msg></Err></Errors>').found, false);
  const login = R.parseLogin('<loginCmsReturn>&lt;?xml version="1.0"?&gt;&lt;loginTicketResponse&gt;&lt;header&gt;&lt;expirationTime&gt;2026-11-12T22:00:00.000-03:00&lt;/expirationTime&gt;&lt;/header&gt;'
    + '&lt;credentials&gt;&lt;token&gt;PD94&lt;/token&gt;&lt;sign&gt;abc=&lt;/sign&gt;&lt;/credentials&gt;&lt;/loginTicketResponse&gt;</loginCmsReturn>');
  assert.deepEqual(login, { token: 'PD94', sign: 'abc=', expires_at: '2026-11-13T01:00:00.000Z' });
  const fault = R.parseLogin('<soapenv:Fault><faultcode>ns1:coe.alreadyAuthenticated</faultcode><faultstring>El CEE ya posee un TA valido para el acceso al WSN solicitado</faultstring></soapenv:Fault>');
  assert.match(fault.error, /TA valido/);
  assert.match(R.hintFor(fault.error), /12 horas/);
});

test('reintento sin duplicar: si el número pedido ya está autorizado, se consulta antes de pedir otro', () => {
  assert.deepEqual(R.planNumber(5, null), { action: 'request', nro: 6 });
  assert.deepEqual(R.planNumber(5, 6), { action: 'request', nro: 6 });       // no llegó a ARCA: se pide el mismo
  assert.deepEqual(R.planNumber(6, 6), { action: 'query', nro: 6 });         // llegó (o lo usó otro): consultar
  assert.deepEqual(R.planNumber(9, 6), { action: 'query', nro: 6 });
  const { det } = R.buildRequest(base);
  const q = { found: true, doc_tipo: 80, doc_nro: 30712345671, cbte_fch: '2026-11-12', total: 121000 };
  assert.equal(R.sameDocument(q, det), true);
  assert.equal(R.sameDocument({ ...q, total: 120000 }, det), false);
  assert.equal(R.sameDocument({ ...q, doc_nro: 20123456786 }, det), false);
  assert.equal(R.sameDocument({ found: false }, det), false);
});

test('QR de ARCA (RG 4892): JSON en base64 dentro de la URL', () => {
  const p = R.qrPayload({ date: '2026-11-12', cuit: '30712345671', point_of_sale: 3, cbte_tipo: 1, cbte_nro: 6, total_cents: 12100000, moneda: 'PES', ctz: 1,
    doc_tipo: 80, doc_nro: 30712345671, cae: '76451234567890' });
  assert.deepEqual(p, { ver: 1, fecha: '2026-11-12', cuit: 30712345671, ptoVta: 3, tipoCmp: 1, nroCmp: 6, importe: 121000, moneda: 'PES', ctz: 1,
    tipoDocRec: 80, nroDocRec: 30712345671, tipoCodAut: 'E', codAut: 76451234567890 });
  const url = R.qrUrl(p);
  assert.ok(url.startsWith('https://www.afip.gob.ar/fe/qr/?p=eyJ2ZXIiOjEs'));
  assert.deepEqual(R.qrDecode(url), p);
  const cf = R.qrPayload({ date: '2026-11-12', cuit: '30712345671', point_of_sale: 3, cbte_tipo: 6, cbte_nro: 1, total_cents: 100, moneda: 'PES', ctz: 1, doc_tipo: 99, doc_nro: 0, cae: '1' });
  assert.equal('tipoDocRec' in cf, false);
  assert.equal(R.fiscalNumber(3, 6), '00003-00000006');
});

test('credenciales cifradas con AES-GCM (la base nunca guarda el certificado en claro)', async () => {
  const key = C.randomKey();
  const enc = await C.encrypt('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', key);
  assert.match(enc, /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  assert.equal(enc.includes('PRIVATE'), false);
  assert.equal(await C.decrypt(enc, key), '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----');
  await assert.rejects(C.decrypt(enc, C.randomKey()));
  await assert.rejects(C.encrypt('x', 'corta'), /ARCA_SECRET_KEY/);
});

// ---------------------------------------------------------------- Facturación (js/modules/invoices.js)
globalThis.window ??= { APP_CONFIG: {} };
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const I = await import('../js/modules/invoices.js');

test('estado fiscal en ARCA de una factura', () => {
  const inv = { id: 'i1', status: 'issued', fiscal_type: 'A', cae: null };
  const doc = (o = {}) => ({ invoice_id: 'i1', kind: 'invoice', status: 'authorized', environment: 'produccion', point_of_sale: 3, cbte_nro: 6, cbte_tipo: 1, cae: '76451234567890', ...o });
  assert.equal(I.arcaState({ ...inv, status: 'draft' }, []).key, 'na');
  assert.equal(I.arcaState({ ...inv, fiscal_type: 'none' }, []).key, 'na');
  assert.equal(I.arcaState(inv, []).label, 'Sin emitir en ARCA');
  assert.equal(I.arcaState({ ...inv, cae: '12345678901234' }, []).key, 'manual');
  assert.equal(I.arcaState(inv, [doc()]).label, 'Emitida en ARCA');
  assert.equal(I.arcaState(inv, [doc({ environment: 'homologacion' })]).label, 'Emitida en ARCA (prueba)');
  assert.equal(I.arcaState(inv, [doc({ status: 'rejected' })]).label, 'Rechazada por ARCA');
  assert.equal(I.arcaState(inv, [doc({ status: 'error', cbte_nro: 7 })]).label, 'Sin confirmar en ARCA');
  assert.equal(I.arcaState(inv, [doc({ status: 'error', cbte_nro: null })]).label, 'Error al emitir en ARCA');
  assert.equal(I.arcaState(inv, [doc({ invoice_id: 'otra' })]).key, 'none');
  // la nota de crédito: solo la exige un CAE de producción
  assert.equal(I.needsCreditNote(I.arcaState(inv, [doc()])), true);
  assert.equal(I.needsCreditNote(I.arcaState(inv, [doc({ environment: 'homologacion' })])), false);
  assert.equal(I.needsCreditNote(I.arcaState(inv, [doc(), doc({ kind: 'credit_note' })])), false);
  assert.equal(I.needsCreditNote(I.arcaState(inv, [doc({ status: 'rejected' })])), false);
});

test('hoja impresa: con CAE de producción es la factura; con CAE de prueba o sin CAE, comprobante interno', () => {
  const inv = { fiscal_type: 'A' };
  const d = { kind: 'invoice', status: 'authorized', environment: 'produccion', point_of_sale: 3, cbte_nro: 6, cbte_tipo: 1, cae: '76451234567890', cae_due: '2026-11-22', qr_url: 'https://www.afip.gob.ar/fe/qr/?p=e30=' };
  const real = I.printLayout(inv, d);
  assert.deepEqual([real.internal, real.test, real.title, real.arca.code, real.arca.number], [false, false, 'Factura A N.º 00003-00000006', '01', '00003-00000006']);
  const test = I.printLayout(inv, { ...d, environment: 'homologacion' });
  assert.equal(test.internal, true); assert.match(test.title, /HOMOLOGACIÓN/); assert.equal(test.arca.cae, '76451234567890');
  const none = I.printLayout(inv, null);
  assert.equal(none.internal, true); assert.equal(none.arca, null); assert.match(none.title, /COMPROBANTE INTERNO/);
  assert.equal(I.printLayout(inv, { ...d, status: 'rejected' }).internal, true);
});

test('QR en SVG desde la matriz y configuración por emisor', () => {
  const fake = { getModuleCount: () => 2, isDark: (r, c) => r === c };
  const svg = I.qrSvg(fake);
  assert.match(svg, /viewBox="0 0 10 10"/);
  assert.match(svg, /d="M4 4h1v1h-1zM5 5h1v1h-1z"/);
  assert.deepEqual(I.arcaConfigErrors({ point_of_sale: '3', environment: 'homologacion' }), {});
  assert.match(I.arcaConfigErrors({ point_of_sale: '0', environment: 'homologacion' }).point_of_sale, /entre 1 y 99998/);
  assert.match(I.arcaConfigErrors({ point_of_sale: '2,5', environment: 'produccion' }).point_of_sale, /entre 1 y 99998/);
  assert.equal(I.arcaConfigErrors({ point_of_sale: '99998', environment: 'x' }).environment, 'Elegí el ambiente.');
});

// ---------------------------------------------------------------- Factura E (WSFEXv1)
const xClient = { name: 'Acme', legal_name: 'Acme Inc.', tax_condition: 'EXTERIOR', country: 'US', address: '350 Fifth Ave, New York, NY', foreign_tax_id: '12-3456789' };
const xInv = { fiscal_type: 'E', currency: 'USD', fx_rate: 1467, tax_pct: 0, subtotal_cents: 150000, tax_cents: 0, total_cents: 150000, issue_date: '2026-11-12', due_date: '2026-11-27' };
const xLines = [{ description: 'Fee de noviembre', quantity: 1, unit_cents: 120000, amount_cents: 120000 }, { description: 'Horas extra', quantity: 2.5, unit_cents: 12000, amount_cents: 30000 }];
const xBase = { invoice: xInv, lines: xLines, client: xClient, issuer, today: '2026-11-12', point_of_sale: 7, cbte_nro: 12 };

test('Factura E de servicios: el comprobante de WSFEX en el orden del WSDL', () => {
  const { cab, det, summary, error } = R.buildRequest(xBase);
  assert.equal(error, undefined);
  assert.deepEqual(cab, { PtoVta: 7, CbteTipo: 19, export: true });
  assert.deepEqual(Object.keys(det), ['Id', 'Fecha_cbte', 'Cbte_Tipo', 'Punto_vta', 'Cbte_nro', 'Tipo_expo', 'Permiso_existente', 'Dst_cmp', 'Cliente', 'Domicilio_cliente', 'Id_impositivo',
    'Moneda_Id', 'Moneda_ctz', 'Imp_total', 'Forma_pago', 'Idioma_cbte', 'Items', 'Fecha_pago'], 'el servicio de ARCA lee los campos en este orden');
  assert.deepEqual({ ...det, Items: null }, { Id: 190000700000012, Fecha_cbte: '20261112', Cbte_Tipo: 19, Punto_vta: 7, Cbte_nro: 12, Tipo_expo: 2, Permiso_existente: '', Dst_cmp: 212, Cliente: 'Acme Inc.',
    Domicilio_cliente: '350 Fifth Ave, New York, NY', Id_impositivo: '12-3456789', Moneda_Id: 'DOL', Moneda_ctz: 1467, Imp_total: 1500, Forma_pago: 'Transferencia. Vence 27/11/2026', Idioma_cbte: 1, Items: null,
    Fecha_pago: '20261127' });
  assert.deepEqual(det.Items.Item, [
    { Pro_codigo: '1', Pro_ds: 'Fee de noviembre', Pro_qty: 1, Pro_umed: 7, Pro_precio_uni: 1200, Pro_bonificacion: 0, Pro_total_item: 1200 },
    { Pro_codigo: '2', Pro_ds: 'Horas extra', Pro_qty: 2.5, Pro_umed: 7, Pro_precio_uni: 120, Pro_bonificacion: 0, Pro_total_item: 300 }]);
  assert.deepEqual(summary, { tipo: 19, date: '2026-11-12', total_cents: 150000, doc_tipo: null, doc_nro: null, moneda: 'DOL', ctz: 1467, country: 'ESTADOS UNIDOS', country_code: 212 });
  assert.ok(Number.isSafeInteger(R.exportRequestId(21, 99998, 99999999)) && String(R.exportRequestId(21, 99998, 99999999)).length === 15, 'el Id entra en los 15 dígitos de ARCA');
  assert.equal(R.buildExportRequest(xBase).det.Id, det.Id, 'un reintento del mismo comprobante repite el Id');
  assert.notEqual(R.buildRequest({ ...xBase, cbte_nro: 13 }).det.Id, det.Id);
  // el XML respeta el orden y escapa el texto
  const xml = R.fexAuthorizeXml({ token: 'T', sign: 'S', cuit: '30712345671' }, { ...det, Cliente: 'Acme & Sons <Inc>' });
  assert.match(xml, /xmlns:ar="http:\/\/ar\.gov\.afip\.dif\.fexv1\/"/);
  assert.match(xml, /<ar:FEXAuthorize><ar:Auth><ar:Token>T<\/ar:Token><ar:Sign>S<\/ar:Sign><ar:Cuit>30712345671<\/ar:Cuit><\/ar:Auth><ar:Cmp><ar:Id>190000700000012<\/ar:Id><ar:Fecha_cbte>20261112<\/ar:Fecha_cbte>/);
  assert.match(xml, /<ar:Permiso_existente><\/ar:Permiso_existente><ar:Dst_cmp>212<\/ar:Dst_cmp><ar:Cliente>Acme &amp; Sons &lt;Inc&gt;<\/ar:Cliente>/);
  assert.match(xml, /<ar:Items><ar:Item><ar:Pro_codigo>1<\/ar:Pro_codigo>.*<\/ar:Item><ar:Item>.*<\/ar:Item><\/ar:Items><ar:Fecha_pago>20261127<\/ar:Fecha_pago><\/ar:Cmp><\/ar:FEXAuthorize>/);
  assert.equal(R.fexAction('FEXAuthorize'), 'http://ar.gov.afip.dif.fexv1/FEXAuthorize');
  assert.match(R.fexLastXml({ token: 'T', sign: 'S', cuit: 1 }, 7, 19), /<ar:Auth><ar:Token>T<\/ar:Token><ar:Sign>S<\/ar:Sign><ar:Cuit>1<\/ar:Cuit><ar:Pto_venta>7<\/ar:Pto_venta><ar:Cbte_Tipo>19<\/ar:Cbte_Tipo><\/ar:Auth>/, 'en FEXGetLast_CMP el punto de venta va dentro de Auth');
  assert.match(R.fexQueryXml({ token: 'T', sign: 'S', cuit: 1 }, 7, 19, 12), /<ar:Cmp><ar:Cbte_tipo>19<\/ar:Cbte_tipo><ar:Punto_vta>7<\/ar:Punto_vta><ar:Cbte_nro>12<\/ar:Cbte_nro><\/ar:Cmp>/);
  assert.equal(R.ENDPOINTS.produccion.wsfex, 'https://servicios1.afip.gov.ar/wsfexv1/service.asmx');
});

test('Factura E: líneas que no cierran, bonificaciones, pesos y sin líneas', () => {
  const odd = R.buildRequest({ ...xBase, lines: [{ description: 'Pack', quantity: 3, unit_cents: 33333, amount_cents: 160000 }, { description: 'Descuento', quantity: 1, unit_cents: -10000, amount_cents: -10000 }] });
  assert.deepEqual(odd.det.Items.Item, [{ Pro_codigo: '1', Pro_ds: 'Pack', Pro_qty: 1, Pro_umed: 7, Pro_precio_uni: 1600, Pro_bonificacion: 0, Pro_total_item: 1600 },
    { Pro_codigo: '2', Pro_ds: 'Descuento', Pro_umed: 99, Pro_total_item: -100 }], 'una línea que no es cantidad × precio va como 1 × importe; una negativa, como bonificación');
  assert.deepEqual(R.buildRequest({ ...xBase, lines: [] }).det.Items.Item, [{ Pro_codigo: '1', Pro_ds: 'Servicios', Pro_qty: 1, Pro_umed: 7, Pro_precio_uni: 1500, Pro_bonificacion: 0, Pro_total_item: 1500 }]);
  const pes = R.buildRequest({ ...xBase, invoice: { ...xInv, currency: 'ARS', fx_rate: 1 } });
  assert.deepEqual([pes.det.Moneda_Id, pes.det.Moneda_ctz], ['PES', 1]);
  assert.equal(R.buildRequest({ ...xBase, invoice: { ...xInv, due_date: '2026-11-01' } }).det.Fecha_pago, '20261112', 'la fecha de pago nunca es anterior a la del comprobante');
  // un monotributista también emite Factura E
  assert.equal(R.buildRequest({ ...xBase, issuer: { ...issuer, tax_condition: 'MONO' } }).error, undefined);
});

test('Factura E: validaciones antes de llamar a ARCA', () => {
  const e = over => R.buildRequest({ ...xBase, ...over }).error;
  assert.match(e({ point_of_sale: null }), /punto de venta de exportación/);
  assert.match(e({ client: { ...xClient, country: 'AR' } }), /clientes del exterior/);
  assert.match(e({ client: { ...xClient, country: 'ZZ' } }), /código de ARCA del país ZZ/);
  assert.match(e({ client: { ...xClient, address: ' ' } }), /domicilio del cliente/);
  assert.match(e({ client: { ...xClient, foreign_tax_id: null } }), /identificación tributaria/);
  assert.match(e({ client: { ...xClient, foreign_tax_id: 'X'.repeat(21) } }), /hasta 20 caracteres/);
  assert.match(e({ invoice: { ...xInv, tax_cents: 31500, total_cents: 181500 } }), /no lleva IVA/);
  assert.match(e({ invoice: { ...xInv, fx_rate: null } }), /tipo de cambio de USD/);
  assert.match(e({ base_currency: 'USD' }), /moneda base de la agencia tiene que ser pesos/);
  assert.match(e({ invoice: { ...xInv, issue_date: '2026-11-06' } }), /hasta 5 días antes o después/);
  assert.equal(e({ invoice: { ...xInv, issue_date: '2026-11-07' } }), undefined);
  assert.match(R.buildRequest({ ...xBase, today: '2026-11-28', invoice: { ...xInv, issue_date: '2026-12-01', due_date: '2026-12-15' } }).error, /mes posterior al actual/);
  assert.match(e({ lines: [{ description: 'x', quantity: 1, unit_cents: 100, amount_cents: 100 }] }), /no cierran/);
  assert.match(e({ issuer: { ...issuer, cuit: '1' } }), /Falta el CUIT/);
  for (const [iso, [code, name]] of Object.entries(R.EXPORT_COUNTRIES)) assert.ok(/^[A-Z]{2}$/.test(iso) && iso !== 'AR' && Number.isInteger(code) && code >= 100 && code < 1000 && name, iso);
  assert.equal(new Set(Object.values(R.EXPORT_COUNTRIES).map(c => c[0])).size, Object.keys(R.EXPORT_COUNTRIES).length, 'ningún código repetido');
});

test('nota de crédito E: tipo 21 con la factura asociada, sin fecha ni forma de pago', () => {
  const nc = R.buildRequest({ ...xBase, kind: 'credit_note', today: '2026-11-14', cbte_nro: 3, original: { cbte_tipo: 19, point_of_sale: 7, cbte_nro: 12, cbte_fch: '2026-11-12' } });
  assert.equal(nc.error, undefined);
  assert.deepEqual([nc.cab.CbteTipo, nc.det.Fecha_cbte, nc.det.Moneda_ctz, nc.det.Dst_cmp], [21, '20261114', 1467, 212], 'misma cotización y país que la factura');
  assert.deepEqual(nc.det.Cmps_asoc, { Cmp_asoc: [{ Cbte_tipo: 19, Cbte_punto_vta: 7, Cbte_nro: 12, Cbte_cuit: '30712345671' }] });
  assert.ok(!('Fecha_pago' in nc.det) && !('Forma_pago' in nc.det));
  const k = Object.keys(nc.det);
  assert.ok(k.indexOf('Imp_total') < k.indexOf('Cmps_asoc') && k.indexOf('Cmps_asoc') < k.indexOf('Idioma_cbte') && k.indexOf('Idioma_cbte') < k.indexOf('Items'));
  assert.match(R.buildRequest({ ...xBase, kind: 'credit_note', original: null }).error, /no tiene CAE de ARCA/);
});

test('respuestas de WSFEX (con la forma real que devuelve ARCA)', () => {
  const wrap = (m, inner) => `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${m}Response xmlns="http://ar.gov.afip.dif.fexv1/"><${m}Result>${inner}</${m}Result></${m}Response></soap:Body></soap:Envelope>`;
  const ev = '<FEXEvents><EventCode>103</EventCode><EventMsg>IMPORTANTE: Por motivos de mantenimiento…</EventMsg></FEXEvents>';
  // tal cual respondió homologación a un ticket inventado (2026-11-13)
  const denied = wrap('FEXGetLast_CMP', '<FEXErr><ErrCode>1000</ErrCode><ErrMsg>Usuario no autorizado a realizar esta operacion. ValidacionDeToken: Error al verificar hash</ErrMsg></FEXErr>' + ev);
  assert.deepEqual(R.parseFexLast(denied), { nro: 0, errors: [{ code: 1000, msg: 'Usuario no autorizado a realizar esta operacion. ValidacionDeToken: Error al verificar hash' }], fault: null });
  assert.deepEqual(R.parseFexLast(wrap('FEXGetLast_CMP', '<FEXResult_LastCMP><Cbte_nro>11</Cbte_nro><Cbte_fecha>20261110</Cbte_fecha></FEXResult_LastCMP><FEXErr><ErrCode>0</ErrCode><ErrMsg>OK</ErrMsg></FEXErr>' + ev)),
    { nro: 11, errors: [], fault: null }, 'ErrCode 0 no es un error, y un evento de mantenimiento tampoco');
  const ok = R.parseFexAuthorize(wrap('FEXAuthorize', '<FEXResultAuth><Id>190000700000012</Id><Cuit>30712345671</Cuit><Cbte_tipo>19</Cbte_tipo><Punto_vta>7</Punto_vta><Cbte_nro>12</Cbte_nro><Cae>76451234567890</Cae>'
    + '<Fch_venc_Cae>20261122</Fch_venc_Cae><Fch_cbte>20261112</Fch_cbte><Resultado>A</Resultado><Reproceso>S</Reproceso><Motivos_Obs></Motivos_Obs></FEXResultAuth><FEXErr><ErrCode>0</ErrCode><ErrMsg>OK</ErrMsg></FEXErr>' + ev));
  assert.deepEqual(ok, { result: 'A', cae: '76451234567890', cae_due: '2026-11-22', cbte_nro: 12, cbte_fch: '2026-11-12', reprocess: true, errors: [], observations: [], events: [], fault: null });
  assert.equal(R.resultMessage(ok), 'Autorizada por ARCA.');
  const bad = R.parseFexAuthorize(wrap('FEXAuthorize', '<FEXErr><ErrCode>1660</ErrCode><ErrMsg>Campo Domicilio_cliente Obligatorio</ErrMsg></FEXErr>' + ev));
  assert.deepEqual([bad.result, bad.cae, bad.errors], [null, null, [{ code: 1660, msg: 'Campo Domicilio_cliente Obligatorio' }]]);
  assert.equal(R.resultMessage(bad), 'ARCA rechazó el comprobante: 1660 — Campo Domicilio_cliente Obligatorio');
  const q = R.parseFexQuery(wrap('FEXGetCMP', '<FEXResultGet><Id>190000700000012</Id><Fecha_cbte>20261112</Fecha_cbte><Cbte_tipo>19</Cbte_tipo><Punto_vta>7</Punto_vta><Cbte_nro>12</Cbte_nro><Imp_total>1500.00</Imp_total>'
    + '<Fch_venc_Cae>20261122</Fch_venc_Cae><Cae>76451234567890</Cae><Resultado>A</Resultado></FEXResultGet><FEXErr><ErrCode>0</ErrCode><ErrMsg>OK</ErrMsg></FEXErr>'));
  assert.deepEqual(q, { found: true, id: 190000700000012, cae: '76451234567890', cae_due: '2026-11-22', total: 1500, cbte_fch: '2026-11-12', result: 'A', errors: [] });
  const det = R.buildRequest(xBase).det;
  assert.equal(R.sameExportDocument(q, det), true, 'es nuestro: mismo Id y total');
  assert.equal(R.sameExportDocument({ ...q, id: 5 }, det), false, 'otro sistema usó ese número');
  assert.equal(R.sameExportDocument({ ...q, total: 1499 }, det), false);
  assert.equal(R.sameExportDocument(R.parseFexQuery(denied), det), false);
  const c = R.parseFexCountries(wrap('FEXGetPARAM_DST_pais', '<FEXResultGet><ClsFEXResponse_DST_pais><DST_Codigo>212</DST_Codigo><DST_Ds>ESTADOS UNIDOS</DST_Ds></ClsFEXResponse_DST_pais>'
    + '<ClsFEXResponse_DST_pais><DST_Codigo>438</DST_Codigo><DST_Ds>ALEMANIA,REP.FED.</DST_Ds></ClsFEXResponse_DST_pais></FEXResultGet><FEXErr><ErrCode>0</ErrCode><ErrMsg>OK</ErrMsg></FEXErr>'));
  assert.deepEqual([...c.countries], [[212, 'ESTADOS UNIDOS'], [438, 'ALEMANIA,REP.FED.']]);
  assert.ok(R.sameCountry(R.EXPORT_COUNTRIES.US[1], c.countries.get(212)) && R.sameCountry('República Dominicana', 'REPUBLICA  DOMINICANA') && R.sameCountry(R.EXPORT_COUNTRIES.DE[1], 'Alemania, Rep. Fed.'));
  assert.ok(!R.sameCountry('ESTADOS UNIDOS', 'URUGUAY') && !R.sameCountry('ESTADOS UNIDOS', '') && !R.sameCountry('', ''));
  assert.deepEqual(R.parseFexDummy(wrap('FEXDummy', '<AppServer>OK</AppServer><DbServer>OK</DbServer><AuthServer>OK</AuthServer>')), { app: 'OK', db: 'OK', auth: 'OK', fault: null });
});

test('QR de una Factura E: sin documento del receptor', () => {
  const s = R.buildRequest(xBase).summary;
  const p = R.qrPayload({ ...s, cuit: issuer.cuit, point_of_sale: 7, cbte_tipo: 19, cbte_nro: 12, cae: '76451234567890' });
  assert.deepEqual(p, { ver: 1, fecha: '2026-11-12', cuit: 30712345671, ptoVta: 7, tipoCmp: 19, nroCmp: 12, importe: 1500, moneda: 'DOL', ctz: 1467, tipoCodAut: 'E', codAut: 76451234567890 });
  assert.deepEqual(R.qrDecode(R.qrUrl(p)), p);
});
