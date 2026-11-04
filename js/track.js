// Visitas del producto (backoffice → Visitas). Registra cuando alguien llega al ingreso / alta y cada pantalla de la app que abre (main.js lo engancha a la vista y a la pantalla del shell).
// Privacidad: no guarda IP ni usa cookies; solo un id aleatorio por navegador (localStorage), la pantalla (sin datos de la URL),
// el sitio de origen (solo el dominio), las UTM de la campaña y el tipo de dispositivo. Respeta «No rastrear» (DNT) y nunca rompe la app.
// Real: track_visit (migración 20261113000100_backoffice.sql). Demo y sin base: no hace nada.
import { demo, db } from './core.js';

const KEY = 'gf:vid';
const visitorId = () => {
  try {
    let id = localStorage.getItem(KEY);
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(id || '')) {
      id = (crypto.randomUUID?.() || Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36);
      localStorage.setItem(KEY, id);
    }
    return id;
  } catch (_) { return null; }
};
const device = () => { const w = innerWidth; return w < 640 ? 'mobile' : w < 1024 ? 'tablet' : 'desktop'; };
const referrerHost = () => {
  try {
    const h = new URL(document.referrer).hostname.toLowerCase();
    return h && h !== location.hostname ? h : null;
  } catch (_) { return null; }
};

let last = '', utm = null;
/** Registra la visita a una pantalla (path = nombre de la pantalla, «» para el ingreso). Una sola vez seguida por pantalla. */
export function trackVisit(path = '') {
  try {
    if (demo || !db || navigator.doNotTrack === '1' || last === path) return;
    const vid = visitorId(); if (!vid) return;
    last = path;
    if (!utm) { const q = new URLSearchParams(location.search); utm = { s: q.get('utm_source'), m: q.get('utm_medium'), c: q.get('utm_campaign') }; }
    const first = !trackVisit.sent; trackVisit.sent = true;
    db.rpc('track_visit', { p_visitor: vid, p_path: String(path).slice(0, 100), p_referrer: first ? referrerHost() : null,
      p_utm_source: first ? utm.s : null, p_utm_medium: first ? utm.m : null, p_utm_campaign: first ? utm.c : null, p_device: device() }).then(() => {}, () => {});
  } catch (_) { /* las visitas nunca rompen la app */ }
}

/** Pantalla actual según la vista del shell: '' = ingreso / alta, 'onboard' = crear la agencia, el id del módulo dentro de la app; null = no registrar (cargando, etc.). */
export const screenOf = (view, page) => (view === 'login' ? '' : view === 'onboard' ? 'onboard' : view === 'app' && page ? String(page).toLowerCase().replace(/[^a-z0-9_-]/g, '') : null);
