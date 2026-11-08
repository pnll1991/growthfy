// Versión de Alpine de todas las páginas (app, portal, backoffice y consentimiento OAuth): para actualizarla se cambia solo acá.
export const ALPINE_URL = 'https://cdn.jsdelivr.net/npm/alpinejs@3.17.5/dist/module.esm.min.js';

/** Carga Alpine, lo deja en window.Alpine (las vistas lo usan así) y lo devuelve. */
export async function loadAlpine() {
  const { default: Alpine } = await import(ALPINE_URL);
  window.Alpine = Alpine;
  return Alpine;
}
