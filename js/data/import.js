// Importador de planillas (módulo Importar datos): funciones puras, sin DOM ni red (tests/import.test.mjs).
// Lee CSV o lo pegado desde Google Sheets / Excel, adivina el separador y la codificación, mapea columnas por sinónimos,
// entiende fechas, números, duraciones, monedas y personas como las escriben las agencias de LatAm, y arma las filas que se importan.
// Docs: docs/DATA-MODEL.md → «Importación de datos».
import { normalizeOwners, rateOn, validCuit } from './agency.js';
import { toCsv } from './text.js';

export const KINDS = ['clients', 'projects', 'time', 'invoices'];
export const KIND_LABELS = { clients: 'Clientes', projects: 'Proyectos', time: 'Horas', invoices: 'Facturas históricas' };
/** Permiso de escritura que exige cada tipo (el mismo que pide su módulo). Horas: horas:manage_all, o horas:own para las propias. */
export const KIND_PERMS = { clients: ['clientes:manage'], projects: ['proyectos:manage'], time: ['horas:manage_all', 'horas:own'], invoices: ['facturacion:manage'] };
export const MAX_ROWS = 5000;
export const CHUNK = 200;

// ================================================================ texto y CSV
/** Bytes de un archivo → texto. UTF-8 con o sin BOM, UTF-16 con BOM (Excel «texto Unicode») y, si no es UTF-8 válido, Latin-1 (Windows-1252). */
export function decodeBytes(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b[0] === 0xff && b[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(b.subarray(2)), encoding: 'UTF-16' };
  if (b[0] === 0xfe && b[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(b.subarray(2)), encoding: 'UTF-16' };
  const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(bom ? b.subarray(3) : b), encoding: 'UTF-8' }; }
  catch (_) { return { text: new TextDecoder('windows-1252').decode(b), encoding: 'Latin-1' }; }
}

/** Separador más probable (`,` `;` o tabulación): el que aparece la misma cantidad de veces (y más de cero) en las primeras líneas, fuera de comillas. */
export function detectDelimiter(text) {
  const lines = [];
  let cur = '', q = false;
  for (let i = 0; i < text.length && lines.length < 20; i++) {
    const c = text[i];
    if (c === '"') q = !q;
    if (!q && (c === '\n' || c === '\r')) { if (cur.trim()) lines.push(cur); cur = ''; if (c === '\r' && text[i + 1] === '\n') i++; continue; }
    cur += q ? (c === '"' ? c : ' ') : c;   // dentro de comillas no cuenta ningún separador
  }
  if (cur.trim() && lines.length < 20) lines.push(cur);
  let best = ',', bestScore = -1;
  for (const d of ['\t', ';', ',']) {
    const counts = lines.map(l => l.split(d).length - 1);
    if (!counts.length || !counts[0]) continue;
    const same = counts.filter(n => n === counts[0]).length;
    const score = same * 1000 + counts[0];
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

/** CSV → filas (arreglos de celdas). Comillas dobles, comillas escapadas («""»), saltos de línea dentro de comillas, CRLF. Sin filas vacías. */
export function parseCsv(text, delim = detectDelimiter(text)) {
  const rows = []; let row = [], cell = '', q = false;
  const s = String(text ?? '').replace(/^﻿/, '');
  const endCell = () => { row.push(cell); cell = ''; };
  const endRow = () => { endCell(); if (row.some(c => c.trim() !== '')) rows.push(row); row = []; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"' && cell.trim() === '') { cell = ''; q = true; }
    else if (c === delim) endCell();
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; endRow(); }
    else cell += c;
  }
  if (cell !== '' || row.length) endRow();
  return rows.map(r => r.map(c => c.trim()));
}

/** Texto (archivo o pegado) → { headers, rows, delimiter }. La primera fila no vacía son los encabezados. */
export function readTable(text) {
  const delimiter = detectDelimiter(text);
  const all = parseCsv(text, delimiter);
  const headers = (all[0] || []).map((h, i) => h || `Columna ${i + 1}`);
  const rows = all.slice(1).map(r => headers.map((_, i) => r[i] ?? ''));
  return { headers, rows, delimiter };
}

/** «Fecha de emisión» → «fecha de emision»: minúsculas, sin acentos ni signos. */
export const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9@.]+/g, ' ').replace(/\s+/g, ' ').trim();
const normKey = s => norm(s).replace(/[.@]/g, ' ').replace(/\s+/g, ' ').trim();

// ================================================================ campos de cada tipo
// type: text · date · money · number · duration · enum · bool · person · client · project
const F = (key, label, type, synonyms, extra = {}) => ({ key, label, type, synonyms, ...extra });
export const FIELDS = {
  clients: [
    F('name', 'Nombre', 'text', ['nombre', 'cliente', 'nombre comercial', 'name', 'client', 'client name', 'company', 'empresa', 'marca', 'cuenta'], { required: true }),
    F('legal_name', 'Razón social', 'text', ['razon social', 'legal name', 'denominacion']),
    F('cuit', 'CUIT', 'text', ['cuit', 'cuil', 'cuit cuil', 'tax id', 'id fiscal', 'rut', 'rfc', 'nit']),
    F('tax_condition', 'Condición fiscal', 'enum', ['condicion fiscal', 'condicion iva', 'condicion frente al iva', 'iva', 'tax condition']),
    F('currency', 'Moneda', 'enum', ['moneda', 'currency']),
    F('status', 'Estado', 'enum', ['estado', 'status']),
    F('owner', 'Responsable', 'person', ['responsable', 'account', 'account manager', 'owner', 'ejecutivo', 'ejecutiva']),
    F('industry', 'Rubro', 'text', ['rubro', 'industria', 'industry', 'sector']),
    F('website', 'Sitio web', 'text', ['web', 'sitio', 'sitio web', 'website', 'url', 'pagina web']),
    F('started_on', 'Cliente desde', 'date', ['cliente desde', 'fecha de inicio', 'inicio', 'alta', 'fecha de alta', 'start date', 'since', 'desde']),
    F('notes', 'Notas', 'text', ['notas', 'nota', 'notes', 'observaciones', 'comentarios']),
    F('contact_name', 'Contacto', 'text', ['contacto', 'contact', 'contact name', 'nombre del contacto', 'persona de contacto']),
    F('contact_email', 'Email del contacto', 'text', ['email', 'e mail', 'mail', 'correo', 'correo electronico', 'contact email', 'email del contacto']),
    F('contact_phone', 'Teléfono', 'text', ['telefono', 'tel', 'phone', 'celular', 'whatsapp', 'movil']),
  ],
  projects: [
    F('client', 'Cliente', 'client', ['cliente', 'client', 'client name', 'cuenta', 'empresa', 'company']),
    F('name', 'Proyecto', 'project', ['proyecto', 'nombre', 'nombre del proyecto', 'project', 'project name', 'name', 'servicio'], { required: true }),
    F('kind', 'Tipo', 'enum', ['tipo', 'tipo de proyecto', 'type', 'kind', 'modalidad']),
    F('status', 'Estado', 'enum', ['estado', 'status']),
    F('currency', 'Moneda', 'enum', ['moneda', 'currency']),
    F('fee', 'Fee o precio', 'money', ['fee', 'fee mensual', 'abono', 'abono mensual', 'precio', 'precio total', 'monto', 'importe', 'budget amount', 'price', 'amount', 'valor']),
    F('hourly_rate', 'Tarifa por hora', 'money', ['tarifa', 'tarifa por hora', 'valor hora', 'hourly rate', 'rate', 'bill rate', 'billable rate']),
    F('hours', 'Horas', 'duration', ['horas', 'horas incluidas', 'horas por mes', 'presupuesto de horas', 'budget hours', 'hours', 'budget']),
    F('start_on', 'Inicio', 'date', ['inicio', 'fecha de inicio', 'desde', 'start', 'start date', 'starts on']),
    F('end_on', 'Fin', 'date', ['fin', 'fecha de fin', 'hasta', 'entrega', 'end', 'end date', 'ends on', 'due date']),
    F('owner', 'Responsable', 'person', ['responsable', 'account', 'owner', 'manager', 'project manager', 'pm']),
    F('co_owner', 'Segundo responsable', 'person', ['segundo responsable', 'responsable 2', 'co responsable', 'corresponsable', 'co owner', 'second owner', 'owner 2']),
  ],
  time: [
    F('date', 'Fecha', 'date', ['fecha', 'dia', 'date', 'spent date', 'start text', 'start', 'fecha de inicio'], { required: true }),
    F('person', 'Persona', 'person', ['persona', 'usuario', 'colaborador', 'colaboradora', 'integrante', 'nombre y apellido', 'username', 'user', 'member', 'employee', 'person', 'email', 'e mail', 'correo']),
    F('first_name', 'Nombre (separado)', 'text', ['first name', 'nombre de pila']),
    F('last_name', 'Apellido (separado)', 'text', ['last name', 'apellido']),
    F('client', 'Cliente', 'client', ['cliente', 'client', 'folder name', 'carpeta', 'cuenta']),
    F('project', 'Proyecto', 'project', ['proyecto', 'project', 'list name', 'lista', 'cliente proyecto', 'cliente y proyecto'], { required: true }),
    F('task', 'Tarea', 'text', ['tarea', 'task', 'task name', 'actividad']),
    F('duration', 'Duración', 'duration', ['horas', 'duracion', 'tiempo', 'hours', 'duration', 'time', 'time tracked text', 'time tracked', 'tiempo registrado', 'horas trabajadas'], { required: true }),
    F('note', 'Nota', 'text', ['nota', 'notas', 'descripcion', 'detalle', 'notes', 'note', 'description', 'comentario', 'time entry description']),
    F('billable', 'Facturable', 'bool', ['facturable', 'billable', 'billable ', 'cobrable']),
  ],
  invoices: [
    F('number', 'Número', 'text', ['numero', 'n', 'nro', 'n factura', 'numero de factura', 'nro de factura', 'factura', 'invoice', 'invoice number', 'invoice id', 'id', 'comprobante n'], { required: true }),
    F('client', 'Cliente', 'client', ['cliente', 'client', 'razon social', 'empresa', 'company', 'customer']),
    F('issue_date', 'Fecha de emisión', 'date', ['fecha', 'fecha de emision', 'emision', 'emitida', 'issue date', 'issued', 'issued date', 'date', 'fecha factura'], { required: true }),
    F('due_date', 'Vencimiento', 'date', ['vencimiento', 'fecha de vencimiento', 'vence', 'due date', 'due']),
    F('currency', 'Moneda', 'enum', ['moneda', 'currency']),
    F('subtotal', 'Neto', 'money', ['neto', 'subtotal', 'importe neto', 'neto gravado', 'net', 'net amount', 'subtotal amount']),
    F('tax_pct', 'IVA %', 'number', ['iva', 'iva %', 'alicuota', 'alicuota iva', 'tax', 'tax rate', 'tax %', 'tax pct']),
    F('total', 'Total', 'money', ['total', 'importe', 'importe total', 'monto', 'monto total', 'amount', 'total amount']),
    F('paid', 'Cobrado', 'money', ['cobrado', 'pagado', 'importe cobrado', 'paid', 'paid amount', 'amount paid']),
    F('paid_on', 'Fecha de cobro', 'date', ['fecha de cobro', 'fecha de pago', 'cobrada el', 'paid date', 'payment date', 'paid on']),
    F('status', 'Estado', 'enum', ['estado', 'status']),
    F('fiscal_type', 'Tipo de comprobante', 'enum', ['tipo', 'tipo de comprobante', 'letra', 'tipo de factura', 'clase']),
    F('fiscal_number', 'Número fiscal', 'text', ['numero fiscal', 'comprobante', 'numero de comprobante', 'punto de venta y numero']),
    F('cae', 'CAE', 'text', ['cae']),
    F('description', 'Concepto', 'text', ['concepto', 'descripcion', 'detalle', 'description', 'subject', 'asunto', 'item']),
    F('fx_rate', 'Tipo de cambio', 'number', ['tipo de cambio', 'cotizacion', 'tc', 'exchange rate', 'fx rate', 'fx']),
    F('project', 'Proyecto', 'project', ['proyecto', 'project']),
  ],
};
export const fieldOf = (kind, key) => FIELDS[kind]?.find(f => f.key === key);

/**
 * Presets de exports conocidos. Los encabezados de Harvest («Date», «Client», «Project», «Task», «Notes», «Hours», «First Name», «Last Name»,
 * «Billable?») salen del export de «Detailed time»; ClickUp («Username», «Time Tracked» en milisegundos, «Time Tracked Text», «Start Text»,
 * «Task Name», «List Name», «Folder Name») del export de tarjetas de tiempo. Ver docs/DATA-MODEL.md → «Importación»: lo marcado como
 * «sin verificar» no se confirmó con un archivo real.
 */
export const PRESETS = {
  harvest: { label: 'Harvest (Detailed time)', kind: 'time', detect: ['date', 'client', 'project', 'task', 'hours', 'first name', 'last name'],
    map: { date: 'date', client: 'client', project: 'project', task: 'task', note: 'notes', duration: 'hours', first_name: 'first name', last_name: 'last name', billable: 'billable' },
    dateOrder: 'ymd', numberStyle: 'en' },
  clickup: { label: 'ClickUp (tiempo registrado)', kind: 'time', detect: ['username', 'time tracked', 'start text'],
    map: { date: 'start text', person: 'username', client: 'folder name', project: 'list name', task: 'task name', note: 'description', duration: 'time tracked', billable: 'billable' },
    durationUnit: { 'time tracked': 'ms' }, dateOrder: 'mdy', numberStyle: 'en' },
};
/** Preset que coincide con los encabezados (o null). */
export function detectPreset(headers, kind) {
  const hs = new Set(headers.map(normKey));
  for (const [id, p] of Object.entries(PRESETS)) if ((!kind || p.kind === kind) && p.detect.every(h => hs.has(normKey(h)))) return id;
  return null;
}

/** Mapeo automático: { campo: índice de columna }. Primero el preset (si hay), después los sinónimos; cada columna va a un solo campo. */
export function autoMap(headers, kind, preset = null) {
  const hs = headers.map(normKey), used = new Set(), map = {};
  const p = preset && PRESETS[preset];
  if (p) for (const [k, h] of Object.entries(p.map)) { const i = hs.indexOf(normKey(h)); if (i >= 0 && !used.has(i)) { map[k] = i; used.add(i); } }
  for (const f of FIELDS[kind] || []) {
    if (map[f.key] != null) continue;
    for (const syn of [...f.synonyms, f.label]) { const i = hs.findIndex((h, j) => !used.has(j) && h === normKey(syn)); if (i >= 0) { map[f.key] = i; used.add(i); break; } }
  }
  return map;
}
/** Campos obligatorios sin columna. En horas alcanza con Persona o Nombre + Apellido; en proyectos y facturas el cliente puede venir en «Cliente · Proyecto». */
export function missingRequired(kind, map) {
  return (FIELDS[kind] || []).filter(f => f.required && map[f.key] == null).map(f => f.label);
}

// ================================================================ fechas
const pad = n => String(n).padStart(2, '0');
const DATE_RE = /^(\d{1,4})[\/\-.](\d{1,2})[\/\-.](\d{1,4})/;
const isoOk = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate();

/** Orden de las fechas de una columna: 'dmy' (31/12/2026), 'mdy' (12/31/2026) o 'ymd' (2026-12-31). ambiguous = ninguna fecha lo deja claro. */
export function detectDateOrder(values, fallback = 'dmy') {
  let dmy = 0, mdy = 0, ymd = 0, slash = 0;
  for (const v of values) {
    const m = String(v ?? '').trim().match(DATE_RE); if (!m) continue;
    if (m[1].length === 4) { ymd++; continue; }
    slash++;
    const a = Number(m[1]), b = Number(m[2]);
    if (a > 12 && b <= 12) dmy++; else if (b > 12 && a <= 12) mdy++;
  }
  if (!slash) return { order: ymd ? 'ymd' : fallback, ambiguous: false, mixed: false };
  if (dmy && mdy) return { order: dmy >= mdy ? 'dmy' : 'mdy', ambiguous: false, mixed: true };
  if (dmy) return { order: 'dmy', ambiguous: false, mixed: false };
  if (mdy) return { order: 'mdy', ambiguous: false, mixed: false };
  return { order: fallback === 'ymd' ? 'dmy' : fallback, ambiguous: true, mixed: false };
}

/**
 * Texto de fecha → { date: 'AAAA-MM-DD' } o { error }. Acepta aaaa-mm-dd, dd/mm/aaaa o mm/dd/aaaa (según `order`), con - / . y año de 2 dígitos,
 * y una hora pegada atrás («11/05/2026, 9:30 AM»). Una fecha que no existe (31/02) es error.
 */
export function parseDate(v, order = 'dmy') {
  const s = String(v ?? '').trim();
  if (!s) return { date: null };
  const m = s.match(DATE_RE);
  if (!m) return { error: `la fecha «${s}» no se entiende: usá dd/mm/aaaa o aaaa-mm-dd` };
  let y, mo, d;
  if (m[1].length === 4) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else {
    const a = +m[1], b = +m[2]; y = +m[3];
    if (m[3].length === 2) y += 2000; else if (m[3].length !== 4) return { error: `la fecha «${s}» no se entiende: usá dd/mm/aaaa o aaaa-mm-dd` };
    [d, mo] = order === 'mdy' ? [b, a] : [a, b];
  }
  const shown = s.match(/^[^\sT,]+/)[0];
  if (!isoOk(y, mo, d)) return { error: `la fecha ${shown} no existe` };
  if (y < 1990 || y > 2100) return { error: `la fecha ${shown} está fuera de rango` };
  return { date: `${y}-${pad(mo)}-${pad(d)}` };
}

// ================================================================ números, dinero y duraciones
/** Estilo de los números de una columna: 'es' («1.234,56») o 'en' («1,234.56»). Mira los valores que no dejan dudas; si ninguno, `fallback`. */
export function detectNumberStyle(values, fallback = 'es') {
  let es = 0, en = 0;
  for (const v of values) {
    const s = String(v ?? '').replace(/[^\d.,]/g, '');
    const lc = s.lastIndexOf(','), ld = s.lastIndexOf('.');
    if (lc >= 0 && ld >= 0) { if (lc > ld) es++; else en++; continue; }
    if (lc >= 0 && /,\d{1,2}$/.test(s)) es++;
    else if (ld >= 0 && /\.\d{1,2}$/.test(s)) en++;
    else if (/^\d{1,3}(\.\d{3}){2,}$/.test(s)) es++;
    else if (/^\d{1,3}(,\d{3}){2,}$/.test(s)) en++;
  }
  return es > en ? 'es' : en > es ? 'en' : fallback;
}

/** «1.234,56», «1,234.56», «1234.5», «(1.200)», «-15» → número. null si no es un número. `style` decide los casos ambiguos («1.500»). */
export function parseNumber(v, style = 'es') {
  let s = String(v ?? '').trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[^\d.,-]/g, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (!s || /-/.test(s) || !/\d/.test(s)) return null;
  const lc = s.lastIndexOf(','), ld = s.lastIndexOf('.');
  let dec = null;
  if (lc >= 0 && ld >= 0) dec = lc > ld ? ',' : '.';
  else if (lc >= 0 || ld >= 0) {
    const sep = lc >= 0 ? ',' : '.', count = s.split(sep).length - 1, after = s.length - s.lastIndexOf(sep) - 1;
    if (count > 1) dec = null;                       // «1.250.000»: separador de miles
    else if (after !== 3) dec = sep;                 // «1,5», «12.25»: decimal
    else dec = (style === 'es') === (sep === ',') ? sep : null;   // «1.500» / «1,500»: según el estilo de la planilla
  }
  const thousands = dec === ',' ? '.' : dec === '.' ? ',' : (lc >= 0 ? ',' : '.');
  s = s.split(thousands).join('');
  if (dec) s = s.replace(dec, '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}

const CURRENCY_MARKS = [[/u\$s|us\$|usd|dolar|dólar|u\$d/i, 'USD'], [/€|eur/i, 'EUR'], [/r\$|brl|real/i, 'BRL'], [/clp/i, 'CLP'], [/uyu/i, 'UYU'], [/mxn/i, 'MXN'], [/pen|s\//i, 'PEN'], [/ars|\$/i, null]];
/** Moneda escrita en un importe o en una columna «Moneda» («US$», «USD», «Dólares», «€», «R$»). null = no dice (o «$»: la moneda por defecto). */
export function currencyOf(v) {
  const s = String(v ?? '').trim();
  if (/^[A-Za-z]{3}$/.test(s)) return s.toUpperCase();
  if (/^pesos?$/i.test(s)) return 'ARS';
  for (const [re, cur] of CURRENCY_MARKS) if (re.test(s)) return cur;
  return null;
}
/** Importe → { cents, currency } (currency null si no lo dice) o { error }. */
export function parseMoney(v, style = 'es') {
  const s = String(v ?? '').trim();
  if (!s) return { cents: null, currency: null };
  const n = parseNumber(s, style);
  if (n == null) return { error: `el importe «${s}» no es un número` };
  return { cents: Math.round(n * 100), currency: /\d/.test(s) ? currencyOf(s.replace(/[\d.,()\s-]/g, '')) : null };
}

/**
 * Duración → minutos. «1:30», «1:30:00», «1,5» / «1.5» (horas con decimales), «90m», «90 min», «1h 30m», «1h30», «2 hs», «45s».
 * unit = 'ms' para columnas en milisegundos (ClickUp «Time Tracked»). { minutes } o { error }.
 */
export function parseDurationText(v, style = 'es', unit = 'h') {
  const raw = String(v ?? '').trim();
  if (!raw) return { minutes: null };
  const s = raw.toLowerCase();
  const bad = { error: `la duración «${raw}» no se entiende: usá 1:30, 1,5 o 90m` };
  let m, min = null;
  if (unit === 'ms' && /^\d+$/.test(s)) min = Math.round(Number(s) / 60000);
  else if ((m = s.match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/))) min = Number(m[1]) * 60 + Number(m[2]) + Math.round(Number(m[3] || 0) / 60);
  else if ((m = s.match(/^(?:(\d+(?:[.,]\d+)?)\s*(?:h|hs|hr|hrs|hora|horas|hour|hours))?\s*(?:(\d+)\s*(?:m|min|mins|minuto|minutos|minute|minutes))?\s*(?:(\d+)\s*(?:s|seg|segundos|sec|seconds))?$/)) && (m[1] || m[2] || m[3])) {
    const h = m[1] ? parseNumber(m[1], m[1].includes(',') ? 'es' : 'en') : 0;
    min = Math.round(h * 60) + Number(m[2] || 0) + Math.round(Number(m[3] || 0) / 60);
  } else if ((m = s.match(/^(\d+)\s*h\s*(\d{1,2})$/))) min = Number(m[1]) * 60 + Number(m[2]);
  else if (/^[\d.,]+$/.test(s)) { const n = parseNumber(s, style); if (n == null) return bad; min = Math.round(n * 60); }
  else return bad;
  if (!(min > 0)) return { error: `la duración «${raw}» tiene que ser mayor a 0` };
  if (min > 1440) return { error: `la duración «${raw}» pasa de 24 horas en un día` };
  return { minutes: min };
}

// ================================================================ valores de enums
const pick = (table, v) => { const k = norm(v); for (const [val, words] of Object.entries(table)) if (words.includes(k)) return val; return undefined; };
export const ENUMS = {
  clientStatus: { active: ['activo', 'activa', 'active', 'vigente', 'si'], onboarding: ['onboarding', 'nuevo', 'nueva', 'alta'], paused: ['pausa', 'en pausa', 'pausado', 'pausada', 'paused', 'on hold'],
    churned: ['perdido', 'perdida', 'baja', 'de baja', 'churned', 'inactivo', 'inactiva', 'inactive', 'ex cliente'] },
  taxCondition: { RI: ['ri', 'responsable inscripto', 'resp inscripto', 'inscripto', 'iva responsable inscripto'], MONO: ['mono', 'monotributo', 'monotributista', 'responsable monotributo'],
    EXENTO: ['exento', 'iva exento'], CF: ['cf', 'consumidor final'], EXTERIOR: ['exterior', 'del exterior', 'cliente del exterior', 'extranjero', 'foreign'] },
  projectKind: { retainer: ['mensual', 'retainer', 'fee', 'fee mensual', 'abono', 'abono mensual', 'iguala', 'recurrente', 'monthly'],
    one_off: ['puntual', 'one off', 'oneoff', 'one_off', 'proyecto', 'unico', 'unica vez', 'por unica vez', 'fixed', 'project'] },
  projectStatus: { active: ['activo', 'activa', 'active', 'en curso', 'abierto', 'open'], paused: ['pausa', 'en pausa', 'pausado', 'paused', 'on hold'],
    done: ['terminado', 'terminada', 'finalizado', 'finalizada', 'cerrado', 'done', 'completed', 'archived', 'entregado'], cancelled: ['cancelado', 'cancelada', 'cancelled', 'canceled'] },
  fiscalType: { A: ['a', 'factura a', 'fc a', 'fa'], B: ['b', 'factura b', 'fc b', 'fb'], C: ['c', 'factura c', 'fc c', 'fcc'], E: ['e', 'factura e', 'exportacion', 'factura de exportacion'],
    none: ['', 'ninguno', 'sin comprobante', 'interna', 'proforma', 'recibo', 'none'] },
  invoiceStatus: { paid: ['cobrada', 'cobrado', 'pagada', 'pagado', 'paid', 'cancelada', 'saldada'], issued: ['emitida', 'pendiente', 'impaga', 'adeudada', 'por cobrar', 'open', 'sent', 'unpaid', 'overdue', 'vencida'],
    partial: ['parcial', 'cobro parcial', 'pago parcial', 'partial', 'partially paid'] },
};
export function parseBool(v, dflt = true) {
  const k = norm(v);
  if (!k) return dflt;
  if (['si', 'sí', 'yes', 'y', 'true', 'verdadero', '1', 'x', 'facturable', 'billable'].includes(k)) return true;
  if (['no', 'n', 'false', 'falso', '0', 'no facturable', 'non billable'].includes(k)) return false;
  return undefined;
}

// ================================================================ personas, clientes y proyectos
/** Persona por email o nombre (sin acentos ni mayúsculas); si no hay exacto, alguien cuyo nombre empiece así y sea único. */
export function matchPerson(v, members) {
  const s = String(v ?? '').trim();
  if (!s) return { id: null };
  if (s.includes('@')) {
    const m = members.find(x => norm(x.email) === norm(s));
    return m ? { id: m.id } : { error: `no hay nadie en el equipo con el email ${s}` };
  }
  const k = norm(s);
  const exact = members.filter(x => norm(x.name) === k);
  if (exact.length === 1) return { id: exact[0].id };
  const pre = members.filter(x => norm(x.name).startsWith(k + ' ') || norm(x.name).split(' ')[0] === k);
  if (pre.length === 1) return { id: pre[0].id };
  if (exact.length > 1 || pre.length > 1) return { error: `hay más de una persona que se llama «${s}»: usá el email` };
  return { error: `no encontramos a «${s}» en el equipo` };
}
export function matchClient(v, clients) {
  const k = norm(v);
  if (!k) return null;
  return clients.find(c => !c.archived_at && (norm(c.name) === k || (c.legal_name && norm(c.legal_name) === k)))
    || clients.find(c => norm(c.name) === k || (c.legal_name && norm(c.legal_name) === k)) || null;
}
const SEPARATORS = [' · ', ' | ', ' > ', ' / ', ' - ', ' — ', ' – ', ': '];
/** «Cliente · Proyecto» (o con | > / - —) → { client, project }. Si no tiene separador, { client: '', project: texto }. */
export function splitClientProject(v) {
  const s = String(v ?? '').trim();
  for (const sep of SEPARATORS) { const i = s.indexOf(sep); if (i > 0) return { client: s.slice(0, i).trim(), project: s.slice(i + sep.length).trim() }; }
  return { client: '', project: s };
}
/** Proyecto existente: por cliente + nombre, por nombre único, o por «Cliente · Proyecto». { project } · { ambiguous } · { client, name } (no existe). */
export function findProject(clientText, projectText, { clients, projects }) {
  const live = projects.filter(p => !p.archived_at);
  let cName = String(clientText ?? '').trim(), pName = String(projectText ?? '').trim();
  const byName = (list, name) => list.filter(p => norm(p.name) === norm(name));
  if (!cName) {
    const whole = byName(live, pName);
    if (whole.length === 1) return { project: whole[0] };
    if (whole.length > 1) return { ambiguous: true, name: pName };
    const sp = splitClientProject(pName);
    if (sp.client) { cName = sp.client; pName = sp.project; }
  }
  const c = cName ? matchClient(cName, clients) : null;
  if (c) {
    const hit = byName(projects.filter(p => p.client_id === c.id), pName);
    if (hit.length) return { project: hit.find(p => !p.archived_at) || hit[0] };
    return { client: c, clientName: c.name, name: pName };
  }
  if (!cName) { const hit = byName(live, pName); if (hit.length === 1) return { project: hit[0] }; }
  return { client: null, clientName: cName, name: pName };
}

// ================================================================ plantillas
export const TEMPLATES = {
  clients: [['Nombre', 'Razón social', 'CUIT', 'Condición fiscal', 'Moneda', 'Estado', 'Rubro', 'Sitio web', 'Cliente desde', 'Contacto', 'Email', 'Teléfono', 'Notas'],
    ['Panadería Las Tres Marías', 'Las Tres Marías SRL', '30-71234567-1', 'Responsable inscripto', 'ARS', 'Activo', 'Gastronomía', 'https://lastresmarias.com.ar', '01/03/2025', 'Marta Gómez', 'marta@lastresmarias.com.ar', '+54 9 11 5555-1234', 'Viene de referido']],
  projects: [['Cliente', 'Proyecto', 'Tipo', 'Moneda', 'Fee o precio', 'Tarifa por hora', 'Horas', 'Inicio', 'Fin', 'Responsable', 'Segundo responsable'],
    ['Panadería Las Tres Marías', 'Redes sociales', 'Mensual', 'ARS', '450.000', '', '20', '01/03/2025', '', 'sofia@agencia.com', 'tomas@agencia.com'],
    ['Panadería Las Tres Marías', 'Rediseño de marca', 'Puntual', 'ARS', '1.200.000', '', '60', '15/04/2025', '30/06/2025', '', '']],
  time: [['Fecha', 'Persona', 'Cliente', 'Proyecto', 'Tarea', 'Horas', 'Nota', 'Facturable'],
    ['03/11/2026', 'sofia@agencia.com', 'Panadería Las Tres Marías', 'Redes sociales', 'Calendario de noviembre', '1:30', 'Armado de grilla', 'Sí']],
  invoices: [['Número', 'Cliente', 'Fecha de emisión', 'Vencimiento', 'Moneda', 'Neto', 'IVA %', 'Total', 'Cobrado', 'Fecha de cobro', 'Tipo de comprobante', 'Número fiscal', 'Concepto'],
    ['A-0001-00000123', 'Panadería Las Tres Marías', '05/09/2026', '20/09/2026', 'ARS', '450.000,00', '21', '544.500,00', '544.500,00', '18/09/2026', 'A', '0001-00000123', 'Fee mensual septiembre']],
};
/** Plantilla CSV (UTF-8 con BOM para que Excel muestre bien los acentos; separador «;» como el Excel en español). */
export function templateCsv(kind) {
  return toCsv(null, TEMPLATES[kind]);
}

// ================================================================ armar las filas
const cell = (raw, map, key) => (map[key] == null ? '' : String(raw[map[key]] ?? '').trim());
const fmtDmy = d => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '');
const money = c => (Number(c) / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Estilo de números de cada columna de dinero/duración del mapeo. */
function columnStyles(kind, rows, map, opts) {
  const out = {};
  for (const f of FIELDS[kind]) if (['money', 'number', 'duration'].includes(f.type) && map[f.key] != null) out[f.key] = opts.numberStyle || detectNumberStyle(rows.map(r => r[map[f.key]]));
  return out;
}
/** Orden de fechas de la planilla (todas las columnas de fecha juntas). */
export function dateOrderFor(kind, rows, map, preset = null) {
  const vals = [];
  for (const f of FIELDS[kind]) if (f.type === 'date' && map[f.key] != null) for (const r of rows) vals.push(r[map[f.key]]);
  return detectDateOrder(vals, preset ? PRESETS[preset]?.dateOrder || 'dmy' : 'dmy');
}

/**
 * Valida y arma las filas a importar.
 *   kind, headers, rows (celdas), map ({ campo: columna })
 *   ctx = { clients, projects, members, invoices (external_number), meId, canAllTime, base, today, rates, canCreateClients, canCreateProjects }
 *   opts = { dateOrder, numberStyle, createClients, createProjects, preset }
 * Devuelve { rows: [{ line, status: ok|error|skip, errors, warnings, creates, data, label }], newClients, newProjects, counts }.
 * `line` es el número de fila en la planilla (la 1 son los encabezados). Las referencias a lo que se crea van como { client_key } / { project_key }.
 */
export function buildRows(kind, headers, rows, map, ctx, opts = {}) {
  const order = opts.dateOrder || dateOrderFor(kind, rows, map, opts.preset).order;
  const styles = columnStyles(kind, rows, map, opts);
  const units = opts.preset ? PRESETS[opts.preset]?.durationUnit || {} : {};
  const unitOf = key => units[normKey(headers[map[key]] ?? '')] || 'h';
  const newClients = new Map(), newProjects = new Map(), seen = new Map(), out = [];
  const base = ctx.base || 'ARS';
  const date = (raw, key, label, errors) => { const v = cell(raw, map, key); if (!v) return null; const r = parseDate(v, order); if (r.error) { errors.push(r.error); return null; } return r.date; };
  const cur = (raw, errors, fallback) => {
    const v = cell(raw, map, 'currency'); if (!v) return fallback;
    const c = currencyOf(v) || (/^\$$/.test(v) ? base : null);
    if (!c || !/^[A-Z]{3}$/.test(c)) { errors.push(`la moneda «${v}» no se entiende: usá ARS, USD, EUR…`); return fallback; }
    return c;
  };
  const enumOf = (raw, key, table, errors, what) => {
    const v = cell(raw, map, key); if (!v) return undefined;
    const r = pick(ENUMS[table], v); if (r === undefined) errors.push(`${what} «${v}» no se entiende`);
    return r;
  };
  const person = (raw, key, errors) => { const v = cell(raw, map, key); if (!v) return null; const r = matchPerson(v, ctx.members); if (r.error) errors.push(r.error); return r.id || null; };
  const clientRef = (name, currency, errors, creates) => {
    const c = matchClient(name, ctx.clients);
    if (c) return { client_id: c.id, client: c };
    const k = norm(name);
    if (!opts.createClients || !ctx.canCreateClients) { errors.push(`el cliente «${name}» no existe` + (ctx.canCreateClients ? ': elegí «Crear los clientes que faltan»' : '')); return null; }
    if (!newClients.has(k)) newClients.set(k, { key: k, name: String(name).trim(), currency: currency || base });
    creates.push(`cliente «${newClients.get(k).name}»`);
    return { client_key: k };
  };

  rows.forEach((raw, i) => {
    const line = i + 2, errors = [], warnings = [], creates = [];
    let data = null, label = '', status = 'ok';
    if (kind === 'clients') {
      const name = cell(raw, map, 'name');
      if (!name) errors.push('falta el nombre del cliente');
      else if (name.length > 120) errors.push('el nombre pasa de 120 caracteres');
      const cuit = cell(raw, map, 'cuit').replace(/\D/g, '');
      if (cuit && !validCuit(cuit)) errors.push(`el CUIT ${cell(raw, map, 'cuit')} no es válido: revisá los 11 dígitos`);
      const tax = enumOf(raw, 'tax_condition', 'taxCondition', errors, 'la condición fiscal');
      const st = enumOf(raw, 'status', 'clientStatus', errors, 'el estado');
      const started = date(raw, 'started_on', 'inicio', errors);
      const email = cell(raw, map, 'contact_email');
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push(`el email «${email}» no es válido`);
      const web = cell(raw, map, 'website');
      data = { name, legal_name: cell(raw, map, 'legal_name') || null, cuit: cuit || null, tax_condition: tax || (cuit ? 'RI' : 'CF'),
        currency: cur(raw, errors, base), status: st || 'active', owner_id: person(raw, 'owner', errors), industry: cell(raw, map, 'industry') || null,
        website: web ? (/^https?:\/\//i.test(web) ? web : 'https://' + web) : null, notes: cell(raw, map, 'notes') || null, started_on: started || null, churned_on: null };
      if (data.status === 'churned') { data.churned_on = ctx.today; warnings.push('cliente perdido: se toma hoy como fecha de baja'); }
      const cn = cell(raw, map, 'contact_name'), phone = cell(raw, map, 'contact_phone');
      if (cn || email || phone) data.contact = { name: cn || name, email: email || null, phone: phone || null };
      label = name;
      if (name && !errors.length) {
        const k = norm(name);
        if (matchClient(name, ctx.clients)) { status = 'skip'; warnings.push(`ya existe un cliente «${name}»: esta fila se saltea`); }
        else if (seen.has(k)) { status = 'skip'; warnings.push(`el cliente «${name}» ya está en la fila ${seen.get(k)}: esta fila se saltea`); }
        else seen.set(k, line);
      }
    }

    if (kind === 'projects') {
      let cName = cell(raw, map, 'client'), pName = cell(raw, map, 'name');
      if (!cName) { const sp = splitClientProject(pName); if (sp.client) { cName = sp.client; pName = sp.project; } }
      if (!pName) errors.push('falta el nombre del proyecto');
      else if (pName.length < 2 || pName.length > 120) errors.push('el nombre del proyecto necesita entre 2 y 120 caracteres');
      if (!cName) errors.push('falta el cliente (columna «Cliente» o «Cliente · Proyecto»)');
      const kindV = enumOf(raw, 'kind', 'projectKind', errors, 'el tipo');
      const st = enumOf(raw, 'status', 'projectStatus', errors, 'el estado');
      const fee = parseMoney(cell(raw, map, 'fee'), styles.fee), rate = parseMoney(cell(raw, map, 'hourly_rate'), styles.hourly_rate);
      if (fee.error) errors.push(fee.error); if (rate.error) errors.push(rate.error);
      if ((fee.cents ?? 0) < 0 || (rate.cents ?? 0) < 0) errors.push('los montos no pueden ser negativos');
      const hoursV = cell(raw, map, 'hours'), hours = parseDurationText(hoursV, styles.hours);
      if (hours.error) errors.push(hours.error.replace('pasa de 24 horas en un día', 'no es válida'));
      const hoursMin = hoursV && /^[\d.,]+$/.test(hoursV) ? Math.round((parseNumber(hoursV, styles.hours) ?? 0) * 60) : hours.minutes;
      const start = date(raw, 'start_on', 'inicio', errors) || null, end = date(raw, 'end_on', 'fin', errors) || null;
      const k = kindV || 'one_off';
      const currency = cur(raw, errors, fee.currency || rate.currency || null);
      if (k === 'retainer' && !(fee.cents > 0)) errors.push('un proyecto mensual necesita el fee mensual');
      const pricing = k === 'retainer' ? 'fixed' : (rate.cents > 0 && !(fee.cents > 0) ? (hoursMin ? 'capped' : 'hourly') : 'fixed');
      if (k === 'one_off' && pricing === 'fixed' && !(fee.cents > 0)) errors.push('falta el precio del proyecto (o la tarifa por hora)');
      if (start && end && end < start) errors.push('la fecha de fin es anterior a la de inicio');
      const status2 = st || 'active';
      if (['done', 'cancelled'].includes(status2) && !end) errors.push('para un proyecto terminado o cancelado falta la fecha de fin');
      let ref = null;
      if (cName && pName) {
        const existing = matchClient(cName, ctx.clients);
        if (existing && ctx.projects.some(p => p.client_id === existing.id && norm(p.name) === norm(pName))) { status = 'skip'; warnings.push(`ya existe «${existing.name} · ${pName}»: esta fila se saltea`); }
        else {
          const dk = norm(cName) + '|' + norm(pName);
          if (seen.has(dk)) { status = 'skip'; warnings.push(`«${cName} · ${pName}» ya está en la fila ${seen.get(dk)}: esta fila se saltea`); }
          else { seen.set(dk, line); if (status !== 'skip') ref = clientRef(cName, currency, errors, creates); }
        }
      }
      const clientCur = ref?.client?.currency || (ref?.client_key ? newClients.get(ref.client_key)?.currency : null);
      data = { ...(ref ? { client_id: ref.client_id, client_key: ref.client_key } : {}), name: pName, kind: k, status: status2, currency: currency || clientCur || base,
        fee_cents: fee.cents ?? 0, pricing, hourly_rate_cents: pricing === 'fixed' ? null : rate.cents, hours_budget_minutes: hoursMin ?? null,
        start_on: start || ctx.today, end_on: end, ...normalizeOwners(person(raw, 'owner', errors), person(raw, 'co_owner', errors)) };
      if (!start) warnings.push('sin fecha de inicio: se toma hoy');
      label = (cName ? cName + ' · ' : '') + pName;
    }

    if (kind === 'time') {
      const d = date(raw, 'date', 'fecha', errors);
      if (!cell(raw, map, 'date')) errors.push('falta la fecha');
      else if (d && d > ctx.today) warnings.push('la fecha es futura');
      const dur = parseDurationText(cell(raw, map, 'duration'), styles.duration, unitOf('duration'));
      if (dur.error) errors.push(dur.error); else if (dur.minutes == null) errors.push('falta la duración');
      let who = cell(raw, map, 'person');
      if (!who && (cell(raw, map, 'first_name') || cell(raw, map, 'last_name'))) who = [cell(raw, map, 'first_name'), cell(raw, map, 'last_name')].filter(Boolean).join(' ');
      let member_id = ctx.meId;
      if (who) { const r = matchPerson(who, ctx.members); if (r.error) errors.push(r.error); else member_id = r.id; }
      if (member_id && member_id !== ctx.meId && !ctx.canAllTime) errors.push(`solo podés importar tus propias horas (la fila es de ${ctx.members.find(m => m.id === member_id)?.name || who})`);
      const bill = parseBool(cell(raw, map, 'billable'));
      if (bill === undefined) errors.push(`«${cell(raw, map, 'billable')}» en Facturable: usá Sí o No`);
      const cName = cell(raw, map, 'client'), pName = cell(raw, map, 'project');
      let pref = {};
      if (!pName) errors.push('falta el proyecto');
      else {
        const f = findProject(cName, pName, ctx);
        if (f.project) pref = { project_id: f.project.id, project: f.project };
        else if (f.ambiguous) errors.push(`hay más de un proyecto «${pName}»: agregá la columna Cliente o usá «Cliente · Proyecto»`);
        else if (!f.clientName) errors.push(`el proyecto «${pName}» no existe: agregá la columna Cliente o usá «Cliente · Proyecto»`);
        else if (!opts.createProjects || !ctx.canCreateProjects) errors.push(`el proyecto «${f.clientName} · ${f.name}» no existe` + (ctx.canCreateProjects ? ': elegí «Crear los proyectos que faltan»' : ''));
        else {
          const cref = f.client ? { client_id: f.client.id } : clientRef(f.clientName, null, errors, creates);
          if (cref) {
            const pk = norm(f.clientName) + '|' + norm(f.name);
            if (!newProjects.has(pk)) newProjects.set(pk, { key: pk, ...cref, client_name: f.client?.name || f.clientName, name: f.name, currency: f.client?.currency || base });
            creates.push(`proyecto «${newProjects.get(pk).client_name} · ${f.name}»`);
            pref = { project_key: pk };
          }
        }
      }
      const task = cell(raw, map, 'task'), note = [task, cell(raw, map, 'note')].filter(Boolean).filter((x, j, a) => a.indexOf(x) === j).join(' — ');
      if (note.length > 1000) errors.push('la nota pasa de 1000 caracteres');
      data = { member_id, project_id: pref.project_id, project_key: pref.project_key, date: d, minutes: dur.minutes, billable: bill !== false, note: note || null };
      const pr = pref.project, cl = pr && ctx.clients.find(c => c.id === pr.client_id);
      label = `${fmtDmy(d) || cell(raw, map, 'date')} · ${pr ? (cl ? cl.name + ' · ' : '') + pr.name : pName}`;
    }

    if (kind === 'invoices') {
      const number = cell(raw, map, 'number');
      if (!number) errors.push('falta el número de la factura');
      else if (number.length > 40) errors.push('el número pasa de 40 caracteres');
      let cName = cell(raw, map, 'client');
      if (!cName) errors.push('falta el cliente');
      const issue = date(raw, 'issue_date', 'emisión', errors);
      if (!cell(raw, map, 'issue_date')) errors.push('falta la fecha de emisión');
      else if (issue && issue > ctx.today) errors.push(`la fecha de emisión ${fmtDmy(issue)} es futura: acá van facturas ya emitidas`);
      const due = date(raw, 'due_date', 'vencimiento', errors);
      if (issue && due && due < issue) errors.push('el vencimiento es anterior a la emisión');
      const sub = parseMoney(cell(raw, map, 'subtotal'), styles.subtotal), tot = parseMoney(cell(raw, map, 'total'), styles.total), paidM = parseMoney(cell(raw, map, 'paid'), styles.paid);
      for (const x of [sub, tot, paidM]) if (x.error) errors.push(x.error);
      const currency = cur(raw, errors, sub.currency || tot.currency || null);
      const pctRaw = cell(raw, map, 'tax_pct');
      let pct = pctRaw ? parseNumber(pctRaw.replace('%', ''), styles.tax_pct) : null;
      if (pctRaw && (pct == null || pct < 0 || pct > 100)) { errors.push(`el IVA «${pctRaw}» no es un porcentaje válido`); pct = null; }
      let subtotal = sub.cents, total = tot.cents;
      if (subtotal == null && total == null) errors.push('falta el importe (columna Neto o Total)');
      if (pct == null) pct = subtotal != null && total != null && subtotal > 0 ? Math.round(((total / subtotal) - 1) * 10000) / 100 : 0;
      if (subtotal == null && total != null) {
        subtotal = Math.round(total / (1 + pct / 100));
        for (const d2 of [0, -1, 1]) if (subtotal + d2 + Math.round(((subtotal + d2) * pct) / 100) === total) { subtotal += d2; break; }
      }
      const taxC = subtotal != null ? Math.round((subtotal * pct) / 100) : null, computed = subtotal != null ? subtotal + taxC : null;
      if (subtotal != null && subtotal <= 0) errors.push('el importe tiene que ser mayor a cero');
      if (computed != null && total != null && Math.abs(computed - total) > 1) errors.push(`el total no cierra: ${money(subtotal)} + IVA ${String(pct).replace('.', ',')} % = ${money(computed)} y la planilla dice ${money(total)}`);
      const stV = enumOf(raw, 'status', 'invoiceStatus', errors, 'el estado');
      let paid = paidM.cents;
      if (paid == null && stV === 'paid') paid = computed;
      if (stV === 'partial' && !(paid > 0)) errors.push('dice «cobro parcial» pero falta cuánto se cobró (columna Cobrado)');
      if (paid != null && paid < 0) errors.push('lo cobrado no puede ser negativo');
      if (paid != null && computed != null && paid > computed + 1) errors.push(`lo cobrado (${money(paid)}) supera el total (${money(computed)})`);
      if (paid != null && computed != null && paid > computed) paid = computed;
      let paidOn = date(raw, 'paid_on', 'cobro', errors);
      if (paid > 0 && !paidOn) { paidOn = due && due <= ctx.today ? due : issue; if (issue) warnings.push(`sin fecha de cobro: se toma el ${fmtDmy(paidOn)}`); }
      if (paidOn && issue && paidOn < issue) errors.push('la fecha de cobro es anterior a la emisión');
      if (paidOn && paidOn > ctx.today) errors.push('la fecha de cobro es futura');
      const ft = enumOf(raw, 'fiscal_type', 'fiscalType', errors, 'el tipo de comprobante');
      const fxRaw = cell(raw, map, 'fx_rate');
      let fx = fxRaw ? parseNumber(fxRaw, styles.fx_rate) : null;
      if (fxRaw && !(fx > 0)) { errors.push(`el tipo de cambio «${fxRaw}» no es válido`); fx = null; }
      let ref = null;
      if (cName) ref = clientRef(cName, currency, errors, creates);
      const curF = currency || ref?.client?.currency || (ref?.client_key ? newClients.get(ref.client_key)?.currency : null) || base;
      if (curF !== base && !fx && issue && rateOn(ctx.rates || [], curF, issue, base) == null) errors.push(`falta el tipo de cambio de ${curF} al ${fmtDmy(issue)}: agregá la columna «Tipo de cambio» o cargalo en Configuración`);
      if (number) {
        const nk = norm(number);
        if ((ctx.invoices || []).some(x => x.external_number && norm(x.external_number) === nk)) errors.push(`la factura ${number} ya se importó antes`);
        else if (seen.has(nk)) errors.push(`la factura ${number} está repetida (también en la fila ${seen.get(nk)})`);
        else seen.set(nk, line);
      }
      let project_id = null;
      const pName = cell(raw, map, 'project');
      if (pName) { const f = findProject(ref?.client?.name || '', pName, ctx); if (f.project) project_id = f.project.id; else warnings.push(`el proyecto «${pName}» no existe: la factura se importa sin proyecto`); }
      const desc = cell(raw, map, 'description') || `Factura ${number} (importada)`;
      data = { ...(ref ? { client_id: ref.client_id, client_key: ref.client_key } : {}), external_number: number, currency: curF, issue_date: issue,
        due_date: due || null, tax_pct: pct, fiscal_type: ft || 'none', fiscal_number: cell(raw, map, 'fiscal_number') || null, cae: cell(raw, map, 'cae') || null,
        fx_rate: fx, lines: [{ description: desc.slice(0, 300), quantity: 1, unit_cents: subtotal, project_id }],
        paid_cents: paid > 0 ? paid : 0, paid_on: paid > 0 ? paidOn : null, total_cents: computed };
      label = `${number} · ${cName}${computed != null ? ' · ' + money(computed) + ' ' + curF : ''}`;
    }

    if (errors.length) status = 'error';
    out.push({ line, status, errors, warnings, creates, data, label });
  });
  const counts = { ok: out.filter(r => r.status === 'ok').length, error: out.filter(r => r.status === 'error').length, skip: out.filter(r => r.status === 'skip').length,
    creates: out.filter(r => r.status === 'ok' && r.creates.length).length };
  // solo se crean los clientes y proyectos que usa alguna fila sin error
  const usedC = new Set(), usedP = new Set();
  for (const r of out) if (r.status === 'ok') { if (r.data.client_key) usedC.add(r.data.client_key); if (r.data.project_key) usedP.add(r.data.project_key); }
  for (const p of newProjects.values()) if (usedP.has(p.key) && p.client_key) usedC.add(p.client_key);
  return { rows: out, counts, dateOrder: order, newClients: [...newClients.values()].filter(c => usedC.has(c.key)), newProjects: [...newProjects.values()].filter(p => usedP.has(p.key)) };
}

/** Errores para mostrar: «Fila 12: la fecha 31/02/2026 no existe». */
export const rowMessages = r => r.errors.map(e => `Fila ${r.line}: ${e}`);

/** Parte una lista en tandas de `size`. */
export const chunks = (list, size = CHUNK) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
