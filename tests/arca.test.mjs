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
  assert.match(e({ invoice: { ...inv, fiscal_type: 'E' } }), /WSFEX/);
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
