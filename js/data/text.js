// Texto: funciones puras sin DOM ni red, compartidas por la app, el portal y el backoffice (tests/text.test.mjs).

/** Escapa un texto para meterlo en HTML (contenido o atributo entre comillas). */
/** CSV separado por punto y coma (Excel en es-AR), con BOM para que abra bien los acentos. `rows` incluye el encabezado si `header` es null. */
export function toCsv(header, rows) {
  const cell = v => { const s = v == null ? '' : String(v); return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return '\uFEFF' + (header ? [header, ...rows] : rows).map(r => r.map(cell).join(';')).join('\r\n') + '\r\n';
}

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
