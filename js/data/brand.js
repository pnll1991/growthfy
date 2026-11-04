// Sello único de la agencia en todos los documentos y en el portal (docs/DATA-MODEL.md → «Contacto, cobros y marca»).
// Si hay logo (https) se usa; si no carga o no existe, un monograma con las iniciales en un color estable. Funciones puras.
const httpsUrl = v => { try { return new URL(v).protocol === 'https:'; } catch { return false; } };
/** Iniciales de la agencia: «Impulso Digital» → «ID», «Growthfy» → «GR». */
export function initials(name = '') {
  const w = String(name).trim().split(/\s+/).filter(Boolean);
  return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || '?').slice(0, 2)).toUpperCase();
}
/** Tono (0–359) estable a partir de un texto: el mismo nombre siempre da el mismo color. */
export function hueOf(text = '') { let h = 0; for (const c of String(text)) h = (h * 31 + c.charCodeAt(0)) % 3600; return Math.round(h * 137.508) % 360; }
/**
 * { kind: 'logo' | 'monogram', url, initials, hue, name } — el llamador muestra el logo y, si falla la carga (`onerror`), pasa al monograma.
 * `agency`: { name, logo_url }.
 */
export function brandMark(agency = {}) {
  const name = agency.name || agency.legal_name || '';
  const base = { name, initials: initials(name), hue: hueOf(name) };
  return agency.logo_url && httpsUrl(agency.logo_url) ? { kind: 'logo', url: agency.logo_url, ...base } : { kind: 'monogram', url: null, ...base };
}
/** Líneas de contacto para el pie de un documento: [«hola@…», «+54 …», «https://…»] sin vacíos. */
export function contactLines(agency = {}) {
  return [agency.contact_email, agency.contact_whatsapp || agency.contact_phone, agency.website].map(x => String(x || '').trim()).filter(Boolean);
}
/** Link de WhatsApp (`https://wa.me/…`) desde un número en cualquier formato; '' si no tiene dígitos suficientes. */
export function whatsappUrl(number, text = '') {
  const d = String(number || '').replace(/\D/g, '');
  return d.length >= 8 ? `https://wa.me/${d}${text ? '?text=' + encodeURIComponent(text) : ''}` : '';
}

// ---------------------------------------------------------------- validación de «Contacto y cobros» (Configuración)
const digitsOf = v => String(v || '').replace(/\D/g, '');
/** Teléfono/WhatsApp: dígitos, espacios, guiones y paréntesis; el «+» solo al principio. `min`–`max` dígitos. */
const phoneOk = (v, min, max) => /^\+?[\d\s()-]+$/.test(v) && digitsOf(v).length >= min && digitsOf(v).length <= max;
/**
 * Errores de los datos de contacto y cobro, por columna: { contact_email, contact_whatsapp, contact_phone, website, payment_instructions, payment_link, document_footer }.
 * Todos son opcionales: vacío no es error. `f` tiene los valores tal cual se escriben (texto o null).
 */
export function contactErrors(f = {}) {
  const e = {}, t = k => String(f[k] ?? '').trim();
  if (t('contact_email') && !/^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/.test(t('contact_email'))) e.contact_email = 'El email no parece válido: revisá que tenga @ y un dominio (hola@tuagencia.com).';
  if (t('contact_whatsapp') && !phoneOk(t('contact_whatsapp'), 8, 16)) e.contact_whatsapp = 'El WhatsApp lleva solo números y el + inicial, de 8 a 16 dígitos, con código de país: +54 9 11…';
  if (t('contact_phone') && !phoneOk(t('contact_phone'), 6, 16)) e.contact_phone = 'El teléfono lleva solo números, espacios y guiones, de 6 a 16 dígitos.';
  if (t('website') && !(httpsUrl(t('website')) && !/\s/.test(t('website')))) e.website = 'La web tiene que empezar con https:// (por ejemplo https://tuagencia.com).';
  if (String(f.payment_instructions ?? '').trim().length > 1000) e.payment_instructions = `Las instrucciones de cobro admiten hasta 1000 caracteres (hoy tienen ${String(f.payment_instructions).trim().length}).`;
  if (t('payment_link') && !(httpsUrl(t('payment_link')) && !/\s/.test(t('payment_link')))) e.payment_link = 'El link de cobro tiene que empezar con https://';
  if (t('document_footer').length > 200) e.document_footer = `El pie de los documentos admite hasta 200 caracteres (hoy tiene ${t('document_footer').length}).`;
  return e;
}
/**
 * Lista «Para que tus documentos se vean profesionales»: [{ key, label, ok }] con email, WhatsApp (o teléfono), cómo cobrar (instrucciones o link) y logo.
 * `agency`: { contact_email, contact_whatsapp, contact_phone, payment_instructions, payment_link, logo_url }; cuenta como cargado solo lo válido.
 */
export function brandChecklist(agency = {}) {
  const err = contactErrors(agency), has = k => !!String(agency[k] ?? '').trim() && !err[k];
  return [
    { key: 'email', label: 'email', ok: has('contact_email') },
    { key: 'whatsapp', label: 'WhatsApp', ok: has('contact_whatsapp') || has('contact_phone') },
    { key: 'payment', label: 'cómo cobrar', ok: has('payment_instructions') || has('payment_link') },
    { key: 'logo', label: 'logo', ok: httpsUrl(String(agency.logo_url || '').trim()) },
  ];
}

/**
 * Texto de una línea de factura para el CLIENTE: sin jerga interna. «Re-facturación: Pauta Meta (tarjeta de la agencia)» → «Pauta Meta (pagado por cuenta tuya, al costo)»;
 * quita el paréntesis que nombra medios de pago internos de la agencia y pasa períodos ISO a texto («— 2026-11» → «— noviembre 2026»).
 */
export function clientLineText(desc) {
  let s = String(desc ?? '').trim();
  const rebill = /^re-?facturaci[oó]n( de [^:]+)?:\s*/i.test(s);
  s = s.replace(/^re-?facturaci[oó]n( de [^:]+)?:\s*/i, '');
  s = s.replace(/\s*\([^)]*\b(tarjeta|agencia|interno|corporativ\w*|caja)\b[^)]*\)/gi, '');
  s = s.replace(/(\s[—-]\s)(\d{4})-(0[1-9]|1[0-2])(?!\d|-)/g, (_, sep, y, m) => sep + new Intl.DateTimeFormat('es-AR', { month: 'long', timeZone: 'UTC' }).format(Date.UTC(+y, +m - 1, 1)) + ' ' + y);
  return rebill ? s + ' (pagado por cuenta tuya, al costo)' : s;
}
