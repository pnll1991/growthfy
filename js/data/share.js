// Links privados para clientes (share_link, docs/DATA-MODEL.md → Fase 2). El token va en el # para que no viaje en logs ni en el Referer.
export const PORTAL_PATH = '/portal.html';
/** URL pública de un token. En la demo agrega ?demo para que el portal use los datos ficticios. */
export function shareUrl(token, { origin = globalThis.location?.origin || '', demo = false } = {}) {
  return `${origin}${PORTAL_PATH}${demo ? '?demo' : ''}#t=${encodeURIComponent(token)}`;
}
/** Token desde el hash de la URL del portal (`#t=…`). */
export function tokenFromHash(hash = globalThis.location?.hash || '') {
  const m = String(hash).match(/[#&]t=([^&]+)/); return m ? decodeURIComponent(m[1]) : '';
}
/** Token nuevo para la demo (en producción lo genera la base: 32 bytes en base64url). */
export function newToken() {
  const b = new Uint8Array(32); globalThis.crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
