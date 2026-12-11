// La sesión arranca con el catálogo de rutas. Cada vista se monta cuando se abre.
import { modules } from './core.js';
import { createViews } from './views.js';
import './devlog.js';   // primero: así registra también los errores del arranque
import { createShell, watchPageTitle, keepPopoversOnScreen } from './shell.js';
import { createAlerts } from './alerts.js';
import { trackVisit, screenOf } from './track.js';
import { startMotion } from './motion.js';
import { startScrollFade } from './scroll-fade.js';
import { loadAlpine } from './alpine.js';

const Alpine = await loadAlpine();

// x-progress="valor": convierte una barra en un indicador accesible (rol y valor actual para lectores de pantalla). Usar siempre con aria-label.
Alpine.directive('progress', (el, { expression }, { evaluateLater, effect }) => {
  el.setAttribute('role', 'progressbar'); el.setAttribute('aria-valuemin', '0'); el.setAttribute('aria-valuemax', '100');
  const get = evaluateLater(expression);
  effect(() => get(v => el.setAttribute('aria-valuenow', String(Math.round(Math.max(0, Math.min(100, Number(v) || 0)))))));
});

Alpine.store('app', createShell(createViews(Alpine, modules)));
Alpine.store('alerts', createAlerts());
// Contadores del menú lateral: cada módulo pone el suyo (null = no mostrar).
Alpine.store('counts', { clients: null, projects: null, tasks: null, invoices: null, deals: null, proposals: null, content: null, bots: null, devNew: null });

Alpine.start();
watchPageTitle();   // teléfono: la miga no repite el h1 mientras se ve (js/shell.js)
keepPopoversOnScreen();   // los menús desplegables no se abren fuera de la pantalla (js/shell.js)
startScrollFade();   // fundido en las tiras que se desplazan de costado (js/scroll-fade.js)
startMotion();   // «Guardando…» con indicador giratorio (js/motion.js)
// Visitas del producto (backoffice → Visitas): ingreso, alta y cada pantalla que abre una persona con sesión.
Alpine.effect(() => { const app = Alpine.store('app'); const screen = screenOf(app.view, app.page); if (screen != null) trackVisit(screen); });
