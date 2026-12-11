// Módulo Facturación: facturas internas (borrador → emitida → cobrada / anulada), «por facturar» (meses de retainer y gastos
// re-facturables), cobros con tipo de cambio y vista para imprimir. Contrato: docs/DATA-MODEL.md (invoice, invoice_line, payment,
// expense, fx_rate y las RPC save_invoice_draft, issue_invoice, void_invoice, invoice_from_period, record_payment, delete_payment).
// Factura electrónica de ARCA (docs/ARCA.md): «Emitir en ARCA» pide el CAE con la Edge Function `arca`; la carga manual del CAE sigue
// disponible como alternativa.
import { app, emitChange, cfg, demo, db, check, helpers, register, instanceOf, LABELS, guardDialog, closeGuarded, focusFirstError, tid, pickCols, shortcutBlocked, downloadFile, functionError, isDenied } from '../core.js';
import { table, requirePerm, delay, fail, demoToday, demoSettings } from '../demo/db.js';
import * as A from '../data/agency.js';
import { fetchAll } from '../queries.js';
import { docAgency, pageFooterCss, preloadImage } from '../data/proposals.js';
import { brandMark, contactLines, clientLineText } from '../data/brand.js';
import * as ARCA from '../data/arca.js';
import { textOrNull } from '../data/text.js';

const VIEW = 'facturacion:view', MANAGE = 'facturacion:manage';
const NO_PERM = 'No tenés permiso para facturar.';
const base = () => cfg.CURRENCY || 'ARS';

// ---------------------------------------------------------------- funciones puras (tests/billing.test.mjs)
/**
 * Comprobante y alícuota por defecto según la condición fiscal del cliente (y la de la agencia).
 * Exterior → E sin IVA. Agencia monotributista o exenta → C sin IVA. Agencia RI: cliente RI → A 21 %; monotributo, exento o consumidor final → B 21 %.
 */
export function defaultFiscal(clientTax, agencyTax = 'RI') {
  if (clientTax === 'EXTERIOR') return { fiscal_type: 'E', tax_pct: 0 };
  if (agencyTax === 'MONO' || agencyTax === 'EXENTO') return { fiscal_type: 'C', tax_pct: 0 };
  if (clientTax === 'RI') return { fiscal_type: 'A', tax_pct: 21 };
  return { fiscal_type: 'B', tax_pct: 21 };
}
/** Alícuota que corresponde al cambiar el tipo de comprobante (null = dejar la que está). */
export const taxForType = (type, current) => (type === 'E' || type === 'C') ? 0 : (type === 'A' || type === 'B') ? (Number(current) ? Number(current) : 21) : null;

/** Cantidad («1», «1,5», «2.25») → número o null. */
export function parseQty(v) {
  const s = String(v ?? '').trim().replace(',', '.');
  if (!s) return null;
  const n = Number(s); return Number.isFinite(n) ? n : null;
}

const monthFmt = new Intl.DateTimeFormat('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** '2026-11-01' → «noviembre 2026». */
export const periodLabel = p => p ? monthFmt.format(A.dayNum(p) * 864e5).replace(' de ', ' ') : '';
/** Descripción de la línea de fee de un retainer: «Social + Ads — noviembre 2026». */
export const feeDescription = (project, period) => `${project.name} — ${periodLabel(period)}`;

/** ¿Ese mes de ese proyecto ya tiene una línea de fee en una factura no anulada? */
export function isPeriodBilled(projectId, period, lines, invoices) {
  const st = new Map((invoices || []).map(i => [i.id, i.status]));
  return (lines || []).some(l => l.kind === 'fee' && l.project_id === projectId && l.period === period && st.has(l.invoice_id) && st.get(l.invoice_id) !== 'void');
}

/**
 * Meses por facturar: retainers activos (de clientes no internos) cuyo mes actual o anterior no tiene línea de fee en una factura no anulada.
 * Devuelve [{ project_id, client_id, period, fee_cents, currency, name, client_name }], el mes más viejo primero.
 */
export function unbilledPeriods({ projects = [], clients = [], invoices = [], lines = [], fees = [], today }) {
  const byId = new Map(clients.map(c => [c.id, c])), cur = A.periodOf(today), out = [];
  for (const p of projects) {
    const cl = byId.get(p.client_id);
    if (p.kind !== 'retainer' || p.status !== 'active' || p.archived_at || !cl || cl.is_internal) continue;
    for (const period of [A.addMonths(cur, -1), cur]) {
      if (!A.retainerRunsIn(p, period) || isPeriodBilled(p.id, period, lines, invoices)) continue;
      out.push({ project_id: p.id, client_id: p.client_id, period, fee_cents: A.feeFor(p, period, fees), currency: p.currency, name: p.name, client_name: cl.name });
    }
  }
  return out.sort((a, b) => a.period.localeCompare(b.period) || a.client_name.localeCompare(b.client_name));
}

/** Gastos re-facturables pendientes (rebillable, sin factura, con cliente), agrupados por cliente y moneda. */
export function pendingExpenses({ expenses = [], clients = [] }) {
  const byId = new Map(clients.map(c => [c.id, c])), groups = new Map();
  for (const x of expenses) {
    if (!x.rebillable || x.invoice_id || !x.client_id || !byId.has(x.client_id)) continue;
    const k = x.client_id + '|' + x.currency;
    if (!groups.has(k)) groups.set(k, { key: k, client_id: x.client_id, client_name: byId.get(x.client_id).name, currency: x.currency, items: [], total_cents: 0 });
    const g = groups.get(k); g.items.push(x); g.total_cents += Number(x.amount_cents) || 0;
  }
  for (const g of groups.values()) g.items.sort((a, b) => a.date.localeCompare(b.date));
  return [...groups.values()].sort((a, b) => a.client_name.localeCompare(b.client_name));
}

/** Línea de factura para re-facturar un gasto al costo. */
export const expenseLine = x => ({ description: `Re-facturación: ${x.description}${x.supplier ? ' (' + x.supplier + ')' : ''}`, quantity: 1, unit_cents: Number(x.amount_cents) || 0,
  amount_cents: Number(x.amount_cents) || 0, kind: 'expense', project_id: x.project_id || null, period: null, expense_id: x.id });

/** Validación de un cobro por campo (los mismos textos que record_payment): { status, amount, date, fx }. */
export function paymentFieldErrors({ status, amount_cents, balance_cents, date, issue_date, fx_rate, currency, baseCurrency }) {
  const e = {};
  if (status !== 'issued') { e.status = status === 'paid' ? 'La factura ya está cobrada por completo.' : 'Solo se pueden registrar cobros de facturas emitidas.'; return e; }
  if (amount_cents == null || !(amount_cents > 0)) e.amount = 'El importe del cobro tiene que ser mayor a cero.';
  else if (amount_cents > balance_cents) e.amount = 'El cobro supera el saldo de la factura.';
  if (!date) e.date = 'Elegí la fecha del cobro.';
  else if (issue_date && date < issue_date) e.date = 'La fecha del cobro no puede ser anterior a la emisión de la factura.';
  if (currency !== baseCurrency && !(Number(fx_rate) > 0)) e.fx = `Falta el tipo de cambio de ${currency} del día del cobro: cargalo a mano.`;
  return e;
}
/** Validación de un cobro. Devuelve el primer mensaje o ''. */
export const paymentError = args => Object.values(paymentFieldErrors(args))[0] || '';

/**
 * Validación de un borrador por campo. Devuelve { client, currency, tax, due, lines, total, l<i>_description, l<i>_qty, l<i>_unit, l<i>_project, l<i>_month }
 * (solo las claves con error, en el orden en que se muestran). `draftError` devuelve el primer mensaje.
 */
export function draftFieldErrors(f, { issuing = false } = {}) {
  const e = {};
  if (!f.client_id) e.client = 'Elegí el cliente.';
  if (!/^[A-Z]{3}$/.test(f.currency || '')) e.currency = 'Elegí la moneda.';
  const tax = Number(f.tax_pct);
  if (!Number.isFinite(tax) || tax < 0 || tax > 100) e.tax = 'La alícuota de IVA tiene que estar entre 0 y 100.';
  if (f.issue_date && f.due_date && f.due_date < f.issue_date) e.due = 'El vencimiento no puede ser anterior a la emisión.';
  for (const [i, l] of (f.lines || []).entries()) {
    const n = `Línea ${i + 1}: `;
    if (!String(l.description || '').trim()) e[`l${i}_description`] = n + 'escribí la descripción.';
    if (l.quantity == null || !(l.quantity > 0)) e[`l${i}_qty`] = n + 'la cantidad tiene que ser mayor a cero.';
    if (l.unit_cents == null || l.unit_cents < 0) e[`l${i}_unit`] = n + 'revisá el precio unitario.';
    if (l.kind === 'fee' && !l.project_id) e[`l${i}_project`] = n + 'elegí el proyecto del mes facturado.';
    if (l.kind === 'fee' && !l.period) e[`l${i}_month`] = n + 'elegí el mes facturado.';
  }
  if (issuing) {
    if (!(f.lines || []).length) e.lines = 'Agregá al menos una línea antes de emitir.';
    else if (!(A.invoiceTotals(f.lines, f.tax_pct).total_cents > 0)) e.total = 'El total tiene que ser mayor a cero para emitir.';
  }
  return e;
}
/** Validación de un borrador antes de guardarlo o emitirlo. Devuelve el primer mensaje o ''. */
export const draftError = (f, opts) => Object.values(draftFieldErrors(f, opts))[0] || '';
/** Datos del emisor que salen en la hoja de la factura (migración 20261205000100): se mandan a la base solo si cambiaron. */
export const ISSUER_KEYS = ['gross_income', 'activity_start'];
/**
 * Errores de la ficha de una entidad facturadora, por campo: { name, cuit, gross_income, activity_start }. El CUIT es opcional pero, si está, tiene que
 * ser válido. Ingresos Brutos (hasta 40 caracteres) e inicio de actividades (no futuro: `today` en AAAA-MM-DD; sin `today` no se compara) son opcionales,
 * con las mismas reglas que en Configuración (`issuerDataErrors` de agency.js).
 */
export function entityErrors(e, today = null) {
  const r = {}, d = e.activity_start;
  if (!String(e.name || '').trim()) r.name = 'Poné un nombre para reconocerla (por ejemplo «Norte SRL»).';
  if (String(e.cuit || '').trim() && !A.validCuit(e.cuit)) r.cuit = 'El CUIT no es válido: revisá los 11 números (el último es el dígito verificador).';
  if (String(e.gross_income ?? '').trim().length > 40) r.gross_income = 'Ingresos Brutos admite hasta 40 caracteres: poné el número o «Exento».';
  if (d != null && d !== '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + 'T00:00:00Z')) || d < '1900-01-01') r.activity_start = 'La fecha de inicio de actividades no es válida.';
    else if (today && d > today) r.activity_start = 'El inicio de actividades no puede ser una fecha futura.';
  }
  return r;
}
/**
 * Datos del emisor para imprimir: los de la entidad si la factura tiene una, si no los de la agencia (Configuración). Ingresos Brutos y el inicio de
 * actividades son de cada emisor: una entidad que no los tiene NO hereda los de la agencia.
 */
export function issuerOf(agency, entity) {
  if (!entity) return agency;
  return { ...agency, name: entity.name, legal_name: entity.legal_name || entity.name, cuit: entity.cuit || '', tax_condition: entity.tax_condition || '',
    address: [entity.address, entity.city].filter(Boolean).join(', '), gross_income: entity.gross_income || '', activity_start: entity.activity_start || '' };
}
/** «2019-03-01» → «01/03/2019» (como lo escribe una factura). */
export const dmy = d => (/^\d{4}-\d{2}-\d{2}/.test(String(d ?? '')) ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '');
/** Renglones del emisor que van debajo de su condición de IVA: Ingresos Brutos e inicio de actividades, solo los que están cargados. */
export function issuerLines(issuer) {
  const gi = String(issuer?.gross_income ?? '').trim(), start = dmy(issuer?.activity_start);
  return [gi ? 'Ingresos Brutos: ' + gi : '', start ? 'Inicio de actividades: ' + start : ''].filter(Boolean);
}
/**
 * «Tipo de cambio: 1 USD = $ 1.234,50» para la hoja de una factura en una moneda distinta de la base. `fx_rate` es cuánto vale 1 unidad de la moneda
 * de la factura en moneda base (lo mismo que ARCA recibe como `MonCotiz`: ver `buildRequest`). '' si la factura es en moneda base, es un borrador
 * (su `fx_rate` todavía no es el de la emisión) o no tiene cotización.
 */
export function fxLine(inv, baseCurrency) {
  const rate = Number(inv?.fx_rate);
  if (!inv?.currency || !baseCurrency || inv.currency === baseCurrency || inv.status === 'draft' || !(rate > 0)) return '';
  // cotizaciones chicas (1 EUR = 1,0834 USD) no entran en dos decimales
  return `Tipo de cambio: 1 ${inv.currency} = ${rate >= 10 ? helpers.fmtMoneyIn(rate, baseCurrency) : helpers.num(rate, 6) + ' ' + baseCurrency}`;
}
/**
 * Aviso de pantalla (nunca va en la hoja ni frena la impresión): a una factura con CAE de producción le faltan datos del emisor. `entityName`: nombre
 * de la entidad facturadora si la factura tiene una; sin entidad el emisor es la agencia. '' si no falta nada o la hoja no es una factura fiscal.
 */
export function issuerDataWarning(layout, issuer, entityName = '') {
  if (!layout?.arca || layout.test) return '';
  const noGi = !String(issuer?.gross_income ?? '').trim(), noStart = !dmy(issuer?.activity_start);
  if (!noGi && !noStart) return '';
  const where = entityName ? `la ficha de la entidad «${entityName}» (Facturación → Entidades)` : 'Configuración → Datos fiscales';
  if (noGi && noStart) return `A la hoja le faltan Ingresos Brutos e inicio de actividades del emisor: cargalos en ${where}.`;
  return `A la hoja le falta ${noGi ? 'Ingresos Brutos' : 'el inicio de actividades'} del emisor: cargalo en ${where}.`;
}
/** «Social — 2026-09» → «Social — septiembre 2026» (descripciones viejas con el período en ISO). */
export const prettyPeriods = s => String(s ?? '').replace(/(\s[—-]\s)(\d{4})-(0[1-9]|1[0-2])(?!\d|-)/g, (_, sep, y, m) => sep + periodLabel(`${y}-${m}-01`));
/**
 * Líneas para imprimir. En B y C el IVA va incluido: precio e importe de cada línea salen con IVA, y la última línea absorbe el redondeo
 * para que la suma dé exactamente el total.
 */
export function printLines(lines, inv) {
  const out = (lines || []).map(l => ({ ...l, description: clientLineText(prettyPeriods(l.description)) }));
  if (printLayout(inv).itemizeTax || !(Number(inv.tax_pct) > 0)) return out;
  const k = 1 + Number(inv.tax_pct) / 100;
  for (const l of out) { l.unit_cents = Math.round(l.unit_cents * k); l.amount_cents = Math.round(l.amount_cents * k); }
  if (out.length) { const diff = Number(inv.total_cents) - out.reduce((a, l) => a + l.amount_cents, 0); out.at(-1).amount_cents += diff; }
  return out;
}
/**
 * Cómo se imprime una factura. Mientras Growthfy no emita en ARCA, TODA hoja es un comprobante interno (nunca una factura válida).
 * El IVA solo se discrimina en A y E; en B y C se muestra el total con «IVA incluido».
 */
export function printLayout(inv, doc = null) {
  const t = inv?.fiscal_type, itemizeTax = t === 'A' || t === 'E';
  if (doc?.status === 'authorized' && doc.kind !== 'credit_note') {
    const arca = { cae: doc.cae, cae_due: doc.cae_due, qr_url: doc.qr_url, number: ARCA.fiscalNumber(doc.point_of_sale, doc.cbte_nro), name: ARCA.CBTE_NAME[doc.cbte_tipo] || 'Factura ' + t,
      code: String(doc.cbte_tipo).padStart(2, '0'), test: doc.environment !== 'produccion' };
    return arca.test
      ? { internal: true, test: true, itemizeTax, taxNote: t === 'B' || t === 'C' ? 'IVA incluido' : '', title: 'COMPROBANTE DE PRUEBA (HOMOLOGACIÓN DE ARCA) — NO VÁLIDO COMO FACTURA',
          banner: 'El CAE es de homologación: ARCA no lo registra como una factura real.', fiscalRef: '', arca }
      : { internal: false, test: false, itemizeTax, taxNote: t === 'B' || t === 'C' ? 'IVA incluido' : '', title: arca.name + ' N.º ' + arca.number, banner: '', fiscalRef: '', arca };
  }
  return { internal: true, test: false, arca: null, banner: 'Este documento no reemplaza a la factura emitida en ARCA.', itemizeTax, taxNote: t === 'B' || t === 'C' ? 'IVA incluido' : '', title: 'COMPROBANTE INTERNO — NO VÁLIDO COMO FACTURA',
    fiscalRef: inv?.fiscal_number || inv?.cae ? 'Comprobante fiscal informado: ' + [inv.fiscal_number, inv.cae ? '(CAE ' + inv.cae + ')' : ''].filter(Boolean).join(' ') + ', emitido desde ARCA o tu sistema de facturación.' : '' };
}
/** Cómo se llama el comprobante en TODAS las hojas (factura, recibo y portal): «Factura interna N.º 0049»; sin número, «Proforma». */
export const docLabel = inv => (inv?.number != null ? 'Factura interna N.º ' + String(inv.number).padStart(4, '0') : inv?.external_number ? 'Factura N.º ' + inv.external_number : 'Proforma');
/** «Cómo pagar» de una factura emitida con saldo: { text, link } con los datos de cobro de la agencia, o null si no hay nada que mostrar. */
export function howToPay(inv, agency = {}) {
  if (!inv || inv.status !== 'issued' || !(A.balanceOf(inv) > 0)) return null;
  const text = String(agency.payment_instructions || '').trim(); let link = '';
  try { const u = new URL(agency.payment_link); if (u.protocol === 'https:') link = u.href; } catch { /* sin link válido */ }
  return text || link ? { text, link } : null;
}
/** Mismo (proyecto, mes) de fee repetido dentro de una factura. */
export function duplicatedPeriod(lines) {
  const seen = new Set();
  for (const l of lines || []) if (l.kind === 'fee' && l.project_id && l.period) { const k = l.project_id + '|' + l.period; if (seen.has(k)) return l; seen.add(k); }
  return null;
}
/** Diferencia de cambio de un cobro, en centavos de la moneda base (+ ganancia, − pérdida). null si no aplica. */
export const fxDifference = (amountCents, payRate, invoiceRate) =>
  (Number(payRate) > 0 && Number(invoiceRate) > 0) ? Math.round(amountCents * (Number(payRate) - Number(invoiceRate))) : null;

/**
 * Estado fiscal en ARCA de una factura: { key, label, tone, doc, nc }.
 *   na (sin comprobante fiscal o borrador) · manual (CAE cargado a mano) · none (sin emitir en ARCA) · pending · authorized · rejected · error.
 */
export function arcaState(inv, docs = []) {
  const doc = (docs || []).find(d => d.invoice_id === inv?.id && d.kind === 'invoice') || null;
  const nc = (docs || []).find(d => d.invoice_id === inv?.id && d.kind === 'credit_note') || null;
  const out = (key, label, tone) => ({ key, label, tone, doc, nc });
  if (!inv || inv.fiscal_type === 'none' || inv.status === 'draft') return out('na', '', '');
  if (doc?.status === 'authorized') return out('authorized', doc.environment === 'produccion' ? 'Emitida en ARCA' : 'Emitida en ARCA (prueba)', doc.environment === 'produccion' ? 'ok' : 'accent');
  if (doc?.status === 'pending') return out('pending', 'Emitiendo en ARCA…', 'accent');
  if (doc?.status === 'rejected') return out('rejected', 'Rechazada por ARCA', 'bad');
  if (doc?.status === 'error') return out('error', doc.cbte_nro ? 'Sin confirmar en ARCA' : 'Error al emitir en ARCA', 'bad');
  if (inv.cae) return out('manual', 'CAE cargado a mano', '');
  return out('none', 'Sin emitir en ARCA', 'muted');
}
/** Punto de venta con el que una factura pide el CAE: la Factura E usa el de exportación del emisor; A, B y C, el de siempre. null si falta. */
export const arcaPosFor = (inv, config) => (inv?.fiscal_type === 'E' ? config?.export_point_of_sale : config?.point_of_sale) || null;
/** Cliente del exterior: condición de IVA «Cliente del exterior» o un país que no es Argentina. */
export const isForeignClient = c => c?.tax_condition === 'EXTERIOR' || (!!c?.country && String(c.country).toUpperCase() !== 'AR');
let regionNames;
/** «UY» → «Uruguay» (nombre del país en español; si el navegador no lo sabe, el código). */
export function countryName(iso) {
  const k = String(iso || '').toUpperCase(); if (!/^[A-Z]{2}$/.test(k)) return '';
  try { regionNames ??= new Intl.DisplayNames(['es'], { type: 'region' }); return regionNames.of(k) || k; } catch { return k; }
}
/**
 * Renglones del bloque «Cliente» de la hoja, debajo de la razón social, el CUIT y la condición de IVA: el domicilio (si está cargado, en todas las
 * facturas) y, para clientes del exterior, su identificación tributaria y el país.
 */
export function clientPrintLines(client) {
  const addr = String(client?.address ?? '').trim(), out = addr ? [addr] : [];
  if (!isForeignClient(client)) return out;
  const taxId = String(client.foreign_tax_id ?? '').trim(), iso = String(client.country || '').toUpperCase();
  if (taxId) out.push('Identificación tributaria: ' + taxId);
  if (iso && iso !== 'AR') out.push('País: ' + countryName(iso));
  return out;
}
/** ¿El error dice que falta una columna? (Postgres 42703, PostgREST PGRST204): hay una migración sin aplicar. */
export const isMissingColumn = e => ['42703', 'PGRST204'].includes(e?.code);
/** ¿La anulación de esta factura exige nota de crédito? (CAE de producción) */
export const needsCreditNote = st => st.key === 'authorized' && st.doc?.environment === 'produccion' && st.nc?.status !== 'authorized';
/** Validación de la configuración de ARCA de un emisor: { point_of_sale, export_point_of_sale, environment }. El punto de venta de exportación es opcional. */
export function arcaConfigErrors(f) {
  const e = {}, pos = Number(String(f.point_of_sale ?? '').trim()), xs = String(f.export_point_of_sale ?? '').trim(), xpos = Number(xs);
  if (!Number.isInteger(pos) || pos < 1 || pos > 99998) e.point_of_sale = 'El punto de venta es un número entre 1 y 99998 (el de «Factura electrónica - Web Services» en ARCA).';
  if (xs && (!/^\d+$/.test(xs) || xpos < 1 || xpos > 99998)) e.export_point_of_sale = 'El punto de venta de exportación es un número entre 1 y 99998 (el de «Comprobantes de Exportación - Web Services» en ARCA). Dejalo vacío si no emitís Factura E.';
  else if (xs && xpos === pos) e.export_point_of_sale = 'El punto de venta de exportación tiene que ser distinto del de las facturas A, B y C: en ARCA son dos puntos de venta de tipos diferentes.';
  if (!['homologacion', 'produccion'].includes(f.environment)) e.environment = 'Elegí el ambiente.';
  return e;
}
/** SVG de un código QR a partir de su matriz (`{ getModuleCount(), isDark(r, c) }`), con 4 módulos de margen. */
export function qrSvg(qr) {
  const n = qr.getModuleCount(), q = 4; let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 2 * q} ${n + 2 * q}" shape-rendering="crispEdges" role="img" aria-label="Código QR de ARCA"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
// El QR se dibuja con qrcode-generator (MIT) desde jsDelivr, el mismo origen que Alpine y Basecoat (la CSP ya lo permite): versión fija,
// con integridad, y solo se carga al imprimir una factura con CAE. Sin red, la hoja muestra el link del QR en texto.
const QR_SRC = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js';
const QR_SRI = 'sha384-8FWZA6BGMXhsfO+BLtrJK0We6gg5o1JyO8xQm6peWDEUs17ACA5ziE/NIAkl9z2k';
let qrLib = null;
function loadQr() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  return (qrLib ||= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    Object.assign(el, { src: QR_SRC, integrity: QR_SRI, crossOrigin: 'anonymous', async: true });
    el.onload = () => (window.qrcode ? resolve(window.qrcode) : reject(new Error('qr')));
    el.onerror = () => { qrLib = null; el.remove(); reject(new Error('qr')); };
    document.head.appendChild(el);
  }));
}
async function qrSvgFor(url) {
  try { const make = await loadQr(), qr = make(0, 'M'); qr.addData(url, 'Byte'); qr.make(); return qrSvg(qr); } catch (_) { return ''; }
}

// ---------------------------------------------------------------- acceso a datos
/** Llamada a la Edge Function arca; los errores vuelven con el texto de la función. */
async function arcaCall(action, body) {
  const { data, error } = await db.functions.invoke('arca', { body: { action, ...body } });
  if (error) {
    const f = await functionError(error, 'arca');
    const e = new Error(f.message || error.message); e.code = f.status === 403 ? '42501' : '23514'; throw e;
  }
  return data;
}
const LINE_COLS = ['description', 'quantity', 'unit_cents', 'project_id', 'period', 'expense_id', 'kind'];
const headOf = f => ({ client_id: f.client_id, billing_entity_id: f.billing_entity_id || null, currency: f.currency, fiscal_type: f.fiscal_type, tax_pct: Number(f.tax_pct) || 0, issue_date: f.issue_date || null,
  due_date: f.due_date || null, notes: f.notes?.trim() || null, fiscal_number: f.fiscal_number?.trim() || null, cae: f.cae?.trim() || null });

const CLIENT_COLS = 'id, name, legal_name, cuit, tax_condition, country, currency, is_internal, archived_at, status';
export const realApi = {
  async load() {
    const t = tid(), q = (name, cols = '*') => db.from(name).select(cols).eq('tenant_id', t);
    // Domicilio e identificación tributaria (Factura E): si la migración 20261206000100_factura_e.sql no está aplicada, se lee sin esas columnas.
    const clientsQ = async () => { const r = await q('client', CLIENT_COLS + ', address, foreign_tax_id').order('name'); return isMissingColumn(r.error) ? q('client', CLIENT_COLS).order('name') : r; };
    const money = app().has('proyectos:fees');   // los fees de los proyectos (para lo que falta facturar): project_money, 20261218000100_no_money
    const history = (name, sort, ascending = true) => fetchAll(() => db.from(name).select('*', { count: 'exact' })
      .eq('tenant_id', t).order(sort, { ascending }).order('id'));
    const [invoices, lines, payments, clients, rawProjects, fees, rates, expenses, amounts] = await Promise.all([
      history('invoice', 'created_at', false),
      history('invoice_line', 'created_at'),
      history('payment', 'date'),
      clientsQ().then(check),
      q('project', 'id, client_id, name, kind, status, currency, start_on, end_on, archived_at').order('name').then(check),
      money ? q('project_fee', 'project_id, effective_on, fee_cents').then(check) : [],
      q('fx_rate', 'currency, on_date, rate').order('on_date').then(check),
      app().has('gastos:view') ? q('expense').eq('rebillable', true).then(check) : [],
      money ? db.rpc('project_money').then(check) : null,
    ]);
    const projects = A.withMoney(rawProjects, amounts);
    // Si la migración de entidades todavía no se aplicó, se factura como siempre (sin entidades).
    const ents = await q('billing_entity').order('name');
    // Igual con ARCA: sin la migración, la carga manual del CAE sigue funcionando.
    const [cfgs, docs] = await Promise.all([q('arca_config').order('created_at'), q('arca_document').order('created_at')]);
    return { invoices, lines, payments, clients, projects, fees, rates, expenses, entities: ents.error ? [] : ents.data,
      arcaConfigs: cfgs.error ? [] : cfgs.data, arcaDocs: docs.error ? [] : docs.data };
  },
  async saveArcaConfig(id, row) {
    return id ? check(await db.from('arca_config').update(row).eq('tenant_id', tid()).eq('id', id).select().single())
      : check(await db.from('arca_config').insert(row).select().single());
  },
  async removeArcaConfig(id) { check(await db.from('arca_config').delete().eq('tenant_id', tid()).eq('id', id)); },
  arca: arcaCall,
  async saveEntity(id, row) {
    const t = tid();
    return id ? check(await db.from('billing_entity').update(row).eq('tenant_id', t).eq('id', id).select().single())
      : check(await db.from('billing_entity').insert({ ...row, tenant_id: t }).select().single());
  },
  async removeEntity(id) { check(await db.from('billing_entity').delete().eq('tenant_id', tid()).eq('id', id)); },
  /** Los triggers de las líneas mantienen los gastos y los totales dentro de la transacción. */
  async saveDraft(f, originalLines = []) {
    return check(await db.rpc('save_invoice_draft', {
      p_invoice_id: f.id || null, p_header: headOf(f), p_lines: f.lines.map(l => pickCols(l, LINE_COLS)),
      p_expected_line_ids: originalLines.map(l => l.id),
    }));
  },
  async saveFiscal(id, v) { check(await db.from('invoice').update(v).eq('tenant_id', tid()).eq('id', id).select('id').single()); },
  async fromPeriod(projectId, period) { return check(await db.rpc('invoice_from_period', { p_project_id: projectId, p_period: period })); },
  async issue(id) { return check(await db.rpc('issue_invoice', { p_invoice_id: id })); },
  async void(id, reason) { return check(await db.rpc('void_invoice', { p_invoice_id: id, p_reason: reason })); },
  async removeDraft(id) {
    check(await db.from('invoice').delete().eq('tenant_id', tid()).eq('id', id).eq('status', 'draft').select('id').single());
  },
  async recordPayment(p) {
    return check(await db.rpc('record_payment', { p_invoice_id: p.invoice_id, p_date: p.date, p_amount_cents: p.amount_cents, p_fx_rate: p.fx_rate,
      p_method: p.method, p_reference: p.reference, p_note: p.note, p_idempotency_key: p.idempotency_key }));
  },
  async deletePayment(id) { check(await db.rpc('delete_payment', { p_payment_id: id })); },
};

// La demo aplica las mismas reglas que las RPC, entera o nada: primero valida todo y recién después escribe. Se exporta para tests/billing.test.mjs.
export const demoApi = {
  async load() {
    await delay();
    return { invoices: table('invoice').list(), lines: table('invoice_line').list(), payments: table('payment').list(), clients: table('client').list(),
      projects: table('project').list(), fees: table('project_fee').list(), rates: table('fx_rate').list(), expenses: table('expense').list(x => x.rebillable),
      entities: table('billing_entity').list(), arcaConfigs: table('arca_config').list(), arcaDocs: table('arca_document').list() };
  },
  async saveArcaConfig(id, row) {
    await delay(150); requirePerm(MANAGE, NO_PERM);
    const cur = id ? table('arca_config').get(id) : null;
    const err = Object.values(arcaConfigErrors({ ...cur, ...row }))[0]; if (err) fail(err);
    if (!id && table('arca_config').find(c => (c.billing_entity_id || null) === (row.billing_entity_id || null))) fail('Ese emisor ya tiene ARCA configurado.', '23505');
    if (!id) return table('arca_config').insert({ provider: 'wsfe', environment: 'homologacion', credentials_set_at: null, cert_expires_at: null, csr_pending_at: null,
      last_test_at: null, last_test_ok: null, last_test_message: null, export_point_of_sale: null, ...row });
    const patch = { ...row };
    if (row.environment && row.environment !== cur.environment) Object.assign(patch, { credentials_set_at: null, cert_expires_at: null, csr_pending_at: null });
    if ((row.environment && row.environment !== cur.environment) || (row.point_of_sale && Number(row.point_of_sale) !== Number(cur.point_of_sale))
      || ('export_point_of_sale' in row && (row.export_point_of_sale ?? null) !== (cur.export_point_of_sale ?? null)))
      Object.assign(patch, { last_test_at: null, last_test_ok: null, last_test_message: null });
    return table('arca_config').update(id, patch);
  },
  async removeArcaConfig(id) { await delay(150); requirePerm(MANAGE, NO_PERM); table('arca_config').remove(id); },
  /** La demo simula la Edge Function arca: homologación, sin red. Mismas validaciones (js/data/arca.js) y mismos textos. */
  async arca(action, body) {
    await delay(400); requirePerm(MANAGE, NO_PERM);
    const issuerOfCfg = c => { const e = c.billing_entity_id ? table('billing_entity').get(c.billing_entity_id) : null, s = demoSettings();
      return e ? { name: e.legal_name || e.name, cuit: e.cuit, tax_condition: e.tax_condition } : { name: s.legal_name || app().tenant?.name, cuit: s.cuit, tax_condition: s.tax_condition }; };
    if (['test', 'csr', 'save_certificate', 'clear_credentials'].includes(action)) {
      const c = table('arca_config').get(body.config_id); if (!c) fail('La configuración de ARCA no existe.', 'P0002');
      const iss = issuerOfCfg(c);
      if (action !== 'clear_credentials' && !ARCA.validCuit(iss.cuit)) fail(`Falta el CUIT de «${iss.name || 'la agencia'}» (o no es válido): cargalo en sus datos fiscales.`);
      if (action === 'clear_credentials') { table('arca_config').update(c.id, { credentials_set_at: null, cert_expires_at: null, csr_pending_at: null, last_test_at: null, last_test_ok: null, last_test_message: null }); return { ok: true }; }
      if (action === 'csr') {
        table('arca_config').update(c.id, { csr_pending_at: new Date().toISOString() });
        return { csr: `-----BEGIN CERTIFICATE REQUEST-----\nDEMO: en la demo no se genera un pedido real (CUIT ${iss.cuit}).\n-----END CERTIFICATE REQUEST-----\n`, filename: `growthfy-${iss.cuit}.csr` };
      }
      if (action === 'save_certificate') {
        if (!String(body.cert || '').trim()) fail('El archivo no es un certificado válido (.crt o .pem que descargaste de ARCA).', '22023');
        if (!body.key && !c.csr_pending_at) fail('Primero generá el pedido de certificado (CSR) o subí también la clave privada.');
        const exp = new Date(Date.now() + 2 * 365 * 864e5).toISOString();
        table('arca_config').update(c.id, { credentials_set_at: new Date().toISOString(), cert_expires_at: exp, csr_pending_at: null, last_test_at: null, last_test_ok: null, last_test_message: null });
        return { ok: true, expires_at: exp };
      }
      if (!c.credentials_set_at) fail(`Falta el certificado de ARCA de «${iss.name || 'la agencia'}».`);
      const tipo = iss.tax_condition === 'RI' ? 1 : 11, last = Math.max(0, ...table('arca_document').list(d => d.config_id === c.id && d.cbte_tipo === tipo && d.cbte_nro).map(d => d.cbte_nro));
      const r = { ok: true, message: `Conexión correcta con ARCA (homologación, simulada en la demo). Último ${ARCA.CBTE_NAME[tipo]} del punto de venta ${c.point_of_sale}: ${last || 'ninguno'}.` };
      if (c.export_point_of_sale) {   // como la Edge Function: con punto de venta de exportación también se prueba WSFEX
        const lastE = Math.max(0, ...table('arca_document').list(d => d.config_id === c.id && d.cbte_tipo === ARCA.CBTE_TIPO.invoice.E && d.point_of_sale === c.export_point_of_sale && d.cbte_nro).map(d => d.cbte_nro));
        r.message += ` Exportación: última Factura E del punto de venta ${c.export_point_of_sale}: ${lastE || 'ninguna'}.`;
      }
      table('arca_config').update(c.id, { last_test_at: new Date().toISOString(), last_test_ok: true, last_test_message: r.message });
      return r;
    }
    const kind = action === 'credit_note' ? 'credit_note' : 'invoice';
    const inv = table('invoice').get(body.invoice_id); if (!inv) fail('La factura no existe o no tenés acceso.', 'P0002');
    if (inv.fiscal_type === 'none') fail('La factura es «Sin comprobante fiscal»: no se emite en ARCA.');
    if (inv.number == null && inv.external_number) fail('Es una factura importada de otro sistema (N° externo): ya tiene su comprobante fiscal y no se emite en ARCA desde Growthfy.');
    if (inv.status === 'draft') fail('Primero emití la factura en Growthfy: ARCA autoriza comprobantes con número y líneas ya fijos.');
    if (inv.status === 'void') fail('La factura está anulada.');
    const c = table('arca_config').find(x => (x.billing_entity_id || null) === (inv.billing_entity_id || null)), iss = c ? issuerOfCfg(c) : null;
    const who = (inv.billing_entity_id ? table('billing_entity').get(inv.billing_entity_id)?.legal_name || table('billing_entity').get(inv.billing_entity_id)?.name : demoSettings().legal_name) || 'la agencia';
    if (!c) fail(`Configurá ARCA para «${who}» (punto de venta y certificado) antes de emitir.`);
    // La Factura E (exportación) usa otro servicio de ARCA (WSFEX) y su propio punto de venta.
    if (inv.fiscal_type === 'E' && kind === 'invoice' && !c.export_point_of_sale) fail(`Falta el punto de venta de exportación de «${who}»: cargalo en Entidades facturadoras → ARCA (en ARCA tiene que ser «Comprobantes de Exportación - Web Services»).`);
    if (!c.credentials_set_at) fail(`Falta el certificado de ARCA de «${who}»: cargalo en Entidades facturadoras → ARCA.`);
    const docs = table('arca_document'), orig = docs.find(d => d.invoice_id === inv.id && d.kind === 'invoice');
    let reason = null;
    if (kind === 'invoice') {
      if (orig?.status === 'authorized') return { doc: orig };
      if (!orig && String(inv.cae || '').trim()) fail('La factura ya tiene un CAE cargado a mano. Si ya la emitiste en ARCA, no la emitas de nuevo; si ese CAE está mal, borralo y guardá antes de emitir.');
    } else {
      reason = String(body.reason || '').trim();
      if (orig?.status !== 'authorized') fail('La factura no tiene CAE de ARCA: anulala directamente.');
      if (Number(inv.paid_cents) > 0) fail('La factura tiene cobros: borralos antes de anularla.');
      if (reason.length < 3) fail('Escribí el motivo de la anulación.', '22023');
    }
    const lines = table('invoice_line').list(l => l.invoice_id === inv.id), client = table('client').get(inv.client_id) || {};
    const prev = docs.find(d => d.invoice_id === inv.id && d.kind === kind);
    // punto de venta: la nota de crédito va al de su factura; la Factura E, al de exportación
    const pos = kind === 'credit_note' ? orig.point_of_sale : arcaPosFor(inv, c);
    const built = ARCA.buildRequest({ kind, invoice: inv, lines, client, issuer: iss, base_currency: demoSettings().currency, today: demoToday(), point_of_sale: pos, cbte_nro: 1, original: orig });
    const base = { invoice_id: inv.id, config_id: c.id, kind, environment: 'homologacion', provider: c.provider, cuit: iss.cuit, point_of_sale: pos, reason,
      attempts: (prev?.attempts || 0) + 1, attempted_at: new Date().toISOString(), observations: [], errors: [] };
    const save = row => (prev ? table('arca_document').update(prev.id, row) : table('arca_document').insert(row));
    if (built.error) return { doc: save({ ...base, status: 'error', cbte_tipo: ARCA.CBTE_TIPO[kind][inv.fiscal_type] || null, cbte_nro: prev?.cbte_nro || null, message: built.error }) };
    const tipo = built.cab.CbteTipo, nro = Math.max(0, ...docs.list(d => d.config_id === c.id && d.cbte_tipo === tipo && d.point_of_sale === pos && d.status === 'authorized').map(d => d.cbte_nro)) + 1;
    const cae = String(70000000000000 + Math.floor(Math.random() * 9e12)), date = built.summary.date;
    const doc = save({ ...base, status: 'authorized', cbte_tipo: tipo, cbte_nro: nro, cbte_fch: date, cae, cae_due: A.addDays(date, 10), authorized_at: new Date().toISOString(),
      message: 'Autorizada por ARCA (homologación simulada en la demo).',
      qr_url: ARCA.qrUrl(ARCA.qrPayload({ ...built.summary, cuit: iss.cuit, point_of_sale: pos, cbte_tipo: tipo, cbte_nro: nro, cae })) });
    if (kind === 'invoice') table('invoice').update(inv.id, { cae, fiscal_number: ARCA.fiscalNumber(pos, nro) });
    else {
      for (const x of table('expense').rows()) if (x.invoice_id === inv.id) x.invoice_id = null;
      table('invoice').update(inv.id, { status: 'void', notes: [inv.notes, `Anulada con la nota de crédito ${ARCA.fiscalNumber(pos, nro)} (CAE ${cae}): ${reason}`].filter(Boolean).join('\n') });
    }
    return { doc };
  },
  async saveEntity(id, row) {
    await delay(150); requirePerm(MANAGE, NO_PERM);
    const err = Object.values(entityErrors({ ...(id ? table('billing_entity').get(id) : {}), ...row }, demoToday()))[0]; if (err) fail(err);
    return id ? table('billing_entity').update(id, row) : table('billing_entity').insert({ ...row, archived_at: null });
  },
  async removeEntity(id) {
    await delay(150); requirePerm(MANAGE, NO_PERM);
    if (table('invoice').list(i => i.billing_entity_id === id).length) fail('Tiene facturas asociadas', '23503');
    table('billing_entity').remove(id);
  },
  _checkLines(lines, invoiceId, header) {
    const invs = table('invoice').rows(), all = table('invoice_line').rows().filter(l => l.invoice_id !== invoiceId);
    const used = new Set();
    const dup = duplicatedPeriod(lines);
    if (dup) fail(`«${dup.description}»: ese mes está dos veces en la factura.`);
    for (const l of lines) {
      if (l.kind === 'fee' && l.project_id && l.period && isPeriodBilled(l.project_id, l.period, all, invs))
        fail(`«${l.description}»: ese mes ya está facturado en otra factura.`);
      if (l.expense_id) {
        const x = table('expense').get(l.expense_id);
        if (!x) fail('Uno de los gastos ya no existe. Quitalo de la factura.', 'P0002');
        if (x.invoice_id && x.invoice_id !== invoiceId) fail(`El gasto «${x.description}» ya está en otra factura.`);
        if (used.has(x.id) || !x.rebillable || x.client_id !== header.client_id || x.currency !== header.currency
            || l.kind !== 'expense' || Number(l.quantity) !== 1 || Number(l.unit_cents) !== Number(x.amount_cents))
          fail('Revisá los gastos. Cada uno debe corresponder al cliente, la moneda y el importe original y aparecer una sola vez.');
        used.add(x.id);
      }
    }
  },
  async saveDraft(f, originalLines) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const err = draftError(f); if (err) fail(err);
    if (f.id && table('invoice').get(f.id)?.status !== 'draft') fail('Solo se pueden editar borradores. Para corregir una factura emitida, anulala y hacé una nueva.');
    if (f.id && originalLines) {
      const ids = table('invoice_line').list(l => l.invoice_id === f.id).map(l => l.id).sort();
      if (JSON.stringify(ids) !== JSON.stringify(originalLines.map(l => l.id).sort()))
        fail('El detalle cambió o se cargó incompleto. Actualizá Facturación y volvé a abrir el borrador.');
    }
    this._checkLines(f.lines, f.id, f);
    const detail = f.lines.map((l, i) => ({ ...pickCols(l, LINE_COLS), line_no: i + 1, amount_cents: A.lineAmount(l.quantity, l.unit_cents) }));
    const head = { ...headOf(f), ...A.invoiceTotals(detail, f.tax_pct) };
    const inv = f.id ? table('invoice').update(f.id, head)
      : table('invoice').insert({ ...head, number: null, status: 'draft', fx_rate: null, paid_cents: 0, paid_at: null });
    const lines = table('invoice_line').rows();
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i].invoice_id === inv.id) lines.splice(i, 1);
    for (const l of detail) table('invoice_line').insert({ ...l, invoice_id: inv.id });
    const now = new Set(f.lines.map(l => l.expense_id).filter(Boolean));
    for (const x of table('expense').rows()) { if (x.invoice_id === inv.id && !now.has(x.id)) x.invoice_id = null; if (now.has(x.id)) x.invoice_id = inv.id; }
    return inv.id;
  },
  async saveFiscal(id, v) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const inv = table('invoice').get(id); if (!inv) fail('No existe o no tenés acceso.', 'P0002');
    if (inv.status === 'void') fail('La factura está anulada: no se puede modificar.');
    if (arcaState(inv, table('arca_document').rows()).key === 'authorized' && ((v.cae ?? inv.cae) !== inv.cae || (v.fiscal_number ?? inv.fiscal_number) !== inv.fiscal_number))
      fail('La factura está emitida en ARCA: el CAE y el número fiscal no se cambian.');
    table('invoice').update(id, v);
  },
  async fromPeriod(projectId, period) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const p = table('project').get(projectId); if (!p) fail('No existe o no tenés acceso.', 'P0002');
    const cl = table('client').get(p.client_id);
    if (p.kind !== 'retainer') fail('Solo los proyectos mensuales se facturan por mes.');
    if (cl?.is_internal) fail('Los proyectos internos no se facturan.');
    if (!A.retainerRunsIn(p, period)) fail('El proyecto mensual no corre en ese mes.');
    if (isPeriodBilled(p.id, period, table('invoice_line').rows(), table('invoice').rows())) fail(`${feeDescription(p, period)}: ese mes ya está facturado.`);
    const fee = A.feeFor(p, period, table('project_fee').rows());
    const { fiscal_type, tax_pct } = defaultFiscal(cl.tax_condition, demoSettings().tax_condition);
    const line = { description: feeDescription(p, period), quantity: 1, unit_cents: fee, amount_cents: fee, kind: 'fee', project_id: p.id, period, expense_id: null };
    const inv = table('invoice').insert({ client_id: cl.id, number: null, status: 'draft', issue_date: null, due_date: null, currency: p.currency, fx_rate: 1, tax_pct,
      ...A.invoiceTotals([line], tax_pct), fiscal_type, fiscal_number: null, cae: null, notes: null, paid_cents: 0, paid_at: null });
    table('invoice_line').insert({ ...line, invoice_id: inv.id });
    return inv.id;
  },
  async issue(id) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const inv = table('invoice').get(id); if (!inv) fail('No existe o no tenés acceso.', 'P0002');
    if (inv.status !== 'draft') fail('La factura ya fue emitida.');
    const lines = table('invoice_line').list(l => l.invoice_id === id);
    const err = draftError({ ...inv, lines }, { issuing: true }); if (err) fail(err);
    this._checkLines(lines, id, inv);
    const issue_date = inv.issue_date || demoToday(), due_date = inv.due_date || A.addDays(issue_date, 15);
    const fx = A.rateOn(table('fx_rate').rows(), inv.currency, issue_date, demoSettings().currency);
    if (fx == null) fail(`Falta el tipo de cambio de ${inv.currency} al ${issue_date}. Cargalo en Agencia → Tipos de cambio.`);
    const number = Math.max(0, ...table('invoice').rows().map(i => Number(i.number) || 0)) + 1;
    return table('invoice').update(id, { status: 'issued', number, issue_date, due_date, fx_rate: fx, ...A.invoiceTotals(lines, inv.tax_pct) });
  },
  async void(id, reason) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const inv = table('invoice').get(id); if (!inv) fail('No existe o no tenés acceso.', 'P0002');
    if (inv.status !== 'issued') fail(inv.status === 'draft' ? 'Un borrador no se anula: eliminalo.' : 'Solo se pueden anular facturas emitidas sin cobros.');
    if (table('payment').rows().some(p => p.invoice_id === id)) fail('La factura tiene cobros: eliminalos antes de anularla.');
    if (String(reason || '').trim().length < 3) fail('Escribí el motivo de la anulación.');
    const st = arcaState(inv, table('arca_document').rows());
    if (needsCreditNote(st)) fail('La factura tiene CAE de ARCA: para anularla hay que emitir una nota de crédito («Anular con nota de crédito»).');
    if (st.key === 'pending' || (st.key === 'error' && st.doc?.cbte_nro)) fail('La emisión en ARCA quedó sin confirmar: reintentala para saber si se autorizó antes de anular la factura.');
    for (const x of table('expense').rows()) if (x.invoice_id === id) x.invoice_id = null;
    return table('invoice').update(id, { status: 'void', notes: [inv.notes, 'Anulada: ' + reason.trim()].filter(Boolean).join('\n') });
  },
  async removeDraft(id) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const inv = table('invoice').get(id); if (!inv) fail('No existe o no tenés acceso.', 'P0002');
    if (inv.status !== 'draft') fail('Solo se pueden eliminar borradores. Una factura emitida se anula.');
    for (const x of table('expense').rows()) if (x.invoice_id === id) x.invoice_id = null;
    const lines = table('invoice_line').rows();
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i].invoice_id === id) lines.splice(i, 1);
    table('invoice').remove(id);
  },
  async recordPayment(p) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const again = table('payment').find(x => x.idempotency_key === p.idempotency_key);
    if (again) return again;                                     // misma clave → mismo cobro (doble clic, reintento)
    const inv = table('invoice').get(p.invoice_id); if (!inv) fail('No existe o no tenés acceso.', 'P0002');
    const err = paymentError({ status: inv.status, amount_cents: p.amount_cents, balance_cents: A.balanceOf(inv), date: p.date, issue_date: inv.issue_date,
      fx_rate: p.fx_rate, currency: inv.currency, baseCurrency: demoSettings().currency });
    if (err) fail(err);
    if (!LABELS.payMethod[p.method]) fail('Elegí cómo te pagaron.');
    const pay = table('payment').insert({ invoice_id: inv.id, date: p.date, amount_cents: p.amount_cents, currency: inv.currency,
      fx_rate: inv.currency === demoSettings().currency ? 1 : Number(p.fx_rate), method: p.method, reference: p.reference || null, note: p.note || null, idempotency_key: p.idempotency_key });
    const paid = (Number(inv.paid_cents) || 0) + p.amount_cents, full = paid >= inv.total_cents;
    table('invoice').update(inv.id, { paid_cents: paid, status: full ? 'paid' : 'issued', paid_at: full ? new Date().toISOString() : null });
    return pay;
  },
  async deletePayment(id) {
    await delay(); requirePerm(MANAGE, NO_PERM);
    const pay = table('payment').get(id); if (!pay) fail('No existe o no tenés acceso.', 'P0002');
    const inv = table('invoice').get(pay.invoice_id);
    table('payment').remove(id);
    const paid = Math.max(0, (Number(inv.paid_cents) || 0) - pay.amount_cents);
    table('invoice').update(inv.id, { paid_cents: paid, status: inv.status === 'paid' && paid < inv.total_cents ? 'issued' : inv.status, paid_at: paid >= inv.total_cents ? inv.paid_at : null });
  },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- componente
const SEGMENTS = [
  { key: 'open', label: 'Por cobrar' }, { key: 'overdue', label: 'Vencidas' }, { key: 'draft', label: 'Borradores' },
  { key: 'paid', label: 'Cobradas' }, { key: 'void', label: 'Anuladas' }, { key: 'all', label: 'Todas' },
];
const STATUS_CLS = { draft: 'muted', issued: '', partial: 'accent', overdue: 'bad', paid: 'ok', void: 'muted' };
let lineSeq = 0;
const lineKey = () => 'l' + (++lineSeq);
const blankLine = (extra = {}) => ({ key: lineKey(), description: '', qty: '1', unit: '', kind: 'other', project_id: '', month: '', expense_id: null, ...extra });

function invoicesPage() {
  return {
    ...helpers, cfg, A, LABELS, SEGMENTS, periodLabel, fxDifference, prettyPeriods, ARCA_NAME: ARCA.CBTE_NAME,
    loaded: false, loading: false, loadError: '', busy: false, gen: 0, loadPromise: null, caeTried: false,
    invoices: [], lines: [], payments: [], clients: [], projects: [], fees: [], rates: [], expenses: [], entities: [],
    entForm: null, entSnap: '', entTried: false, entError: '',
    arcaConfigs: [], arcaDocs: [], arcaForm: null, arcaTried: false, arcaError: '', arcaMsg: '', arcaBusy: false, arcaWorking: false,
    seg: 'open', q: '', fClient: '', fMonth: '',
    form: null, snap: '', formError: '', tried: false, triedIssue: false, showTodo: true,
    pay: null, paySnap: '', payTried: false, payError: '', voidForm: { reason: '', error: '', nc: false }, ask: { title: '', desc: '', ok: '', run: null },
    print: null,

    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().has(VIEW) && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.invoices = []; this.form = null; Alpine.store('counts').invoices = null;
        for (const d of this.$root.querySelectorAll('dialog[open]')) d.close();
        maybeLoad();
      });
      window.addEventListener('gf:data-changed', e => {
        if (e.detail?.source === 'invoices') return;
        if (['invoice', 'invoice_line', 'payment', 'expense', 'client', 'project', 'project_fee', 'fx_rate', 'tenant_settings', 'billing_entity', 'arca_config'].includes(e.detail?.table)) {
          this.loaded = false; maybeLoad();
        }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'invoices' && this.loaded) this.load(); });   // refresco automático del shell
      window.addEventListener('afterprint', () => { document.body.classList.remove('gf-printing'); });
      maybeLoad();
    },

    // ---- permisos y contexto
    get canView() { return app().has(VIEW); },
    get canManage() { return app().has(MANAGE); },
    get today() { return app().today; },
    get grace() { return Number(app().settings?.alert_config?.invoice_overdue_grace_days) || 0; },
    get agency() { return app().settings || {}; },

    async load() {
      const gen = ++this.gen;
      this.loaded = true; this.loading = true; this.loadError = '';
      const run = (async () => {
        try {
          const d = await api().load();
          if (gen !== this.gen) return;
          Object.assign(this, d);
        } catch (e) {
          if (gen !== this.gen) return;
          this.loadError = 'No se pudo cargar la facturación: ' + this.msg(e);
        }
        if (gen === this.gen) { this.loading = false; this.updateCount(); }
      })();
      this.loadPromise = run;
      return run;
    },
    async ready() { if (!this.loaded) this.load(); await this.loadPromise; },
    updateCount() { const n = this.rows.filter(r => r.st === 'overdue').length; Alpine.store('counts').invoices = n || null; },

    // ---- lectura
    linesOf(id) {
      // Las líneas anteriores al editor transaccional conservan el orden de carga.
      return this.lines.filter(l => l.invoice_id === id).sort((a, b) => (a.line_no ?? Number.MAX_SAFE_INTEGER) - (b.line_no ?? Number.MAX_SAFE_INTEGER));
    },
    client(id) { return this.clients.find(c => c.id === id); },
    clientName(id) { return this.client(id)?.name || '—'; },
    project(id) { return this.projects.find(p => p.id === id); },
    entity(id) { return this.entities.find(e => e.id === id); },
    get activeEntities() { return this.entities.filter(e => !e.archived_at); },
    /** ¿Se muestra el selector de entidad? Solo si la agencia cargó alguna (o la factura ya tiene una archivada). */
    get hasEntities() { return this.activeEntities.length > 0 || !!(this.form?.billing_entity_id); },
    entityName(id) { return id ? this.entity(id)?.name || 'Entidad eliminada' : (this.agency.legal_name || app().tenant?.name || 'La agencia'); },
    statusOf(inv) { return A.invoiceDisplayStatus(inv, this.today, this.grace); },
    statusCls(st) { return STATUS_CLS[st] ?? 'muted'; },
    numText(inv) { return inv?.number != null ? '#' + String(inv.number).padStart(4, '0') : inv?.external_number ? inv.external_number : 'Borrador'; },   // external_number: factura histórica importada
    // ---- ARCA
    arcaOf(inv) { return arcaState(inv, this.arcaDocs); },
    get arcaCur() { return this.current ? this.arcaOf(this.current) : arcaState(null); },
    configFor(entityId) { return this.arcaConfigs.find(c => (c.billing_entity_id || null) === (entityId || null)) || null; },
    get curConfig() { return this.current ? this.configFor(this.current.billing_entity_id) : null; },
    /** El emisor de la factura abierta puede pedir el CAE: tiene certificado y el punto de venta que corresponde (el de exportación para la Factura E). */
    get arcaReady() { return !!this.curConfig?.credentials_set_at && !!this.arcaPos; },
    get arcaPos() { return arcaPosFor(this.current, this.curConfig); },
    /** Factura E con ARCA configurado pero sin el punto de venta de exportación del emisor. */
    get arcaNeedsExportPos() { return this.current?.fiscal_type === 'E' && !!this.curConfig?.credentials_set_at && !this.curConfig.export_point_of_sale; },
    /** ¿Se ofrece «Emitir en ARCA»? Factura emitida con comprobante A, B, C o E, sin CAE (o con un intento que falló). */
    get canEmitArca() {
      const inv = this.current, st = this.arcaCur;
      return this.canManage && !!inv && !(inv.number == null && inv.external_number) && ['issued', 'paid'].includes(inv.status) && ['A', 'B', 'C', 'E'].includes(inv.fiscal_type) && ['none', 'rejected', 'error', 'pending'].includes(st.key);
    },
    get arcaNeedsNc() { return needsCreditNote(this.arcaCur); },
    arcaEnvText(env) { return env === 'produccion' ? 'Producción' : 'Homologación (prueba)'; },
    arcaFiscal(st) { return st.doc ? ARCA.fiscalNumber(st.doc.point_of_sale, st.doc.cbte_nro) : ''; },
    arcaIssues(doc) { return [...(doc?.errors || []), ...(doc?.observations || [])]; },
    async emitArca() {
      const inv = this.current; if (!inv || this.arcaWorking) return;
      this.arcaWorking = true;
      try {
        const r = await api().arca('emit', { invoice_id: inv.id });
        emitChange('invoice', 'invoices'); await this.load(); this.reopen(inv.id);
        const d = r?.doc;
        if (d?.status === 'authorized') app().toast('success', 'Emitida en ARCA', `${ARCA.CBTE_NAME[d.cbte_tipo] || 'Factura'} ${ARCA.fiscalNumber(d.point_of_sale, d.cbte_nro)} · CAE ${d.cae}`);
        else app().toast('error', 'ARCA no autorizó la factura', d?.message || 'Revisá el detalle en la factura.');
      } catch (e) { app().toast('error', 'No se pudo emitir en ARCA', this.explain(e)); await this.load(); this.reopen(inv.id); }
      this.arcaWorking = false;
    },
    fiscalText(inv) {
      if (!inv || inv.fiscal_type === 'none') return 'Sin comprobante fiscal';
      return 'Factura ' + inv.fiscal_type + (inv.fiscal_number ? ' ' + inv.fiscal_number : '');
    },
    dueText(r) {
      if (!r?.due_date || ['draft', 'void', 'paid'].includes(r.st)) return '';
      const d = A.dayNum(r.due_date) - A.dayNum(this.today);
      if (d < 0) return d === -1 ? 'Venció ayer' : `Vencida hace ${-d} días`;
      if (d === 0) return 'Vence hoy';
      return d === 1 ? 'Vence mañana' : `Vence en ${d} días`;
    },
    get rows() {
      const names = new Map(this.clients.map(c => [c.id, c.name]));
      return this.invoices.map(inv => ({ ...inv, st: this.statusOf(inv), client_name: names.get(inv.client_id) || '—', balance: A.balanceOf(inv),
        late: A.daysOverdue(inv, this.today) }))
        .sort((a, b) => (b.issue_date || '9999').localeCompare(a.issue_date || '9999') || (b.number || 0) - (a.number || 0) || String(b.created_at).localeCompare(String(a.created_at)));
    },
    inSeg(r, seg) {
      if (seg === 'open') return ['issued', 'partial', 'overdue'].includes(r.st);
      if (seg === 'all') return true;
      return r.st === seg;
    },
    segCount(seg) { return this.rows.filter(r => this.inSeg(r, seg)).length; },
    get shown() {
      const q = this.q.trim().toLowerCase();
      return this.rows.filter(r => {
        if (!this.inSeg(r, this.seg)) return false;
        if (this.fClient && r.client_id !== this.fClient) return false;
        if (this.fMonth && (r.issue_date || String(r.created_at || '').slice(0, 10)).slice(0, 7) !== this.fMonth) return false;
        return !q || [r.client_name, r.billing_entity_id ? this.entity(r.billing_entity_id)?.name || '' : '', r.number != null ? String(r.number) : '', this.numText(r), r.fiscal_number || '', this.client(r.client_id)?.legal_name || ''].join(' ').toLowerCase().includes(q);
      }).sort((a, b) => this.seg === 'overdue' || this.seg === 'open' ? (a.due_date || '').localeCompare(b.due_date || '') : 0);
    },
    /** Totales de la lista filtrada, por moneda (nunca mezcladas) y convertidos. Las anuladas no suman. */
    get listTotals() {
      const live = this.shown.filter(r => r.st !== 'void');
      const total = this.byCurrency(live, r => r.total_cents), balance = this.byCurrency(live.filter(r => r.st !== 'draft'), r => r.balance);
      return { total, balance, converted: this.converted(total, this.today), convertedBalance: this.converted(balance, this.today), n: live.length };
    },
    get monthOptions() {
      const set = new Set(this.invoices.map(r => (r.issue_date || String(r.created_at || '').slice(0, 10)).slice(0, 7)).filter(Boolean));
      return [...set].sort().reverse().map(m => ({ key: m, label: periodLabel(m + '-01') }));
    },
    get filtersActive() { return !!(this.q || this.fClient || this.fMonth); },
    clearFilters() { this.q = ''; this.fClient = ''; this.fMonth = ''; },
    get clientChoices() { return [{ id: '', label: 'Todos los clientes' }, ...this.billedClients.map(c => ({ id: c.id, label: c.name }))]; },
    get monthChoices() { return [{ id: '', label: 'Todos los meses' }, ...this.monthOptions.map(m => ({ id: m.key, label: m.label }))]; },
    get billedClients() { const ids = new Set(this.invoices.map(i => i.client_id)); return this.clients.filter(c => ids.has(c.id)); },
    get activeClients() { return this.clients.filter(c => !c.is_internal && !c.archived_at); },

    // ---- KPIs (nunca se suman monedas distintas: una línea por moneda y el total convertido aparte)
    byCurrency(list, f) {
      const m = new Map(); for (const x of list) { const v = f(x); if (v) m.set(x.currency, (m.get(x.currency) || 0) + v); }
      return [...m].map(([currency, cents]) => ({ currency, cents })).sort((a, b) => (b.currency === base()) - (a.currency === base()) || a.currency.localeCompare(b.currency));
    },
    converted(groups, date) {
      const to = cfg.REPORT_CURRENCY || base(); let total = 0, missing = [];
      for (const g of groups) { const v = A.convert(g.cents, g.currency, to, { rates: this.rates, date, base: base() }); if (v == null) missing.push(g.currency); else total += v; }
      return { currency: to, cents: total, missing };
    },
    get kpi() {
      const open = this.rows.filter(r => this.inSeg(r, 'open')), late = open.filter(r => r.st === 'overdue');
      const month = A.periodOf(this.today).slice(0, 7), paidMonth = this.payments.filter(p => String(p.date).slice(0, 7) === month);
      const receivable = this.byCurrency(open, r => r.balance), overdue = this.byCurrency(late, r => r.balance), collected = this.byCurrency(paidMonth, p => p.amount_cents);
      return { receivable, overdue, collected, open: open.length, late: late.length, paidCount: paidMonth.length, drafts: this.rows.filter(r => r.st === 'draft').length,
        receivableTotal: this.converted(receivable, this.today), overdueTotal: this.converted(overdue, this.today), collectedTotal: this.converted(collected, this.today) };
    },
    /** ¿Conviene mostrar el total convertido? Con más de una moneda, o con una que no es la de reporte. */
    showTotal(groups, t) { return groups.length > 1 || (groups.length === 1 && groups[0].currency !== t.currency); },
    /** Total convertido para un pie: el «≈» va pegado a la cifra (espacio duro) para que nunca quede colgado al final del renglón.
     *  `short` (pies de KPI): sin «en total», así entra en un renglón también en el 2×2 del teléfono. */
    totalFoot(t, short = false) {
      if (t.missing.length) return 'Falta el tipo de cambio de ' + t.missing.join(', ');
      return '≈\u00a0' + this.fmtCentsShort(t.cents, t.currency).replace(/ /g, '\u00a0') + (short ? '' : ' en total');
    },
    /** Teléfono: la cifra principal de la tarjeta. Si la factura está por cobrar, el saldo (lo que responde a «Por cobrar»); si no, el total. */
    phoneMain(r) { return this.isOpenRow(r) ? r.balance : r.total_cents; },
    /** Teléfono: el total como contexto, solo cuando hubo cobros parciales y el saldo ya no es el total. */
    phoneSub(r) { return this.isOpenRow(r) && r.balance !== r.total_cents ? 'de ' + this.fmtCents(r.total_cents, r.currency) : ''; },
    isOpenRow(r) { return ['issued', 'partial', 'overdue'].includes(r.st); },
    /** Pie de la lista en el teléfono: en Por cobrar y Vencidas manda el saldo; en el resto, el total. */
    get footBalance() { return ['open', 'overdue'].includes(this.seg); },

    // ---- por facturar
    /** Módulo Horas encendido. Apagado: no se ofrece el tipo de línea «Horas» (una línea que ya lo tiene lo conserva). */
    get hoursOn() { void app().settings; return app().hoursOn; },   // lee settings para que la vista se entere cuando se prende o apaga el módulo
    get todo() { return unbilledPeriods({ projects: this.projects, clients: this.clients, invoices: this.invoices, lines: this.lines, fees: this.fees, today: this.today }); },
    get todoExpenses() { return pendingExpenses({ expenses: this.expenses, clients: this.clients.filter(c => !c.is_internal) }); },
    get todoCount() { return this.todo.length + this.todoExpenses.length; },
    async createFromPeriod(t) {
      if (!this.canManage) return app().toast('error', NO_PERM);
      if (this.busy) return;
      this.busy = true;
      try {
        const id = await api().fromPeriod(t.project_id, t.period);
        app().toast('success', 'Borrador creado', `${t.client_name} · ${t.name} — ${periodLabel(t.period)}`);
        emitChange('invoice', 'invoices'); await this.load(); this.openInvoice(id);
      } catch (e) { app().toast('error', 'No se pudo crear el borrador', this.explain(e)); }
      this.busy = false;
    },
    async billExpenses(g) {
      await this.openCreate({ client_id: g.client_id });
      if (!this.form || this.form.client_id !== g.client_id) return;
      this.form.currency = g.currency;
      this.form.lines = g.items.map(x => this.toFormLine(expenseLine(x)));
      this.snap = JSON.stringify(this.form);
    },

    // ---- formulario de factura
    toFormLine(l) {
      return { key: lineKey(), id: l.id || null, description: prettyPeriods(l.description || ''), qty: String(l.quantity ?? 1).replace('.', ','), unit: A.centsToInput(l.unit_cents, 2),
        kind: l.kind || 'other', project_id: l.project_id || '', month: l.period ? l.period.slice(0, 7) : '', expense_id: l.expense_id || null };
    },
    fromFormLine(l) {
      const quantity = parseQty(l.qty), unit_cents = A.toCents(l.unit);
      return { description: l.description.trim(), quantity, unit_cents, amount_cents: quantity != null && unit_cents != null ? A.lineAmount(quantity, unit_cents) : 0,
        kind: l.kind, project_id: l.project_id || null, period: l.month ? l.month + '-01' : null, expense_id: l.expense_id || null };
    },
    lineAmountOf(l) { const q = parseQty(l.qty), u = A.toCents(l.unit); return q != null && u != null ? A.lineAmount(q, u) : 0; },
    get formLines() { return this.form ? this.form.lines.map(l => this.fromFormLine(l)) : []; },
    get totals() { return A.invoiceTotals(this.formLines, this.form?.tax_pct); },
    get current() { return this.form?.id ? this.rows.find(r => r.id === this.form.id) : null; },
    get isDraft() { return !this.form?.id || this.current?.status === 'draft'; },
    get editable() { return this.canManage && this.isDraft; },
    get caeBad() { return this.caeTried && !!this.form?.cae.trim() && !/^\d{14}$/.test(this.form.cae.trim()); },
    get fiscalEditable() { return this.canManage && this.current && ['issued', 'paid'].includes(this.current.status); },
    get dirty() { return !!this.form && JSON.stringify(this.form) !== this.snap; },
    /** Errores por campo (se recalculan mientras se escribe, una vez que se intentó guardar o emitir). */
    get errs() {
      if (!this.tried || !this.form || !this.editable) return {};
      const f = { ...this.form, lines: this.formLines }, e = draftFieldErrors(f, { issuing: this.triedIssue });
      if (duplicatedPeriod(f.lines)) e.dup = 'Hay un mes de fee repetido en la factura.';
      return e;
    },
    get errCount() { return Object.keys(this.errs).length; },
    get errSummary() { const v = Object.values(this.errs); return v[0] + (v.length > 1 ? ` (y ${v.length - 1} más para revisar)` : ''); },
    lineErr(i) { return Object.entries(this.errs).filter(([k]) => k.startsWith('l' + i + '_')).map(([, message]) => message).join(' '); },
    showError() { focusFirstError(this.$refs.drawer); },
    /** Marca los campos con error, lleva la vista al primero y devuelve false; true si no hay nada que corregir. */
    validate(issuing = false) {
      this.tried = true; this.triedIssue = issuing; this.formError = '';
      if (!this.errCount) return true;
      this.$nextTick(() => this.showError());
      return false;
    },
    get formPayments() { return this.form?.id ? this.payments.filter(p => p.invoice_id === this.form.id).sort((a, b) => a.date.localeCompare(b.date)) : []; },
    get formProjects() { return this.projects.filter(p => p.client_id === this.form?.client_id && !p.archived_at); },
    get formExpenses() {
      if (!this.form) return [];
      const inForm = new Set(this.form.lines.map(l => l.expense_id).filter(Boolean));
      return this.expenses.filter(x => x.rebillable && x.client_id === this.form.client_id && x.currency === this.form.currency && !inForm.has(x.id) && (!x.invoice_id || x.invoice_id === this.form.id));
    },
    expenseOf(id) { return this.expenses.find(x => x.id === id); },
    get lockedReason() {
      if (!this.form?.id || this.isDraft) return '';
      if (!this.canManage) return '';
      return this.current?.status === 'void' ? 'Factura anulada: no se puede modificar.' : 'Emitida: las líneas y los importes ya no cambian. Para corregirla, anulala y hacé una nueva.';
    },

    blankForm(client_id = '') {
      const f = { id: null, client_id: '', billing_entity_id: '', currency: base(), fiscal_type: 'B', tax_pct: 21, issue_date: '', due_date: '',
        notes: '', fiscal_number: '', cae: '', lines: [] };
      if (client_id) this.applyClient(f, client_id);
      return f;
    },
    applyClient(f, id) {
      const c = this.client(id); f.client_id = id;
      if (!c) return;
      f.currency = c.currency || base();
      Object.assign(f, defaultFiscal(c.tax_condition, this.issuerTax(f.billing_entity_id)));
      for (const l of f.lines) if (l.project_id && this.project(l.project_id)?.client_id !== id) l.project_id = '';
    },
    onClient(id) { this.applyClient(this.form, id); },
    /** Condición fiscal de quien factura: la de la entidad elegida o, sin entidad, la de la agencia. */
    issuerTax(entityId) { return (entityId && this.entity(entityId)?.tax_condition) || this.agency.tax_condition; },
    onEntity(id) {
      this.form.billing_entity_id = id;
      const c = this.client(this.form.client_id);
      if (c) { Object.assign(this.form, defaultFiscal(c.tax_condition, this.issuerTax(id))); }   // A/B/C cambia según quién factura
    },
    onFiscalType(t) { this.form.fiscal_type = t; const tax = taxForType(t, this.form.tax_pct); if (tax != null) this.form.tax_pct = tax; },
    onIssueDate(d) { const prev = this.form.issue_date; this.form.issue_date = d; if (d && (!this.form.due_date || this.form.due_date === A.addDays(prev || d, 15) || this.form.due_date < d)) this.form.due_date = A.addDays(d, 15); },
    addLine() { this.form.lines.push(blankLine({ kind: this.form.lines.length ? 'other' : 'fee' })); this.$nextTick(() => this.$root.querySelector(`[data-line="${this.form.lines.at(-1).key}"] input`)?.focus()); },
    removeLine(i) { this.form.lines.splice(i, 1); },
    addExpense(x) { this.form.lines.push(this.toFormLine(expenseLine(x))); },
    addAllExpenses() { for (const x of this.formExpenses) this.addExpense(x); },
    onLineProject(l) {
      const p = this.project(l.project_id);
      if (p?.kind === 'retainer' && l.kind === 'fee') {
        l.month ||= this.today.slice(0, 7);
        const period = l.month + '-01';
        if (!l.description.trim()) l.description = feeDescription(p, period);
        if (!l.unit) l.unit = A.centsToInput(A.feeFor(p, period, this.fees), 2);
      }
    },

    async openInvoice(id) {
      await this.ready();
      const inv = this.invoices.find(i => i.id === id);
      if (!inv) return app().toast('error', 'No se encontró la factura', 'Puede que se haya eliminado o que no tengas acceso.');
      this.form = { id: inv.id, client_id: inv.client_id, billing_entity_id: inv.billing_entity_id || '', currency: inv.currency, fiscal_type: inv.fiscal_type, tax_pct: Number(inv.tax_pct) || 0,
        issue_date: inv.issue_date || '', due_date: inv.due_date || '', notes: inv.notes || '', fiscal_number: inv.fiscal_number || '', cae: inv.cae || '',
        lines: this.linesOf(inv.id).map(l => this.toFormLine(l)) };
      this.snap = JSON.stringify(this.form); this.formError = ''; this.tried = false; this.caeTried = false;
      this.openDrawer();
    },
    async openCreate({ client_id = '', project_id = '', period = '' } = {}) {
      await this.ready();
      if (!this.canManage) { app().toast('error', NO_PERM, 'Pedile a quien administra la agencia el permiso de facturación.'); return; }
      const p = project_id ? this.project(project_id) : null;
      const f = this.blankForm(client_id || p?.client_id || '');
      if (p) {
        if (p.currency) f.currency = p.currency;
        const per = period ? A.periodOf(period) : (p.kind === 'retainer' ? A.periodOf(this.today) : '');
        if (p.kind === 'retainer' && per) f.lines.push(this.toFormLine({ description: feeDescription(p, per), quantity: 1, unit_cents: A.feeFor(p, per, this.fees), kind: 'fee', project_id: p.id, period: per }));
        else f.lines.push(this.toFormLine({ description: p.name, quantity: 1, unit_cents: null, kind: 'other', project_id: p.id }));
      } else f.lines.push(blankLine());
      this.form = f; this.snap = JSON.stringify(f); this.formError = ''; this.tried = false; this.caeTried = false;
      this.openDrawer();
      if (!f.client_id) this.$nextTick(() => document.getElementById('inv-client')?.focus());
    },
    openDrawer() { const d = this.$refs.drawer; guardDialog(d, () => this.dirty && this.editable); if (!d.open) d.showModal(); },
    async closeDrawer() { return closeGuarded(this.$refs.drawer); },

    explain(e) {
      if (isDenied(e)) return NO_PERM;
      if (e?.code === 'PGRST202' && /save_invoice_draft/.test(e.message || ''))
        return 'El servidor necesita una actualización para guardar borradores. Tu edición sigue abierta.';
      if (e?.code === '23505' && /period|invoice_line/i.test(e?.message || '')) return 'Ese mes ya está facturado en otra factura.';
      if (e?.code === '23505' && /idempotency/i.test(e?.message || '')) return 'Ese cobro ya se registró.';
      if (/gross_income|activity_start/.test(e?.message || '') && (e?.code === 'PGRST204' || e?.code === '42703')) {
        console.warn('Falta aplicar la migración 20261205000100_invoice_issuer_data.sql en Supabase.');
        return 'Falta aplicar la actualización de la base: Ingresos Brutos e inicio de actividades. Avisá a quien administra el sistema.';
      }
      if (/export_point_of_sale/.test(e?.message || '') && isMissingColumn(e)) {
        console.warn('Falta aplicar la migración 20261206000100_factura_e.sql en Supabase.');
        return 'Falta aplicar la actualización de la base para guardar el punto de venta de exportación (Factura E). Avisá a quien administra el sistema.';
      }
      return this.missingFeature(e, 'billing') || this.msg(e);
    },

    /** Guarda el borrador y devuelve su id (o null si hubo error). */
    async saveDraft({ quiet = false } = {}) {
      if (this.busy) return null;   // un segundo clic no duplica el borrador
      if (!this.editable) return this.form?.id || null;
      const f = { ...this.form, lines: this.formLines };
      if (!this.validate(false)) return null;
      this.busy = true; this.formError = '';
      try {
        // El detalle que se abrió, incluso si otra pantalla refrescó los datos mientras se editaba.
        const prev = f.id ? JSON.parse(this.snap).lines : [];
        const id = await api().saveDraft(f, prev);
        this.form.id = id;
        emitChange('invoice', 'invoices', { expenses: f.lines.some(l => l.expense_id) || prev.some(l => l.expense_id) });
        await this.load();
        if (this.loadError || this.loading || !this.invoices.some(inv => inv.id === id)) {
          // No reconstruir el formulario con datos viejos ni seguir con la emisión.
          this.formError = 'El borrador se guardó. Actualizá Facturación y volvé a abrirlo para comprobar el detalle antes de emitir.';
          app().toast('error', 'No se pudo verificar el borrador', this.formError);
          this.busy = false; return null;
        }
        this.reopen(id);
        if (!quiet) app().toast('success', 'Borrador guardado', this.clientName(f.client_id));
        this.busy = false; return id;
      } catch (e) { this.fail('No se pudo guardar el borrador', e); }
      this.busy = false; return null;
    },
    /** Error de guardado (red o base): toast y resumen en el pie. */
    fail(title, e) { this.formError = this.explain(e); app().toast('error', title, this.formError); },
    reopen(id) {
      const inv = this.invoices.find(i => i.id === id); if (!inv) return;
      const keepError = this.formError;
      this.form = { ...this.form, id, lines: this.linesOf(id).map(l => this.toFormLine(l)), issue_date: inv.issue_date || this.form.issue_date || '',
        due_date: inv.due_date || this.form.due_date || '', fiscal_number: inv.fiscal_number || '', cae: inv.cae || '', notes: inv.notes || '' };
      this.snap = JSON.stringify(this.form); this.formError = keepError;
    },
    askIssue() {
      const f = { ...this.form, lines: this.formLines };
      if (!this.validate(true)) return;
      const t = A.invoiceTotals(f.lines, f.tax_pct);
      this.confirm('¿Emitir la factura?', `${this.clientName(f.client_id)} · ${this.fmtCents(t.total_cents, f.currency)}. Se le asigna el próximo número interno y ya no se pueden cambiar las líneas.`
        + (f.fiscal_type !== 'none' ? ' Después cargá el número del comprobante y el CAE desde ARCA o tu sistema de facturación.' : ''), 'Emitir', () => this.issue(), false);
    },
    async issue() {
      const id = this.dirty || !this.form.id ? await this.saveDraft({ quiet: true }) : this.form.id;
      if (!id) return;
      this.busy = true;
      try {
        const inv = await api().issue(id);
        emitChange('invoice', 'invoices'); await this.load(); this.reopen(id);
        app().toast('success', 'Factura emitida', `${this.numText(inv)} · ${this.clientName(inv.client_id)}`);
      } catch (e) { this.fail('No se pudo emitir la factura', e); }
      this.busy = false;
    },
    async saveFiscal() {
      const v = { fiscal_number: this.form.fiscal_number.trim() || null, cae: this.form.cae.trim() || null, notes: this.form.notes.trim() || null };
      this.caeTried = true;
      if (v.cae && !/^\d{14}$/.test(v.cae)) { this.formError = ''; this.$nextTick(() => this.showError()); return; }
      this.formError = '';
      this.busy = true; this.formError = '';
      try { await api().saveFiscal(this.form.id, v); emitChange('invoice', 'invoices'); await this.load(); this.reopen(this.form.id); app().toast('success', 'Datos fiscales guardados'); }
      catch (e) { this.fail('No se pudieron guardar los datos fiscales', e); }
      this.busy = false;
    },
    askVoid() { this.voidForm = { reason: '', error: '', nc: this.arcaNeedsNc }; this.$refs.voidDialog.showModal(); this.$nextTick(() => document.getElementById('void-reason')?.focus()); },
    async confirmVoid() {
      const reason = this.voidForm.reason.trim();
      if (reason.length < 3) { this.voidForm.error = 'Escribí el motivo de la anulación.'; this.$nextTick(() => document.getElementById('void-reason')?.focus()); return; }
      this.busy = true; this.voidForm.error = '';
      try {
        if (this.voidForm.nc) {
          const d = (await api().arca('credit_note', { invoice_id: this.form.id, reason }))?.doc;
          emitChange('invoice', 'invoices', { expenses: true }); await this.load(); this.reopen(this.form.id);
          if (d?.status !== 'authorized') { this.voidForm.error = d?.message || 'ARCA no autorizó la nota de crédito.'; app().toast('error', 'ARCA no autorizó la nota de crédito', this.voidForm.error); this.busy = false; return; }
          this.$refs.voidDialog.close();
          app().toast('success', 'Factura anulada con nota de crédito', `${ARCA.CBTE_NAME[d.cbte_tipo]} ${ARCA.fiscalNumber(d.point_of_sale, d.cbte_nro)} · CAE ${d.cae}`);
          this.busy = false; return;
        }
        await api().void(this.form.id, reason);
        this.$refs.voidDialog.close(); emitChange('invoice', 'invoices', { expenses: true }); await this.load(); this.reopen(this.form.id);
        app().toast('success', 'Factura anulada', 'Los meses y gastos que tenía vuelven a quedar por facturar.');
      } catch (e) { this.voidForm.error = this.explain(e); app().toast('error', 'No se pudo anular la factura', this.voidForm.error); }
      this.busy = false;
    },
    askDelete() {
      this.confirm('¿Eliminar el borrador?', 'Se borra con sus líneas. Los gastos que tenía vuelven a quedar pendientes de re-facturar.', 'Eliminar', async () => {
        this.busy = true;
        try { await api().removeDraft(this.form.id); emitChange('invoice', 'invoices', { expenses: true }); this.$refs.drawer.close(); this.form = null; await this.load(); app().toast('success', 'Borrador eliminado'); }
        catch (e) { this.fail('No se pudo eliminar el borrador', e); }
        this.busy = false;
      });
    },
    duplicate() {
      if (!this.canManage) return app().toast('error', NO_PERM);
      const src = this.form, copy = this.blankForm(src.client_id);
      Object.assign(copy, { currency: src.currency, fiscal_type: src.fiscal_type, tax_pct: src.tax_pct, notes: '' });
      // Los meses de fee y los gastos ya facturados no se copian (no pueden estar en dos facturas): esas líneas pasan a «Otro».
      copy.lines = src.lines.map(l => ({ ...l, key: lineKey(), id: null, month: '', expense_id: null, kind: l.kind === 'fee' || l.kind === 'expense' ? 'other' : l.kind }));
      this.form = copy; this.snap = JSON.stringify({ ...copy, lines: [] }); this.formError = ''; this.tried = false;
      app().toast('info', 'Copia lista para editar', 'Sin meses de fee ni gastos vinculados. Guardala como borrador.');
    },

    // ---- cobros
    openPay() {
      const inv = this.current; if (!inv || !this.canManage) return;
      const date = this.today, rate = A.rateOn(this.rates, inv.currency, date, base());
      this.pay = { invoice: inv, key: crypto.randomUUID(), amount: A.centsToInput(inv.balance, 2), date, method: 'transfer', reference: '', note: '',
        fx: rate == null ? '' : String(rate).replace('.', ','), fxTouched: false };
      this.paySnap = this.payKey; this.payTried = false; this.payError = '';
      guardDialog(this.$refs.payDialog, () => this.payDirty);
      this.$refs.payDialog.showModal();
      this.$nextTick(() => document.getElementById('pay-amount')?.select());
    },
    get payKey() { const { invoice, key, ...rest } = this.pay || {}; return JSON.stringify(rest); },
    get payDirty() { return !!this.pay && this.payKey !== this.paySnap; },
    async closePay() { return closeGuarded(this.$refs.payDialog); },
    onPayDate(d) { this.pay.date = d; if (!this.pay.fxTouched) { const r = A.rateOn(this.rates, this.pay.invoice.currency, d, base()); this.pay.fx = r == null ? '' : String(r).replace('.', ','); } },
    get payAmount() { return this.pay ? A.toCents(this.pay.amount) : null; },
    get payRate() { return this.pay ? parseQty(this.pay.fx) : null; },
    get payIsFx() { return !!this.pay && this.pay.invoice.currency !== base(); },
    get payOver() { const a = this.payAmount; return !!this.pay && a != null && a > this.pay.invoice.balance; },
    /** Errores del cobro: el sobrepago se avisa mientras se escribe; el resto, al intentar registrar. */
    get payErrs() {
      if (!this.pay) return {};
      const inv = this.pay.invoice, all = paymentFieldErrors({ status: inv.status, amount_cents: this.payAmount, balance_cents: inv.balance, date: this.pay.date,
        issue_date: inv.issue_date, fx_rate: this.payRate, currency: inv.currency, baseCurrency: base() });
      if (all.amount && this.payOver) all.amount = `Supera el saldo: el máximo es ${this.fmtCents(inv.balance, inv.currency)}.`;
      return this.payTried ? all : (this.payOver ? { amount: all.amount } : {});
    },
    get payErrCount() { return Object.keys(this.payErrs).length; },
    get payDiff() { return this.payIsFx && !this.payErrs.amount ? fxDifference(this.payAmount || 0, this.payRate, this.pay.invoice.fx_rate) : null; },
    /** «+$ 17.424 (ganancia)» / «−$ 2.000 (pérdida)». */
    diffText(d) { return d == null ? '' : (d > 0 ? '+' : '−') + this.fmtCents(Math.abs(d), cfg.CURRENCY) + (d > 0 ? ' (ganancia)' : d < 0 ? ' (pérdida)' : ''); },
    focusPayError() { focusFirstError(this.$refs.payDialog); },
    useBalance() { this.pay.amount = A.centsToInput(this.pay.invoice.balance, 2); },
    async savePay() {
      if (this.busy) return;
      this.payTried = true; this.payError = '';
      if (this.payErrCount) { this.$nextTick(() => focusFirstError(this.$refs.payDialog)); return; }
      const p = this.pay, inv = p.invoice, amount_cents = this.payAmount;
      this.busy = true;
      try {
        await api().recordPayment({ invoice_id: inv.id, date: p.date, amount_cents, fx_rate: this.payIsFx ? this.payRate : 1, method: p.method,
          reference: p.reference.trim() || null, note: p.note.trim() || null, idempotency_key: p.key });
        this.paySnap = this.payKey; this.$refs.payDialog.close(); emitChange('payment', 'invoices'); await this.load(); this.reopen(inv.id);
        const after = this.current;
        app().toast('success', after?.status === 'paid' ? 'Factura cobrada' : 'Cobro registrado', `${this.fmtCents(amount_cents, inv.currency)} · ${this.numText(inv)} · ${this.clientName(inv.client_id)}`);
      } catch (e) { this.payError = this.explain(e); app().toast('error', 'No se pudo registrar el cobro', this.payError); }
      this.busy = false;
    },
    askDeletePayment(p) {
      this.confirm('¿Eliminar este cobro?', `${this.fmtCents(p.amount_cents, p.currency)} del ${this.fmtShort(p.date, true)}. El saldo de la factura vuelve a quedar pendiente.`, 'Eliminar cobro', async () => {
        this.busy = true;
        try { await api().deletePayment(p.id); emitChange('payment', 'invoices'); await this.load(); this.reopen(this.form.id); app().toast('success', 'Cobro eliminado'); }
        catch (e) { this.fail('No se pudo eliminar el cobro', e); }
        this.busy = false;
      });
    },

    // ---- confirmaciones
    confirm(title, desc, ok, run, destructive = true) { this.ask = { title, desc, ok, run, destructive }; this.$refs.ask.showModal(); },
    async askOk() { const run = this.ask.run; this.$refs.ask.close(); if (run) await run(); },

    // ---- vista para imprimir (factura o recibo de un cobro)
    async printDoc(paymentId = null) {
      const inv = this.current; if (!inv) return;
      const payment = paymentId ? this.payments.find(p => p.id === paymentId) : null;
      const ag = this.issuerFor(inv), label = docLabel(inv);
      this.print = { issuerLines: issuerLines(ag), clientLines: clientPrintLines(this.client(inv.client_id)), fx: payment ? '' : fxLine(inv, base()), inv, client: this.client(inv.client_id) || {}, lines: printLines(this.linesOf(inv.id), inv),
        payments: this.formPayments, payment, agency: ag, layout: printLayout(inv, payment ? null : this.arcaOf(inv).doc), mark: brandMark(ag), contacts: contactLines(ag), label, qr: '',
        pay: payment ? null : howToPay(inv, ag),
        pageCss: pageFooterCss(`${ag.name} · ${payment ? 'Recibo de ' : ''}${label}`, '14mm 14mm 18mm') };
      // Los diálogos modales quedan en la capa superior aunque se oculten con CSS: se cierran para imprimir y el detalle se vuelve a abrir después.
      const drawer = this.$refs.drawer, reopen = drawer.open;
      for (const d of this.$root.querySelectorAll('dialog[open]')) d.close();   // se cierran por código: el cambio sin guardar sigue en `form`
      document.body.classList.add('gf-printing');
      if (this.print.mark.kind === 'logo') await preloadImage(this.print.mark.url);
      if (this.print.layout.arca?.qr_url) this.print.qr = await qrSvgFor(this.print.layout.arca.qr_url);
      await this.$nextTick(() => {});
      window.print();
      setTimeout(() => { document.body.classList.remove('gf-printing'); if (reopen && !drawer.open) drawer.showModal(); }, 0);
    },
    /** El emisor de una factura como lo muestra la hoja: la entidad facturadora o la agencia, cada uno con sus Ingresos Brutos e inicio de actividades. */
    issuerFor(inv) {
      const ag = { ...docAgency(app().tenant, this.agency), gross_income: this.agency.gross_income || '', activity_start: this.agency.activity_start || '' };
      return issuerOf(ag, inv.billing_entity_id ? this.entity(inv.billing_entity_id) || null : null);
    },
    /** Aviso junto al estado de ARCA: a la hoja de esta factura fiscal le faltan datos del emisor (no frena la impresión). */
    get issuerWarning() {
      const inv = this.current; if (!inv) return '';
      return issuerDataWarning(printLayout(inv, this.arcaOf(inv).doc), this.issuerFor(inv), inv.billing_entity_id ? this.entity(inv.billing_entity_id)?.name || '' : '');
    },
    /** Lleva a donde se cargan esos datos: la ficha de la entidad o Configuración. */
    async fixIssuerData() {
      const e = this.current?.billing_entity_id ? this.entity(this.current.billing_entity_id) : null;
      if (e) { this.openEntities(); this.editEntity(e); this.$nextTick(() => document.getElementById('ent-iibb')?.focus()); return; }
      await app().go('agency');
    },
    /** Símbolo de la moneda para etiquetas («$», «US$»); nunca el código pelado. */
    curLabel(c) { return { ARS: '$', USD: 'US$', EUR: '€' }[c] || c; },
    // ---- entidades facturadoras
    openEntities() { this.entForm = null; this.entError = ''; this.arcaForm = null; if (!this.$refs.entDialog.open) this.$refs.entDialog.showModal(); },
    newEntity() { this.arcaForm = null; this.entForm = { id: null, name: '', legal_name: '', cuit: '', tax_condition: '', address: '', city: '', gross_income: '', activity_start: '' }; this.entSnap = JSON.stringify(this.entForm); this.entTried = false; this.entError = ''; },
    editEntity(e) {
      this.arcaForm = null;
      this.entForm = { id: e.id, name: e.name, legal_name: e.legal_name || '', cuit: e.cuit ? A.fmtCuit(e.cuit) : '', tax_condition: e.tax_condition || '', address: e.address || '', city: e.city || '',
        gross_income: e.gross_income || '', activity_start: e.activity_start || '' };
      this.entSnap = JSON.stringify(this.entForm); this.entTried = false; this.entError = '';
    },
    get entErrs() { return this.entForm ? entityErrors(this.entForm, app().today) : {}; },
    entErr(k) { return this.entTried ? this.entErrs[k] || '' : ''; },
    async saveEntity() {
      this.entTried = true;
      if (Object.keys(this.entErrs).length) { const k = Object.keys(this.entErrs)[0]; this.$nextTick(() => document.getElementById({ name: 'ent-name', cuit: 'ent-cuit', gross_income: 'ent-iibb', activity_start: 'ent-start' }[k])?.focus()); return; }
      const f = this.entForm;
      const row = { name: f.name.trim(), legal_name: textOrNull(f.legal_name), cuit: f.cuit.replace(/\D/g, '') || null, tax_condition: f.tax_condition || null, address: textOrNull(f.address), city: textOrNull(f.city),
        gross_income: textOrNull(f.gross_income), activity_start: f.activity_start || null };
      // Si no tocó Ingresos Brutos ni el inicio de actividades, no se mandan esas columnas: una base sin la migración 20261205000100 sigue guardando lo demás.
      const prev = f.id ? this.entity(f.id) || {} : {};
      if (ISSUER_KEYS.every(k => (row[k] || null) === (prev[k] || null))) for (const k of ISSUER_KEYS) delete row[k];
      this.busy = true; this.entError = '';
      try {
        await api().saveEntity(f.id, row);
        await this.load(); this.entForm = null;
        app().toast('success', f.id ? 'Entidad actualizada' : 'Entidad creada', 'Ya podés elegirla al facturar.');
      } catch (e) { this.entError = this.explain(e); }
      this.busy = false;
    },
    async archiveEntity(e) {
      this.busy = true;
      try {
        await api().saveEntity(e.id, { archived_at: e.archived_at ? null : new Date().toISOString() });
        await this.load();
      } catch (x) { this.entError = this.explain(x); }
      this.busy = false;
    },
    askRemoveEntity(e) {
      const used = this.invoices.some(i => i.billing_entity_id === e.id);
      if (used) { this.entError = 'No se puede eliminar «' + e.name + '»: tiene facturas. Archivala para que no aparezca al facturar.'; return; }
      this.confirm('¿Eliminar «' + e.name + '»?', 'Se borra para siempre. Las facturas nuevas ya no la podrán usar.', 'Eliminar', async () => {
        this.busy = true; this.entError = '';
        try { await api().removeEntity(e.id); await this.load(); this.entForm = null; }
        catch (x) { this.entError = this.explain(x); }
        this.busy = false;
      });
    },
    cuitText(v) { return v ? A.fmtCuit(v) : ''; },
    // ---- ARCA por emisor (en el diálogo de entidades facturadoras)
    get issuers() {
      const ag = { id: null, name: (this.agency.legal_name || app().tenant?.name || 'La agencia') + ' (datos de la agencia)', cuit: this.agency.cuit, tax_condition: this.agency.tax_condition };
      return [ag, ...this.activeEntities.map(e => ({ id: e.id, name: e.name, cuit: e.cuit, tax_condition: e.tax_condition }))];
    },
    arcaBadge(entityId) {
      const c = this.configFor(entityId);
      if (!c) return { text: 'ARCA sin configurar', cls: 'muted' };
      if (!c.credentials_set_at) return { text: 'ARCA: falta el certificado', cls: 'bad' };
      return { text: 'ARCA configurado · ' + (c.environment === 'produccion' ? 'producción' : 'homologación'), cls: c.environment === 'produccion' ? 'ok' : 'accent' };
    },
    openArca(issuer) {
      const c = this.configFor(issuer.id);
      this.entForm = null; this.entError = '';
      this.arcaForm = { issuer, id: c?.id || null, point_of_sale: c ? String(c.point_of_sale) : '', export_point_of_sale: c?.export_point_of_sale ? String(c.export_point_of_sale) : '', environment: c?.environment || 'homologacion', provider: c?.provider || 'wsfe',
        certText: '', certName: '', keyText: '', keyName: '', showKey: false };
      this.arcaTried = false; this.arcaError = ''; this.arcaMsg = '';
      this.$nextTick(() => document.getElementById('arca-pos')?.focus());
    },
    openArcaFromInvoice() {
      const id = this.current?.billing_entity_id || null, e = id ? this.entity(id) : null;
      this.openEntities();
      this.openArca(e ? { id: e.id, name: e.name, cuit: e.cuit, tax_condition: e.tax_condition } : this.issuers[0]);
    },
    get arcaCfg() { return this.arcaForm?.id ? this.arcaConfigs.find(c => c.id === this.arcaForm.id) : null; },
    get arcaErrs() { return this.arcaForm ? arcaConfigErrors(this.arcaForm) : {}; },
    arcaErr(k) { return this.arcaTried ? this.arcaErrs[k] || '' : ''; },
    get arcaDirty() {
      const c = this.arcaCfg, f = this.arcaForm;
      return !!f && (!c || String(c.point_of_sale) !== String(f.point_of_sale).trim() || String(c.export_point_of_sale || '') !== String(f.export_point_of_sale).trim() || c.environment !== f.environment);
    },
    async saveArca({ force = false } = {}) {
      if (this.arcaBusy) return null;
      this.arcaTried = true;
      if (Object.keys(this.arcaErrs).length) { this.$nextTick(() => document.getElementById(this.arcaErrs.point_of_sale ? 'arca-pos' : this.arcaErrs.export_point_of_sale ? 'arca-xpos' : 'arca-env')?.focus()); return null; }
      const f = this.arcaForm, c = this.arcaCfg;
      if (c && f.environment !== c.environment && c.credentials_set_at && !force) {
        this.confirm('¿Cambiar de ambiente?', 'Se borra el certificado guardado: el de homologación y el de producción son distintos. Después cargá el del ambiente nuevo.', 'Cambiar ambiente', () => this.saveArca({ force: true }));
        return null;
      }
      const row = { point_of_sale: Number(String(f.point_of_sale).trim()), environment: f.environment, provider: f.provider };
      // El punto de venta de exportación solo se manda si cambió: con la migración de la Factura E sin aplicar, el resto se sigue guardando.
      const xpos = String(f.export_point_of_sale).trim() ? Number(String(f.export_point_of_sale).trim()) : null;
      if (xpos !== (c?.export_point_of_sale ?? null)) row.export_point_of_sale = xpos;
      this.arcaBusy = true; this.arcaError = ''; this.arcaMsg = '';
      try {
        const saved = await api().saveArcaConfig(f.id, f.id ? row : { ...row, billing_entity_id: f.issuer.id || null });
        f.id = saved.id; await this.load(); this.arcaMsg = 'Configuración guardada.';
      } catch (e) { this.arcaError = this.explain(e); }
      this.arcaBusy = false; return f.id;
    },
    async arcaAction(action, extra = {}, okMsg = '') {
      if (this.arcaBusy) return null;
      if (!this.arcaForm.id || this.arcaDirty) { const id = await this.saveArca(); if (!id) return null; }
      this.arcaBusy = true; this.arcaError = ''; this.arcaMsg = '';
      let r = null;
      try { r = await api().arca(action, { config_id: this.arcaForm.id, ...extra }); if (okMsg) this.arcaMsg = okMsg; }
      catch (e) { this.arcaError = this.explain(e); }
      await this.load();
      this.arcaBusy = false; return r;
    },
    async testArca() {
      const r = await this.arcaAction('test');
      if (r) { if (r.ok) this.arcaMsg = r.message; else this.arcaError = r.message; }
    },
    async downloadCsr() {
      const r = await this.arcaAction('csr', {}, 'Pedido de certificado descargado. Subilo en ARCA (Administración de Certificados Digitales) y después cargá acá el certificado que te dé.');
      if (!r?.csr) return;
      downloadFile(r.filename || 'growthfy.csr', r.csr, 'application/pkcs10');
    },
    async readFile(ev, which) {
      const file = ev.target.files?.[0]; if (!file) return;
      if (file.size > 20000) { this.arcaError = 'El archivo es demasiado grande para ser un certificado o una clave.'; ev.target.value = ''; return; }
      const text = await file.text();
      if (which === 'key') { this.arcaForm.keyText = text; this.arcaForm.keyName = file.name; } else { this.arcaForm.certText = text; this.arcaForm.certName = file.name; }
      this.arcaError = '';
    },
    async saveCert() {
      const f = this.arcaForm;
      if (!f.certText.trim()) { this.arcaError = 'Elegí el archivo del certificado (.crt o .pem).'; return; }
      const r = await this.arcaAction('save_certificate', { cert: f.certText, key: f.keyText || undefined });
      if (r?.ok) { f.certText = ''; f.certName = ''; f.keyText = ''; f.keyName = ''; this.arcaMsg = 'Certificado guardado (vence el ' + this.fmtLong(String(r.expires_at).slice(0, 10)) + '). Probá la conexión.'; }
    },
    clearArca() {
      this.confirm('¿Borrar el certificado?', 'No se puede emitir en ARCA con este emisor hasta cargar otro.', 'Borrar certificado', () => this.arcaAction('clear_credentials', {}, 'Certificado borrado.'));
    },
    removeArca() {
      if (!this.arcaForm?.id) return;
      this.confirm('¿Quitar la configuración de ARCA?', 'Se borra también el certificado guardado. Las facturas ya emitidas en ARCA conservan su CAE.', 'Quitar', async () => {
        this.arcaBusy = true;
        try { await api().removeArcaConfig(this.arcaForm.id); await this.load(); this.arcaForm = null; }
        catch (e) { this.arcaError = this.explain(e); }
        this.arcaBusy = false;
      });
    },

    // ---- atajos, búsqueda y comandos
    onKey(e) {
      if (app().page !== 'invoices' || !this.canView) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.$refs.drawer.open && this.editable && !document.querySelector('dialog.alert-dialog[open], #inv-pay[open]')) { e.preventDefault(); this.saveDraft(); return; }
      if (shortcutBlocked(e)) return;
      if (e.key === '/') { e.preventDefault(); this.$refs.search?.focus(); }
      else if (e.key.toLowerCase() === 'c' && this.canManage) { e.preventDefault(); this.openCreate(); }
    },
    search(q) {
      if (!q || !this.canView) return [];
      return this.rows.filter(r => [r.client_name, this.numText(r), r.fiscal_number || ''].join(' ').toLowerCase().includes(q)).slice(0, 7)
        .map(r => ({ label: `${this.numText(r)} · ${r.client_name}`, sub: `${this.lbl('invoiceStatus', r.st)} · ${this.fmtCents(r.total_cents, r.currency)}`, icon: 'receipt',
          run: async () => { if (await app().go('invoices')) this.openInvoice(r.id); } }));
    },
    commands() {
      return this.canManage ? [{ label: 'Nueva factura', icon: 'receipt', run: async () => { if (await app().go('invoices')) this.openCreate(); } }] : [];
    },
  };
}

register({
  id: 'invoices', component: invoicesPage,
  search: q => instanceOf('invoices')?.search(q) || [], commands: () => instanceOf('invoices')?.commands() || [],
});
