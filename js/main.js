// Punto de entrada: registra los módulos, monta sus vistas y arranca Alpine.
import { modules } from './core.js';
import './devlog.js';   // primero: así registra también los errores del arranque
import { createShell, watchPageTitle, keepPopoversOnScreen } from './shell.js';
import { createAlerts } from './alerts.js';
import { trackVisit, screenOf } from './track.js';
import { startMotion } from './motion.js';
import { startScrollFade } from './scroll-fade.js';
import './modules/home.js';
import './modules/crm.js';
import './modules/proposals.js';
import './modules/clients.js';
import './modules/strategy.js';
import './modules/projects.js';
import './modules/tasks.js';
import './modules/content.js';
import './modules/time.js';
import './modules/capacity.js';
import './modules/invoices.js';
import './modules/expenses.js';
import './modules/reports.js';
import './modules/team.js';
import './modules/agency.js';
import './modules/assistant.js';
import './modules/notifications.js';
import './modules/import.js';
import './modules/connections.js';
import './modules/dev.js';
import { loadAlpine } from './alpine.js';

const Alpine = await loadAlpine();

// x-progress="valor": convierte una barra en un indicador accesible (rol y valor actual para lectores de pantalla). Usar siempre con aria-label.
Alpine.directive('progress', (el, { expression }, { evaluateLater, effect }) => {
  el.setAttribute('role', 'progressbar'); el.setAttribute('aria-valuemin', '0'); el.setAttribute('aria-valuemax', '100');
  const get = evaluateLater(expression);
  effect(() => get(v => el.setAttribute('aria-valuenow', String(Math.round(Math.max(0, Math.min(100, Number(v) || 0)))))));
});

Alpine.store('app', createShell());
Alpine.store('alerts', createAlerts());
// Contadores del menú lateral: cada módulo pone el suyo (null = no mostrar).
Alpine.store('counts', { clients: null, projects: null, tasks: null, invoices: null, deals: null, proposals: null, content: null, devNew: null });

// Las vistas son archivos HTML en /views: se descargan juntas y se montan en #views.
const live = modules.filter(m => m.template);
const html = await Promise.all(live.map(m => fetch(m.template).then(r => r.text())));
const views = document.getElementById('views');
live.forEach((m, i) => {
  const name = m.dataName || m.id;   // dataName: cuando el id es una palabra reservada de JS (p. ej. «import»)
  Alpine.data(name, m.component);
  views.insertAdjacentHTML('beforeend', `<div data-module="${m.id}" x-data="${name}">${html[i]}</div>`);
});

Alpine.start();
watchPageTitle();   // teléfono: la miga no repite el h1 mientras se ve (js/shell.js)
keepPopoversOnScreen();   // los menús desplegables no se abren fuera de la pantalla (js/shell.js)
startScrollFade();   // fundido en las tiras que se desplazan de costado (js/scroll-fade.js)
startMotion();   // «Guardando…» con indicador giratorio (js/motion.js)
// Visitas del producto (backoffice → Visitas): ingreso, alta y cada pantalla que abre una persona con sesión.
Alpine.effect(() => { const app = Alpine.store('app'); const screen = screenOf(app.view, app.page); if (screen != null) trackVisit(screen); });
