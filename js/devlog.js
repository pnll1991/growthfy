// Registro de errores para la consola de desarrollo (migración 20261102000100_dev_console.sql).
// Junta los errores de JavaScript y los errores que se le muestran al usuario, los guarda en memoria (los últimos van adjuntos
// a cada «Reportar un error») y, con sesión iniciada, los envía a la base con log_client_event. Nunca rompe la app: si el envío
// falla, se ignora. La base limita cuántos acepta por persona; acá además se evitan repetidos.
import { demo, db } from './core.js';

const RECENT_MAX = 20, SEND_MAX = 30, DEDUPE_MS = 60_000;
const recent = [];          // { at, level, source, message, page, detail }
const lastSent = new Map(); // clave → instante del último envío
let sent = 0, enabled = false, missing = false;

const page = () => (location.hash.replace(/^#\/?/, '').split(/[/?]/)[0]) || '';
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };

/** Se activa al entrar a la app con sesión y se apaga al salir: sin sesión la base no acepta logs. */
export function setLogging(on) { enabled = !!on && !demo && !!db; }

/** Últimos eventos (para adjuntarlos a un reporte). */
export const recentEvents = () => recent.map(e => ({ ...e }));

/** Registra un evento. level: error | warn | info. source: js | promise | toast | api… (minúsculas). */
export function logEvent(level, source, message, detail = {}) {
  try {
    const ev = { at: new Date().toISOString(), level, source, message: clip(message, 2000), page: page(), detail };
    recent.push(ev); if (recent.length > RECENT_MAX) recent.shift();
    if (!enabled || missing || sent >= SEND_MAX) return;
    const key = source + '|' + ev.message, now = Date.now();
    if (now - (lastSent.get(key) || 0) < DEDUPE_MS) return;
    lastSent.set(key, now); sent++;
    const d = { ...detail, url: location.pathname + location.hash, ua: navigator.userAgent, at: ev.at };
    db.rpc('log_client_event', { p_level: level, p_source: source, p_message: ev.message, p_page: ev.page, p_detail: d })
      .then(({ error }) => { if (error && ['PGRST202', '42883'].includes(error.code)) missing = true; }, () => {});
  } catch (_) { /* el registro nunca rompe la app */ }
}

/** Datos del navegador que ayudan a reproducir un error. */
export function clientContext() {
  return {
    url: location.pathname + location.hash, page: page(), ua: navigator.userAgent, lang: navigator.language,
    viewport: innerWidth + '×' + innerHeight, dpr: devicePixelRatio, online: navigator.onLine,
    theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light', at: new Date().toISOString(),
  };
}

addEventListener('error', e => {
  // errores de carga de recursos (imágenes, scripts) llegan sin message y con target
  if (!e.message && e.target && e.target !== window) {
    const src = e.target.currentSrc || e.target.src || e.target.href || '';
    if (!src || src === location.href || src === location.origin + location.pathname + location.search) return;   // imagen sin src todavía: no es un error
    return logEvent('warn', 'resource', 'No cargó ' + src, { tag: e.target.tagName });
  }
  logEvent('error', 'js', e.message || 'Error', { file: e.filename, line: e.lineno, col: e.colno, stack: clip(e.error?.stack, 4000) });
}, true);
addEventListener('unhandledrejection', e => {
  const r = e.reason;
  let text = r?.message || (typeof r === 'string' ? r : '');
  if (!text) try { text = JSON.stringify(r); } catch (_) { /* circular */ }
  logEvent('error', 'promise', clip(text, 500) || 'Promesa rechazada', { code: r?.code, stack: clip(r?.stack, 4000) });
});
