// Configuración pública y cabeceras de seguridad de Growthfy. Las usan server.mjs (desarrollo / VPS) y build.mjs (sitio estático
// para Vercel); la CSP es la misma en los dos. Sin dependencias.
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Carpetas y archivos que se publican. Todo lo demás (lib/, supabase/, tests/, docs/, .env…) nunca se sirve. */
export const PUBLIC_DIRS = ['ui', 'assets', 'js', 'views'];
export const PUBLIC_FILES = ['index.html', 'portal.html', 'admin.html', 'privacidad.html'];   // portal.html: vista pública para clientes (link privado con token); admin.html: backoffice del producto (solo cuentas de app_developer; se abre en /admin); privacidad.html: política de privacidad pública (la piden Meta y Google)

// Claves públicas que el navegador puede ver. Nunca agregar secretos acá: la service_role queda en Supabase.
export const CONFIG_KEYS = {
  SUPABASE_URL: '',
  SUPABASE_ANON_KEY: '',
  APP_NAME: 'Growthfy',
  LOCALE: 'es-AR',
  CURRENCY: 'ARS',
  REPORT_CURRENCY: 'USD',
  TIMEZONE: 'America/Argentina/Buenos_Aires',
};

/** Lee .env (clave=valor) sin pisar variables ya definidas. */
export function loadEnvFile(file = path.join(ROOT, '.env')) {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('='), key = line.slice(0, i).trim(), value = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

export function configJs(env = process.env) {
  const config = Object.fromEntries(Object.entries(CONFIG_KEYS).map(([k, d]) => [k, env[k] ?? d]));
  return `window.APP_CONFIG = ${JSON.stringify(config)};\n`;
}

/** La clave pública nunca puede ser la secreta. */
export function looksSecret(key = '') { return key.includes('service_role') || key.startsWith('sb_secret_'); }

/** Las páginas HTML que se sirven (la CSP cubre a todas: sus scripts en línea se autorizan por hash). */
export function publicHtml() {
  return PUBLIC_FILES.filter(f => f.endsWith('.html')).map(f => readFileSync(path.join(ROOT, f), 'utf8'));
}

export function inlineScriptHashes(html) {
  const out = [];
  for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
    if (m[1].trim()) out.push(`'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  }
  return out;
}

/**
 * CSP: solo lo que la app carga (ella misma, jsDelivr para Alpine/Basecoat/supabase-js, Google Fonts y Supabase).
 * 'unsafe-eval' lo necesita Alpine (evalúa las expresiones de las vistas). Los scripts en línea (el del tema en index.html) se autorizan por su hash, de todas las páginas públicas.
 */
export function csp(pages = publicHtml()) {
  const hashes = [...new Set([pages].flat().flatMap(inlineScriptHashes))];
  return [
    "default-src 'self'",
    `script-src ${["'self'", "'unsafe-eval'", ...hashes, 'https://cdn.jsdelivr.net'].join(' ')}`,
    "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://cdn.jsdelivr.net",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

export function securityHeaders(pages) {
  return {
    'Content-Security-Policy': csp(pages),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  };
}
