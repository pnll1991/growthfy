// Factura electrónica de ARCA (ex AFIP): funciones puras, sin red ni dependencias. Ver docs/ARCA.md.
//
// ESTE ARCHIVO EXISTE EN DOS LUGARES IDÉNTICOS: js/data/arca.js (la app y la demo) y supabase/functions/arca/arca.js (la Edge Function).
// tests/arca.test.mjs verifica que sean iguales: si cambiás uno, copialo al otro.
//
// Contenido: armado de la solicitud de WSFEv1 (FECAESolicitar) desde una factura de Growthfy, los sobres SOAP de WSAA y WSFEv1, la lectura
// de las respuestas, la regla de reintento sin duplicar comprobantes y los datos del QR (RG 4892).

export const ENDPOINTS = {
  homologacion: { wsaa: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx' },
  produccion: { wsaa: 'https://wsaa.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx' },
};
/** Tipo de comprobante de ARCA (tabla FEParamGetTiposCbte). */
export const CBTE_TIPO = { invoice: { A: 1, B: 6, C: 11 }, credit_note: { A: 3, B: 8, C: 13 } };
export const CBTE_NAME = { 1: 'Factura A', 6: 'Factura B', 11: 'Factura C', 3: 'Nota de crédito A', 8: 'Nota de crédito B', 13: 'Nota de crédito C', 19: 'Factura E', 21: 'Nota de crédito E' };
/** Alícuotas de IVA (FEParamGetTiposIva): % → Id. */
export const IVA_ID = { 0: 3, 2.5: 9, 5: 8, 10.5: 4, 21: 5, 27: 6 };
/** Condición frente al IVA del receptor (RG 5616, FEParamGetCondicionIvaReceptor). */
export const COND_IVA_RECEPTOR = { RI: 1, EXENTO: 4, CF: 5, MONO: 6, EXTERIOR: 9 };
/** Monedas (FEParamGetTiposMonedas). */
export const MON_ID = { ARS: 'PES', USD: 'DOL', EUR: '060', BRL: '012', UYU: '011', CLP: '033', PEN: '035', MXN: '010' };
export const DOC_CUIT = 80, DOC_CF = 99;
export const QR_BASE = 'https://www.afip.gob.ar/fe/qr/?p=';
/** Días que ARCA acepta entre la fecha del comprobante de servicios y hoy (hacia atrás o adelante). */
export const SERVICE_DATE_WINDOW = 10;

const DAY = 864e5;
const dayNum = d => { const [y, m, x] = String(d).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, x) / DAY; };
const isoOf = n => new Date(n * DAY).toISOString().slice(0, 10);
/** '2026-11-12' → '20261112'. */
export const ymd = d => String(d || '').slice(0, 10).replace(/-/g, '');
/** '20261112' → '2026-11-12' (o null). */
export const fromYmd = s => /^\d{8}$/.test(String(s || '')) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null;
const lastDayOf = period => { const [y, m] = period.split('-').map(Number); return isoOf(Date.UTC(y, m, 0) / DAY); };
/** Centavos → importe de ARCA (número con 2 decimales). */
export const amount = cents => Math.round(Number(cents) || 0) / 100;
/** CUIT válido (11 dígitos y dígito verificador). */
export function validCuit(v) {
  const s = String(v || '').replace(/\D/g, '');
  if (!/^\d{11}$/.test(s)) return false;
  const w = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2], sum = w.reduce((a, k, i) => a + k * Number(s[i]), 0), mod = 11 - (sum % 11);
  const dv = mod === 11 ? 0 : mod === 10 ? 9 : mod;
  return dv === Number(s[10]);
}
/** «00003-00000005». */
export const fiscalNumber = (pos, nro) => String(pos).padStart(5, '0') + '-' + String(nro).padStart(8, '0');

/** Período de servicio: los meses de las líneas de fee (del primero al último día) o, sin meses, el mes de la fecha del comprobante. */
export function servicePeriod(lines, date) {
  const periods = (lines || []).map(l => l.period).filter(Boolean).map(p => String(p).slice(0, 7) + '-01').sort();
  if (periods.length) return { from: periods[0], to: lastDayOf(periods.at(-1)) };
  const p = String(date).slice(0, 7) + '-01';
  return { from: p, to: lastDayOf(p) };
}

/**
 * Arma el comprobante para FECAESolicitar. Devuelve { error } con el texto para mostrar, o { cab, det, summary }.
 *   kind: 'invoice' | 'credit_note'. invoice, lines, client, issuer ({ name, cuit, tax_condition }), base_currency, today (fecha de la agencia),
 *   point_of_sale, cbte_nro, original (para la nota de crédito: { cbte_tipo, point_of_sale, cbte_nro, cbte_fch }).
 */
export function buildRequest({ kind = 'invoice', invoice: inv, lines = [], client = {}, issuer = {}, base_currency = 'ARS', today, point_of_sale, cbte_nro, original = null }) {
  const err = error => ({ error });
  const who = issuer.name || 'la agencia';
  if (!inv) return err('La factura no existe o no tenés acceso.');
  if (inv.fiscal_type === 'none') return err('La factura es «Sin comprobante fiscal»: no se emite en ARCA.');
  if (inv.number == null && inv.external_number) return err('Es una factura importada de otro sistema (N° externo): ya tiene su comprobante fiscal y no se emite en ARCA desde Growthfy.');
  if (inv.fiscal_type === 'E') return err('La Factura E (exportación) se autoriza con otro servicio de ARCA (WSFEX) que Growthfy todavía no integra: emitila en ARCA y cargá el CAE a mano.');
  const tipo = CBTE_TIPO[kind]?.[inv.fiscal_type];
  if (!tipo) return err('Tipo de comprobante desconocido.');
  if (!validCuit(issuer.cuit)) return err(`Falta el CUIT de «${who}» (o no es válido): cargalo en sus datos fiscales antes de emitir.`);
  const issuerTax = issuer.tax_condition;
  if ((issuerTax === 'MONO' || issuerTax === 'EXENTO') && inv.fiscal_type !== 'C') return err(`«${who}» es monotributista o exento: emite Factura C, no ${inv.fiscal_type}. Cambiá el tipo de comprobante (anulá y hacé una nueva).`);
  if (issuerTax === 'RI' && inv.fiscal_type === 'C') return err(`«${who}» es responsable inscripto: emite Factura A o B, no C.`);
  if (!issuerTax) return err(`Falta la condición frente al IVA de «${who}»: cargala en sus datos fiscales.`);
  const clientCuit = String(client.cuit || '').replace(/\D/g, '');
  const hasCuit = validCuit(clientCuit);
  if (inv.fiscal_type === 'A' && !hasCuit) return err('La Factura A necesita el CUIT del cliente: cargalo en su ficha.');
  if (inv.fiscal_type === 'A' && client.tax_condition && client.tax_condition !== 'RI') return err('La Factura A es solo para clientes responsables inscriptos: para este cliente corresponde B.');
  const cond = COND_IVA_RECEPTOR[client.tax_condition] ?? (hasCuit ? null : COND_IVA_RECEPTOR.CF);
  if (cond == null) return err('Falta la condición frente al IVA del cliente: cargala en su ficha (ARCA la exige desde la RG 5616).');
  const mon = MON_ID[inv.currency];
  if (!mon) return err(`Growthfy todavía no sabe cómo informar la moneda ${inv.currency} a ARCA.`);
  let ctz = 1;
  if (mon !== 'PES') {
    if (base_currency !== 'ARS') return err('Para facturar en moneda extranjera en ARCA, la moneda base de la agencia tiene que ser pesos (ARCA pide la cotización en pesos).');
    ctz = Number(inv.fx_rate);
    if (!(ctz > 0)) return err(`Falta el tipo de cambio de ${inv.currency} de la emisión.`);
  }
  if (!(Number(inv.total_cents) > 0)) return err('El total tiene que ser mayor a cero.');

  const date = kind === 'credit_note' ? today : (inv.issue_date || today);
  if (today && Math.abs(dayNum(date) - dayNum(today)) > SERVICE_DATE_WINDOW)
    return err(`ARCA acepta comprobantes de servicios con fecha de hasta ${SERVICE_DATE_WINDOW} días antes o después de hoy, y esta factura es del ${date.split('-').reverse().join('/')}. Anulala y hacé una nueva con fecha de hoy, o emitila en ARCA y cargá el CAE a mano.`);
  const per = servicePeriod(lines, date);
  const due = inv.due_date && dayNum(inv.due_date) >= dayNum(date) ? inv.due_date : date;

  const sub = Math.round(Number(inv.subtotal_cents) || 0), tax = Math.round(Number(inv.tax_cents) || 0), total = Math.round(Number(inv.total_cents) || 0);
  const det = {
    Concepto: 2,                               // servicios
    DocTipo: hasCuit ? DOC_CUIT : DOC_CF,
    DocNro: hasCuit ? Number(clientCuit) : 0,
    CbteDesde: cbte_nro, CbteHasta: cbte_nro,
    CbteFch: ymd(date),
    ImpTotal: amount(total), ImpTotConc: 0, ImpNeto: 0, ImpOpEx: 0, ImpTrib: 0, ImpIVA: 0,
    FchServDesde: ymd(per.from), FchServHasta: ymd(per.to), FchVtoPago: ymd(due),
    MonId: mon, MonCotiz: Math.round(ctz * 1e6) / 1e6,
    CondicionIVAReceptorId: cond,
  };
  if (mon !== 'PES') det.CanMisMonExt = 'N';
  if (inv.fiscal_type === 'C') det.ImpNeto = amount(total);
  else {
    // Una alícuota por factura en Growthfy, pero se agrupa por línea por si una línea trae la suya: la base es el neto, el IVA el de la factura.
    const pct = Number(inv.tax_pct) || 0, id = IVA_ID[pct];
    if (id == null) return err(`ARCA no tiene la alícuota de IVA de ${String(pct).replace('.', ',')} %.`);
    if (sub + tax !== total) return err('Los importes de la factura no cierran (neto + IVA ≠ total).');
    det.ImpNeto = amount(sub); det.ImpIVA = amount(tax);
    det.Iva = { AlicIva: [{ Id: id, BaseImp: amount(sub), Importe: amount(tax) }] };
  }
  if (kind === 'credit_note') {
    if (!original?.cbte_nro) return err('La factura no tiene CAE de ARCA: anulala directamente.');
    det.CbtesAsoc = { CbteAsoc: [{ Tipo: original.cbte_tipo, PtoVta: original.point_of_sale, Nro: original.cbte_nro, Cuit: String(issuer.cuit), CbteFch: ymd(original.cbte_fch) }] };
  }
  return { cab: { CantReg: 1, PtoVta: point_of_sale, CbteTipo: tipo }, det,
    summary: { tipo, date, total_cents: total, doc_tipo: det.DocTipo, doc_nro: det.DocNro, moneda: mon, ctz: det.MonCotiz } };
}

// ---------------------------------------------------------------- QR (RG 4892)
/** Datos del QR: https://www.afip.gob.ar/fe/qr/especificaciones.asp */
export function qrPayload({ date, cuit, point_of_sale, cbte_tipo, cbte_nro, total_cents, moneda, ctz, doc_tipo, doc_nro, cae }) {
  const p = { ver: 1, fecha: String(date).slice(0, 10), cuit: Number(cuit), ptoVta: Number(point_of_sale), tipoCmp: Number(cbte_tipo), nroCmp: Number(cbte_nro),
    importe: amount(total_cents), moneda, ctz: Number(ctz) || 1, tipoDocRec: Number(doc_tipo), nroDocRec: Number(doc_nro) || 0, tipoCodAut: 'E', codAut: Number(cae) };
  if (p.tipoDocRec === DOC_CF && !p.nroDocRec) { delete p.tipoDocRec; delete p.nroDocRec; }   // consumidor final sin identificar: van opcionales
  return p;
}
const b64 = s => (typeof btoa === 'function' ? btoa(s) : Buffer.from(s, 'binary').toString('base64'));
export const qrUrl = payload => QR_BASE + b64(JSON.stringify(payload));
/** El JSON que viaja en el QR (para mostrarlo o verificarlo). */
export function qrDecode(url) {
  const m = /[?&]p=([^&]+)/.exec(String(url || '')); if (!m) return null;
  try { return JSON.parse(typeof atob === 'function' ? atob(decodeURIComponent(m[1])) : Buffer.from(decodeURIComponent(m[1]), 'base64').toString('binary')); } catch { return null; }
}

// ---------------------------------------------------------------- reintento sin duplicar
/**
 * Qué hacer con el último número autorizado en ARCA (FECompUltimoAutorizado) y el número que se pidió la vez anterior (si hubo).
 * Si el número pedido ya está autorizado, puede ser nuestro (se perdió la respuesta): hay que consultarlo antes de pedir otro.
 */
export function planNumber(last, previous) {
  const l = Number(last) || 0, p = Number(previous) || 0;
  if (p && l >= p) return { action: 'query', nro: p };
  return { action: 'request', nro: l + 1 };
}
/** ¿El comprobante consultado en ARCA (FECompConsultar) es el que armamos? Mismo receptor, fecha y total. */
export function sameDocument(q, det) {
  if (!q?.found) return false;
  return Number(q.doc_nro) === Number(det.DocNro) && Number(q.doc_tipo) === Number(det.DocTipo) && q.cbte_fch === fromYmd(det.CbteFch)
    && Math.abs(Number(q.total) - Number(det.ImpTotal)) < 0.005;
}

// ---------------------------------------------------------------- SOAP
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Objeto → XML de WSFEv1 (las listas repiten el elemento: { AlicIva: [a, b] } → <AlicIva>a</AlicIva><AlicIva>b</AlicIva>). */
export function toXml(obj, ns = 'ar') {
  let out = '';
  for (const [k, v] of Object.entries(obj)) {
    if (v == null) continue;
    for (const item of Array.isArray(v) ? v : [v]) out += `<${ns}:${k}>${typeof item === 'object' ? toXml(item, ns) : esc(item)}</${ns}:${k}>`;
  }
  return out;
}
const FE_NS = 'http://ar.gov.afip.dif.FEV1/';
/** Sobre SOAP 1.1 de WSFEv1. auth = { token, sign, cuit }. */
export function feEnvelope(method, auth, body = {}) {
  const a = auth ? toXml({ Auth: { Token: auth.token, Sign: auth.sign, Cuit: auth.cuit } }) : '';
  return `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="${FE_NS}">`
    + `<soapenv:Header/><soapenv:Body><ar:${method}>${a}${toXml(body)}</ar:${method}></soapenv:Body></soapenv:Envelope>`;
}
export const feAction = method => FE_NS + method;
export const caeRequestXml = (auth, cab, det) => feEnvelope('FECAESolicitar', auth, { FeCAEReq: { FeCabReq: cab, FeDetReq: { FECAEDetRequest: det } } });
export const lastXml = (auth, pos, tipo) => feEnvelope('FECompUltimoAutorizado', auth, { PtoVta: pos, CbteTipo: tipo });
export const queryXml = (auth, pos, tipo, nro) => feEnvelope('FECompConsultar', auth, { FeCompConsReq: { CbteTipo: tipo, CbteNro: nro, PtoVta: pos } });
export const dummyXml = () => feEnvelope('FEDummy', null);

/** Hora de Argentina (UTC−3, sin horario de verano) en ISO 8601 con zona: «2026-11-12T10:00:00-03:00». */
export const artIso = ms => new Date(ms - 3 * 3600e3).toISOString().slice(0, 19) + '-03:00';
/** Ticket de pedido de acceso (TRA) de WSAA, a firmar en CMS. Vale 10 minutos para atrás y para adelante. */
export function traXml(service, nowMs, uniqueId = Math.floor(nowMs / 1000)) {
  return `<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header><uniqueId>${uniqueId}</uniqueId>`
    + `<generationTime>${artIso(nowMs - 600e3)}</generationTime><expirationTime>${artIso(nowMs + 600e3)}</expirationTime></header>`
    + `<service>${esc(service)}</service></loginTicketRequest>`;
}
export const loginCmsXml = cmsBase64 => '<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" '
  + 'xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"><soapenv:Header/><soapenv:Body><wsaa:loginCms><wsaa:in0>' + cmsBase64
  + '</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>';

// ---------------------------------------------------------------- lectura de respuestas (XML simple, sin DOM)
const unesc = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
const tagRe = name => new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'g');
/** Contenido del primer elemento con ese nombre (sin importar el prefijo), o null. */
export function tag(xml, name) { const m = tagRe(name).exec(String(xml || '')); return m ? m[1] : null; }
export function tags(xml, name) { return [...String(xml || '').matchAll(tagRe(name))].map(m => m[1]); }
const text = (xml, name) => { const v = tag(xml, name); return v == null ? null : unesc(v.trim()); };
const codes = (xml, block, item) => { const b = tag(xml, block); return b == null ? [] : tags(b, item).map(x => ({ code: Number(text(x, 'Code')), msg: text(x, 'Msg') || '' })); };

/** SOAP Fault (WSAA lo usa para sus errores). */
export const soapFault = xml => text(xml, 'faultstring');
/** Respuesta de loginCms → { token, sign, expires_at } o { error }. */
export function parseLogin(xml) {
  const fault = soapFault(xml);
  if (fault) return { error: fault };
  const ret = text(xml, 'loginCmsReturn');
  if (!ret) return { error: 'Respuesta de WSAA sin ticket.' };
  const token = text(ret, 'token'), sign = text(ret, 'sign'), exp = text(ret, 'expirationTime');
  if (!token || !sign) return { error: 'Respuesta de WSAA sin token.' };
  return { token, sign, expires_at: exp ? new Date(exp).toISOString() : null };
}
/** FECAESolicitar → { result: 'A' | 'R' | 'P' | null, cae, cae_due, cbte_nro, cbte_fch, errors, observations, events }. */
export function parseCae(xml) {
  const det = tag(xml, 'FECAEDetResponse') || '';
  return {
    result: text(det, 'Resultado') || text(tag(xml, 'FeCabResp') || '', 'Resultado'),
    cae: (text(det, 'CAE') || '').trim() || null, cae_due: fromYmd(text(det, 'CAEFchVto')),
    cbte_nro: Number(text(det, 'CbteDesde')) || null, cbte_fch: fromYmd(text(det, 'CbteFch')),
    errors: codes(xml, 'Errors', 'Err'), observations: codes(det, 'Observaciones', 'Obs'), events: codes(xml, 'Events', 'Evt'),
    fault: soapFault(xml),
  };
}
/** FECompUltimoAutorizado → { nro, errors }. */
export const parseLast = xml => ({ nro: Number(text(xml, 'CbteNro')) || 0, errors: codes(xml, 'Errors', 'Err'), fault: soapFault(xml) });
/** FECompConsultar → { found, cae, cae_due, doc_tipo, doc_nro, total, cbte_fch, result, errors }. El código 602 = no existe. */
export function parseQuery(xml) {
  const r = tag(xml, 'ResultGet'), errors = codes(xml, 'Errors', 'Err');
  if (!r) return { found: false, errors, fault: soapFault(xml) };
  return { found: true, cae: text(r, 'CodAutorizacion'), cae_due: fromYmd(text(r, 'FchVto')), doc_tipo: Number(text(r, 'DocTipo')), doc_nro: Number(text(r, 'DocNro')),
    total: Number(text(r, 'ImpTotal')), cbte_fch: fromYmd(text(r, 'CbteFch')), result: text(r, 'Resultado'), errors };
}
/** FEDummy → { app, db, auth } ('OK' cada uno si el servicio anda). */
export const parseDummy = xml => ({ app: text(xml, 'AppServer'), db: text(xml, 'DbServer'), auth: text(xml, 'AuthServer'), fault: soapFault(xml) });

// ---------------------------------------------------------------- textos para la persona
/** Mensajes de ARCA (ya vienen en español) con una pista cuando se reconoce el caso. */
export function hintFor(msg) {
  const m = String(msg || '');
  if (/no se encuentra autorizado|no autorizado a realizar|Computador no autorizado|cms\.cert\.untrusted|cms\.bad/i.test(m))
    return 'Revisá que el certificado sea del ambiente elegido y que en ARCA (Administrador de Relaciones de Clave Fiscal) el servicio «wsfe» esté asociado a ese certificado.';
  if (/ya posee un TA valido/i.test(m))
    return 'ARCA entregó un ticket de acceso que Growthfy no tiene guardado: esperá a que venza (hasta 12 horas) o generá otro certificado.';
  if (/punto de venta/i.test(m)) return 'Revisá que el punto de venta exista en ARCA, sea «Factura electrónica - Web Services» y no esté dado de baja.';
  if (/fecha/i.test(m) && /anterior|posterior/i.test(m)) return 'La fecha no puede ser anterior a la del último comprobante emitido en ese punto de venta.';
  return '';
}
/** Resumen para la persona: «ARCA rechazó el comprobante: 10016 — … (pista)». */
export function resultMessage(r) {
  if (r.fault) return 'ARCA respondió con un error: ' + r.fault + (hintFor(r.fault) ? ' ' + hintFor(r.fault) : '');
  const list = [...(r.errors || []), ...(r.result === 'R' ? r.observations || [] : [])];
  if (r.result === 'A') return 'Autorizada por ARCA' + (r.observations?.length ? ' con observaciones.' : '.');
  if (!list.length) return 'ARCA no autorizó el comprobante y no dijo por qué.';
  const first = list[0], hint = hintFor(first.msg);
  return 'ARCA rechazó el comprobante: ' + list.map(x => `${x.code} — ${x.msg}`).join(' · ') + (hint ? ' ' + hint : '');
}
