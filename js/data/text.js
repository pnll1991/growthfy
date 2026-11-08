// Texto: funciones puras sin DOM ni red, compartidas por la app, el portal y el backoffice (tests/text.test.mjs).

/** Escapa un texto para meterlo en HTML (contenido o atributo entre comillas). */
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
