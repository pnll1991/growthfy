// Texto: funciones puras sin DOM ni red, compartidas por la app, el portal y el backoffice (tests/text.test.mjs).

/** Primera letra en mayúscula («noviembre» → «Noviembre»). */
export const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
/** Texto recortado, o null si queda vacío (campos opcionales). */
export const textOrNull = v => (v == null ? '' : String(v)).trim() || null;

/** Escapa un texto para meterlo en HTML (contenido o atributo entre comillas). */
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * Celda de CSV. Neutraliza fórmulas (=, +, -, @ al principio) para que Excel no las ejecute, salvo números y teléfonos (solo dígitos y
 * separadores: «-1500,50» y «+54 9 11 5555-1234» quedan igual; sin letras ni operadores no hay fórmula peligrosa).
 * Pone comillas si la celda tiene comillas, el separador o un salto de línea.
 */
export function csvCell(v, sep = ';') {
  let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?[\d\s.,()/-]+$/.test(s)) s = "'" + s;
  return s.includes('"') || s.includes(sep) || /[\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
/** CSV separado por punto y coma (Excel en es-AR), con BOM para que abra bien los acentos. `rows` incluye el encabezado si `header` es null. */
export function toCsv(header, rows) {
  return '﻿' + (header ? [header, ...rows] : rows).map(r => r.map(v => csvCell(v)).join(';')).join('\r\n') + '\r\n';
}

/** Link de WhatsApp de un teléfono (solo dígitos, con código de país), o '' si no parece un número. */
export const waLink = phone => { const d = String(phone || '').replace(/\D/g, ''); return d.length >= 6 ? 'https://wa.me/' + d : ''; };
/** href «tel:» de un teléfono (dígitos y «+»), o ''. */
export const telHref = phone => { const t = String(phone || '').replace(/[^\d+]/g, ''); return t ? 'tel:' + t : ''; };

/** JSON con sangría para mostrar; si no se puede serializar, el texto tal cual. */
export const prettyJson = v => { try { return JSON.stringify(v, null, 2); } catch (_) { return String(v); } };
/** Reporte de error como texto para el portapapeles (consola dev y backoffice). */
export const reportText = r => `Reporte ${r.id}\n${r.reporter_name || ''} <${r.reporter_email || ''}> · ${r.tenant_name || 'sin empresa'}\n${new Date(r.created_at).toLocaleString()}\n\n${r.message}\n\nContexto:\n${prettyJson(r.context)}`;
