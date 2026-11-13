// Factura electrónica de ARCA (ex AFIP): funciones puras, sin red ni dependencias. Ver docs/ARCA.md.
//
// ESTE ARCHIVO EXISTE EN DOS LUGARES IDÉNTICOS: js/data/arca.js (la app y la demo) y supabase/functions/arca/arca.js (la Edge Function).
// tests/arca.test.mjs verifica que sean iguales: si cambiás uno, copialo al otro.
//
// Contenido: armado de la solicitud de WSFEv1 (FECAESolicitar) desde una factura de Growthfy, los sobres SOAP de WSAA y WSFEv1, la lectura
// de las respuestas, la regla de reintento sin duplicar comprobantes y los datos del QR (RG 4892).

export const ENDPOINTS = {
  homologacion: { wsaa: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx', wsfex: 'https://wswhomo.afip.gov.ar/wsfexv1/service.asmx' },
  produccion: { wsaa: 'https://wsaa.afip.gov.ar/ws/services/LoginCms', wsfe: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx', wsfex: 'https://servicios1.afip.gov.ar/wsfexv1/service.asmx' },
};
/** Tipo de comprobante de ARCA (tabla FEParamGetTiposCbte). */
export const CBTE_TIPO = { invoice: { A: 1, B: 6, C: 11, E: 19 }, credit_note: { A: 3, B: 8, C: 13, E: 21 } };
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
 * Arma el comprobante para FECAESolicitar (la Factura E se deriva a buildExportRequest, que arma el de WSFEX con la misma forma de salida).
 * Devuelve { error } con el texto para mostrar, o { cab, det, summary }.
 *   kind: 'invoice' | 'credit_note'. invoice, lines, client, issuer ({ name, cuit, tax_condition }), base_currency, today (fecha de la agencia),
 *   point_of_sale, cbte_nro, original (para la nota de crédito: { cbte_tipo, point_of_sale, cbte_nro, cbte_fch }).
 */
export function buildRequest({ kind = 'invoice', invoice: inv, lines = [], client = {}, issuer = {}, base_currency = 'ARS', today, point_of_sale, cbte_nro, original = null }) {
  const err = error => ({ error });
  const who = issuer.name || 'la agencia';
  if (!inv) return err('La factura no existe o no tenés acceso.');
  if (inv.fiscal_type === 'none') return err('La factura es «Sin comprobante fiscal»: no se emite en ARCA.');
  if (inv.number == null && inv.external_number) return err('Es una factura importada de otro sistema (N° externo): ya tiene su comprobante fiscal y no se emite en ARCA desde Growthfy.');
  if (inv.fiscal_type === 'E') return buildExportRequest({ kind, invoice: inv, lines, client, issuer, base_currency, today, point_of_sale, cbte_nro, original });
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

// ---------------------------------------------------------------- Factura E (exportación de servicios, WSFEXv1)
// Reglas del «Manual para el desarrollador WSFEXv1» V3.1.1 de ARCA (códigos de validación entre paréntesis en los comentarios).
/** Días que ARCA acepta entre la fecha de un comprobante de exportación y hoy (1500: entre N−5 y N+5). */
export const EXPORT_DATE_WINDOW = 5;
/** Tipo de exportación (1540): 2 = servicios. Unidad de medida 7 = unidades; 99 = bonificación (línea con importe negativo). */
export const TIPO_EXPO_SERVICIOS = 2, UMED_UNIDADES = 7, UMED_BONIFICACION = 99;
/** Idioma del comprobante (1630): 1 español, 2 inglés, 3 portugués. */
export const IDIOMA_ES = 1;
/**
 * País de destino (Dst_cmp, 1560): ISO 3166-1 alfa-2 → [código de ARCA, nombre en la tabla de ARCA]. De la planilla «Países» de las
 * tablas del sistema de ARCA (https://www.arca.gob.ar/fe/ayuda/tablas.asp), leída el 2026-11-13. El nombre sirve para verificar el código
 * contra FEXGetPARAM_DST_pais antes de pedir el CAE (ver sameCountry).
 */
export const EXPORT_COUNTRIES = {
  UY: [225, 'URUGUAY'], BR: [203, 'BRASIL'], CL: [208, 'CHILE'], PY: [221, 'PARAGUAY'], BO: [202, 'BOLIVIA'], PE: [222, 'PERU'], CO: [205, 'COLOMBIA'], EC: [210, 'ECUADOR'],
  VE: [226, 'VENEZUELA'], MX: [218, 'MEXICO'], US: [212, 'ESTADOS UNIDOS'], CA: [204, 'CANADA'], PA: [220, 'PANAMA'], CR: [206, 'COSTA RICA'], GT: [213, 'GUATEMALA'],
  SV: [211, 'EL SALVADOR'], HN: [216, 'HONDURAS'], NI: [219, 'NICARAGUA'], CU: [207, 'CUBA'], DO: [209, 'REPÚBLICA DOMINICANA'], PR: [223, 'PUERTO RICO'],
  ES: [410, 'ESPAÑA'], GB: [426, 'REINO UNIDO'], DE: [438, 'ALEMANIA,REP.FED.'], FR: [412, 'FRANCIA'], IT: [417, 'ITALIA'], PT: [425, 'PORTUGAL'], NL: [423, 'PAISES BAJOS'],
  BE: [406, 'BELGICA'], CH: [430, 'SUIZA'], IE: [415, 'IRLANDA'], SE: [429, 'SUECIA'], DK: [409, 'DINAMARCA'], NO: [422, 'NORUEGA'], FI: [411, 'FINLANDIA'], AT: [405, 'AUSTRIA'],
  PL: [424, 'POLONIA'], GR: [413, 'GRECIA'], LU: [419, 'LUXEMBURGO'], CZ: [451, 'REP. CHECA'], AD: [404, 'ANDORRA'], MT: [420, 'MALTA'], EE: [440, 'ESTONIA'], TR: [436, 'TURQUIA'],
  RU: [444, 'RUSIA'], IL: [319, 'ISRAEL'], AE: [331, 'EMIRATOS ARABES UNIDOS'], CN: [310, 'CHINA'], HK: [341, 'HONG KONG'], JP: [320, 'JAPON'], KR: [309, 'COREA REPUBLICANA'],
  IN: [315, 'INDIA'], SG: [333, 'SINGAPUR'], AU: [501, 'AUSTRALIA'], NZ: [504, 'NUEVA ZELANDIA'], ZA: [159, 'SUDAFRICA'],
};
const plain = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** ¿El nombre que ARCA le da hoy a ese código es el del país que esperamos? (sin distinguir acentos, espacios ni puntuación). */
export const sameCountry = (expected, fromArca) => !!plain(expected) && plain(expected) === plain(fromArca);
/** Identificador del requerimiento (N15): sale del tipo, punto de venta y número, así un reintento del mismo comprobante repite el Id y ARCA devuelve la respuesta guardada (Reproceso = S). */
export const exportRequestId = (tipo, pos, nro) => Number(tipo) * 1e13 + Number(pos) * 1e8 + Number(nro);
const dmy = d => String(d).slice(0, 10).split('-').reverse().join('/');
const dec = (n, places = 6) => Math.round(Number(n) * 10 ** places) / 10 ** places;

/**
 * Arma el comprobante de exportación de servicios para FEXAuthorize. Misma entrada y salida que buildRequest: { error } o { cab, det, summary },
 * con `det` = la estructura <Cmp> en el orden del WSDL (el servicio de ARCA lee los campos en orden) y `cab.export = true`.
 * `client` necesita además `country` (ISO de 2 letras), `address` y `foreign_tax_id`.
 */
export function buildExportRequest({ kind = 'invoice', invoice: inv, lines = [], client = {}, issuer = {}, base_currency = 'ARS', today, point_of_sale, cbte_nro, original = null }) {
  const err = error => ({ error });
  const who = issuer.name || 'la agencia';
  if (!inv) return err('La factura no existe o no tenés acceso.');
  const tipo = CBTE_TIPO[kind]?.E;
  if (!tipo) return err('Tipo de comprobante desconocido.');
  if (!validCuit(issuer.cuit)) return err(`Falta el CUIT de «${who}» (o no es válido): cargalo en sus datos fiscales antes de emitir.`);
  if (!point_of_sale) return err(`Falta el punto de venta de exportación de «${who}»: cargalo en la configuración de ARCA (en ARCA tiene que ser del tipo «Comprobantes de Exportación - Web Services»).`);
  const iso = String(client.country || '').toUpperCase();
  if (!iso || iso === 'AR') return err('La Factura E es para clientes del exterior: cargá el país del cliente en su ficha.');
  const country = EXPORT_COUNTRIES[iso];
  if (!country) return err(`Growthfy todavía no tiene el código de ARCA del país ${iso}: emití esta factura en ARCA y cargá el CAE a mano.`);
  const name = String(client.legal_name || client.name || '').trim();
  if (!name) return err('Falta el nombre o la razón social del cliente.');
  const address = String(client.address || '').trim();
  if (!address) return err('La Factura E necesita el domicilio del cliente: cargalo en su ficha.');
  const taxId = String(client.foreign_tax_id || '').trim();
  if (!taxId) return err('La Factura E necesita la identificación tributaria del cliente en su país (Tax ID, RUT, NIF…): cargala en su ficha.');
  if (taxId.length > 20) return err('La identificación tributaria del cliente puede tener hasta 20 caracteres (así la recibe ARCA).');
  const sub = Math.round(Number(inv.subtotal_cents) || 0), tax = Math.round(Number(inv.tax_cents) || 0), total = Math.round(Number(inv.total_cents) || 0);
  if (tax !== 0 || sub !== total) return err('La Factura E no lleva IVA: el total tiene que ser igual al neto.');
  if (!(total > 0)) return err('El total tiene que ser mayor a cero.');
  const mon = MON_ID[inv.currency];
  if (!mon) return err(`Growthfy todavía no sabe cómo informar la moneda ${inv.currency} a ARCA.`);
  let ctz = 1;
  if (mon !== 'PES') {
    if (base_currency !== 'ARS') return err('Para facturar en moneda extranjera en ARCA, la moneda base de la agencia tiene que ser pesos (ARCA pide la cotización en pesos).');
    ctz = Number(inv.fx_rate);
    if (!(ctz > 0)) return err(`Falta el tipo de cambio de ${inv.currency} de la emisión.`);
  }
  const date = kind === 'credit_note' ? today : (inv.issue_date || today);
  if (today && Math.abs(dayNum(date) - dayNum(today)) > EXPORT_DATE_WINDOW)
    return err(`ARCA acepta comprobantes de exportación con fecha de hasta ${EXPORT_DATE_WINDOW} días antes o después de hoy, y esta factura es del ${dmy(date)}. Anulala y hacé una nueva con fecha de hoy, o emitila en ARCA y cargá el CAE a mano.`);
  if (today && String(date).slice(0, 7) > String(today).slice(0, 7)) return err('La fecha de una factura de exportación de servicios no puede ser de un mes posterior al actual.');
  const due = inv.due_date && dayNum(inv.due_date) >= dayNum(date) ? inv.due_date : date;

  // Ítems: cantidad × precio = importe (1815). Una línea que no cierra así va como 1 × importe; una negativa, como bonificación (99).
  const items = [];
  let sum = 0;
  for (const [i, l] of (lines || []).entries()) {
    const amt = Math.round(Number(l.amount_cents) || 0), qty = Number(l.quantity) || 0, unit = Math.round(Number(l.unit_cents) || 0);
    if (!amt) continue;
    sum += amt;
    const ds = String(l.description || 'Servicios').trim().slice(0, 4000) || 'Servicios', base = { Pro_codigo: String(i + 1), Pro_ds: ds };
    if (amt < 0) items.push({ ...base, Pro_umed: UMED_BONIFICACION, Pro_total_item: amount(amt) });
    else {
      const fits = qty > 0 && unit >= 0 && Math.abs(qty * unit - amt) < 0.5;
      items.push({ ...base, Pro_qty: fits ? dec(qty) : 1, Pro_umed: UMED_UNIDADES, Pro_precio_uni: amount(fits ? unit : amt), Pro_bonificacion: 0, Pro_total_item: amount(amt) });
    }
  }
  if (!items.length) { items.push({ Pro_codigo: '1', Pro_ds: 'Servicios', Pro_qty: 1, Pro_umed: UMED_UNIDADES, Pro_precio_uni: amount(total), Pro_bonificacion: 0, Pro_total_item: amount(total) }); sum = total; }
  if (sum !== total) return err('Los importes de la factura no cierran (la suma de las líneas ≠ total).');

  const det = {
    Id: exportRequestId(tipo, point_of_sale, cbte_nro),
    Fecha_cbte: ymd(date), Cbte_Tipo: tipo, Punto_vta: point_of_sale, Cbte_nro: cbte_nro,
    Tipo_expo: TIPO_EXPO_SERVICIOS,
    Permiso_existente: '',                    // servicios: va vacío (1550)
    Dst_cmp: country[0],
    Cliente: name.slice(0, 200),
    Domicilio_cliente: address.slice(0, 300),
    Id_impositivo: taxId,
    Moneda_Id: mon, Moneda_ctz: dec(ctz),
    Imp_total: amount(total),
  };
  if (kind === 'credit_note') {
    if (!original?.cbte_nro) return err('La factura no tiene CAE de ARCA: anulala directamente.');
    det.Cmps_asoc = { Cmp_asoc: [{ Cbte_tipo: original.cbte_tipo, Cbte_punto_vta: original.point_of_sale, Cbte_nro: original.cbte_nro, Cbte_cuit: String(issuer.cuit) }] };
  } else det.Forma_pago = ('Transferencia. Vence ' + dmy(due)).slice(0, 50);   // obligatoria en la factura (1620)
  det.Idioma_cbte = IDIOMA_ES;
  det.Items = { Item: items };
  if (kind !== 'credit_note') det.Fecha_pago = ymd(due);   // obligatoria en la factura de servicios y prohibida en la nota de crédito (1672, 1673)
  return { cab: { PtoVta: point_of_sale, CbteTipo: tipo, export: true }, det,
    summary: { tipo, date, total_cents: total, doc_tipo: null, doc_nro: null, moneda: mon, ctz: det.Moneda_ctz, country: country[1], country_code: country[0] } };
}
/** ¿El comprobante consultado en ARCA (FEXGetCMP) es el que armamos? Mismo Id de requerimiento y mismo total. */
export function sameExportDocument(q, det) {
  if (!q?.found) return false;
  return Number(q.id) === Number(det.Id) && Math.abs(Number(q.total) - Number(det.Imp_total)) < 0.005;
}

// ---------------------------------------------------------------- QR (RG 4892)
/** Datos del QR: https://www.afip.gob.ar/fe/qr/especificaciones.asp */
export function qrPayload({ date, cuit, point_of_sale, cbte_tipo, cbte_nro, total_cents, moneda, ctz, doc_tipo, doc_nro, cae }) {
  const p = { ver: 1, fecha: String(date).slice(0, 10), cuit: Number(cuit), ptoVta: Number(point_of_sale), tipoCmp: Number(cbte_tipo), nroCmp: Number(cbte_nro),
    importe: amount(total_cents), moneda, ctz: Number(ctz) || 1, tipoDocRec: Number(doc_tipo), nroDocRec: Number(doc_nro) || 0, tipoCodAut: 'E', codAut: Number(cae) };
  if (doc_tipo == null || (p.tipoDocRec === DOC_CF && !p.nroDocRec)) { delete p.tipoDocRec; delete p.nroDocRec; }   // consumidor final sin identificar o cliente del exterior: van opcionales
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

const FEX_NS = 'http://ar.gov.afip.dif.fexv1/';
/** Sobre SOAP 1.1 de WSFEXv1. `auth` = { token, sign, cuit }; `authExtra` son campos que este servicio pone dentro de <Auth> (FEXGetLast_CMP). */
export function fexEnvelope(method, auth, body = {}, authExtra = {}) {
  const a = auth ? toXml({ Auth: { Token: auth.token, Sign: auth.sign, Cuit: auth.cuit, ...authExtra } }) : '';
  return `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="${FEX_NS}">`
    + `<soapenv:Header/><soapenv:Body><ar:${method}>${a}${toXml(body)}</ar:${method}></soapenv:Body></soapenv:Envelope>`;
}
export const fexAction = method => FEX_NS + method;
export const fexAuthorizeXml = (auth, cmp) => fexEnvelope('FEXAuthorize', auth, { Cmp: cmp });
export const fexLastXml = (auth, pos, tipo) => fexEnvelope('FEXGetLast_CMP', auth, {}, { Pto_venta: pos, Cbte_Tipo: tipo });
export const fexQueryXml = (auth, pos, tipo, nro) => fexEnvelope('FEXGetCMP', auth, { Cmp: { Cbte_tipo: tipo, Punto_vta: pos, Cbte_nro: nro } });
export const fexCountriesXml = auth => fexEnvelope('FEXGetPARAM_DST_pais', auth);
export const fexDummyXml = () => fexEnvelope('FEXDummy', null);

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

// ---- WSFEXv1: un solo error por respuesta (FEXErr; ErrCode 0 = sin error) y eventos de mantenimiento (FEXEvents) que no son errores
const fexErrors = xml => { const e = tag(xml, 'FEXErr'), code = e == null ? 0 : Number(text(e, 'ErrCode')) || 0; return code ? [{ code, msg: text(e, 'ErrMsg') || '' }] : []; };
/** FEXAuthorize → la misma forma que parseCae, más `reprocess` (ARCA devolvió la respuesta guardada de un pedido anterior con el mismo Id). */
export function parseFexAuthorize(xml) {
  const r = tag(xml, 'FEXResultAuth') || '', obs = text(r, 'Motivos_Obs');
  return {
    result: text(r, 'Resultado'), cae: (text(r, 'Cae') || '').trim() || null, cae_due: fromYmd(text(r, 'Fch_venc_Cae')),
    cbte_nro: Number(text(r, 'Cbte_nro')) || null, cbte_fch: fromYmd(text(r, 'Fch_cbte')), reprocess: text(r, 'Reproceso') === 'S',
    errors: fexErrors(xml), observations: obs ? [{ code: 0, msg: obs }] : [], events: [], fault: soapFault(xml),
  };
}
/** FEXGetLast_CMP → { nro, errors }. */
export const parseFexLast = xml => ({ nro: Number(text(tag(xml, 'FEXResult_LastCMP') || '', 'Cbte_nro')) || 0, errors: fexErrors(xml), fault: soapFault(xml) });
/** FEXGetCMP → { found, id, cae, cae_due, total, cbte_fch, result, errors }. */
export function parseFexQuery(xml) {
  const r = tag(xml, 'FEXResultGet'), errors = fexErrors(xml);
  if (!r || !text(r, 'Cae')) return { found: false, errors, fault: soapFault(xml) };
  return { found: true, id: Number(text(r, 'Id')), cae: text(r, 'Cae'), cae_due: fromYmd(text(r, 'Fch_venc_Cae')), total: Number(text(r, 'Imp_total')), cbte_fch: fromYmd(text(r, 'Fecha_cbte')),
    result: text(r, 'Resultado'), errors };
}
/** FEXGetPARAM_DST_pais → { countries: Map código → nombre, errors }. */
export function parseFexCountries(xml) {
  const countries = new Map();
  for (const c of tags(tag(xml, 'FEXResultGet') || '', 'ClsFEXResponse_DST_pais')) { const code = Number(text(c, 'DST_Codigo')); if (code) countries.set(code, text(c, 'DST_Ds') || ''); }
  return { countries, errors: fexErrors(xml), fault: soapFault(xml) };
}
/** FEXDummy tiene la misma respuesta que FEDummy. */
export const parseFexDummy = xml => parseDummy(xml);

// ---------------------------------------------------------------- textos para la persona
/** Mensajes de ARCA (ya vienen en español) con una pista cuando se reconoce el caso. */
export function hintFor(msg) {
  const m = String(msg || '');
  if (/no se encuentra autorizado|no autorizado a realizar|Computador no autorizado|cms\.cert\.untrusted|cms\.bad/i.test(m))
    return 'Revisá que el certificado sea del ambiente elegido y que en ARCA (Administrador de Relaciones de Clave Fiscal) el servicio esté asociado a ese certificado: «wsfe» para facturas A, B y C, y «wsfex» para la Factura E.';
  if (/ya posee un TA valido/i.test(m))
    return 'ARCA entregó un ticket de acceso que Growthfy no tiene guardado: esperá a que venza (hasta 12 horas) o generá otro certificado.';
  if (/punto de venta|Punto_vta/i.test(m)) return 'Revisá que el punto de venta exista en ARCA, sea «Factura electrónica - Web Services» (o «Comprobantes de Exportación - Web Services» para la Factura E) y no esté dado de baja.';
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
