// Cifrado de las credenciales de ARCA (certificado, clave privada y ticket de WSAA) antes de guardarlas en la base.
// AES-256-GCM con la clave ARCA_SECRET_KEY (32 bytes en base64, secreto de la Edge Function: nunca en la base ni en el repo).
// Formato: «v1:<iv base64>:<cifrado base64>». WebCrypto: corre igual en Deno (Edge Function) y en Node (tests/arca.test.mjs).

const enc = new TextEncoder(), dec = new TextDecoder();
const toB64 = bytes => { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s); };
const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function importKey(secret) {
  let raw;
  try { raw = fromB64(String(secret || '')); } catch { raw = new Uint8Array(); }
  if (raw.length !== 32) throw new Error('ARCA_SECRET_KEY tiene que ser una clave de 32 bytes en base64 (openssl rand -base64 32).');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
/** Clave nueva al azar, en base64 (para pruebas o para generar ARCA_SECRET_KEY). */
export const randomKey = () => toB64(crypto.getRandomValues(new Uint8Array(32)));
export async function encrypt(plain, secret) {
  const key = await importKey(secret), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(String(plain)));
  return `v1:${toB64(iv)}:${toB64(ct)}`;
}
export async function decrypt(box, secret) {
  const [v, iv, ct] = String(box || '').split(':');
  if (v !== 'v1' || !iv || !ct) throw new Error('Credencial guardada con un formato desconocido.');
  const key = await importKey(secret);
  return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, key, fromB64(ct)));
}
