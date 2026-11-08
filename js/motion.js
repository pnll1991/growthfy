// Microinteracciones que el CSS solo no puede detectar (ver ui/motion.css).
//
// Botones ocupados: casi todos los «Guardar» pasan a «Guardando…» y se deshabilitan mientras esperan la base
// (`:disabled="busy" x-text="busy ? 'Guardando…' : 'Guardar'"`). Acá se mira solo el atributo `disabled` de los
// botones y, si el texto termina en «…», se marca `aria-busy="true"`: el CSS le pone el indicador giratorio y los
// lectores de pantalla anuncian que está trabajando. Sin tocar ninguna vista.
const BUSY = /…\s*$/;

function sync(btn) {
  if (!(btn instanceof HTMLButtonElement) || !btn.classList.contains('btn')) return;
  const busy = btn.disabled && BUSY.test(btn.textContent || '');
  if (busy) btn.setAttribute('aria-busy', 'true');
  else if (btn.getAttribute('aria-busy') === 'true') btn.removeAttribute('aria-busy');
}

// ---------------------------------------------------------------------------------------------------------------
// Movimiento del contenido. Regla de oro: se anima lo que LLEGA o CAMBIA, nunca lo que solo se vuelve a mostrar.
// Las animaciones CSS se reinician cada vez que una pantalla pasa de display:none a visible (x-show), y eso hacía que
// al cambiar de sección todo se armara de nuevo por partes. Por eso acá se usan Web Animations (element.animate):
// corren una vez, cuando Alpine inserta filas o tarjetas, cuando aparece un bloque dentro de una pantalla ya abierta
// o cuando cambia una cifra; al volver a una sección ya cargada no se repiten.
// ---------------------------------------------------------------------------------------------------------------
const KPI = '.stat-value, .kpi-value, .rp-kpi-value, .bo-kpi-value, .column-head .count, .tab-count';
const NUM = /\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?/g;
const COUNT_MS = 700;
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SPRING = 'cubic-bezier(0.34, 1.4, 0.64, 1)';
const last = new WeakMap();    // elemento → último texto final que puso la vista
const running = new WeakMap(); // elemento → requestAnimationFrame en curso
const shownAt = new WeakMap(); // .page → cuándo se mostró por última vez
const seen = new WeakMap();     // lista (padre del <template>) → firmas de los ítems que ya entraron
const REVISIT_MS = 1500;        // al abrir una sección, las vistas suelen vaciar y rellenar sus listas al recargar
const counting = new WeakMap(); // elemento → nodo de texto que se está contando (los cuadros intermedios no son de la vista)

export const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const visible = el => el.isConnected && el.getClientRects().length > 0;

/** Separa un texto en partes fijas y números: «$ 1.200» → ['$ ', {v: 1200, dec: 0, group: true}]. */
export function parseFigure(text) {
  if (!text || /[:/]/.test(text)) return null;   // horas «1:30», fracciones «3/5»: no se cuentan
  const parts = []; let at = 0; let nums = 0;
  for (const m of text.matchAll(NUM)) {
    if (m.index > at) parts.push(text.slice(at, m.index));
    const tok = m[0]; const [int, dec = ''] = tok.split(',');
    parts.push({ v: Number(int.replace(/\./g, '') + (dec ? '.' + dec : '')), dec: dec.length, group: int.includes('.') });
    at = m.index + tok.length; nums++;
  }
  if (!nums) return null;
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** Vuelve a armar el texto con cada número llevado a la fracción t (0 → 1) del camino desde `from` (o desde cero). */
export function formatFigure(parts, t, from) {
  let k = 0;
  return parts.map(p => {
    if (typeof p === 'string') return p;
    const a = from?.[k++] ?? 0;
    const v = a + (p.v - a) * t;
    let [int, dec] = Math.abs(v).toFixed(p.dec).split('.');
    if (p.group) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return (v < 0 && Number(v.toFixed(p.dec)) !== 0 ? '-' : '') + int + (dec ? ',' + dec : '');
  }).join('');
}

const numbersOf = parts => parts?.filter(p => typeof p !== 'string').map(p => p.v);

/** Cuenta la cifra de `el` (un solo nodo de texto) desde `fromText` (vacío = desde cero) hasta lo que muestra ahora. */
export function countUp(el, fromText = '', { delay = 0, duration = COUNT_MS } = {}) {
  const node = el.childNodes.length === 1 && el.firstChild.nodeType === 3 ? el.firstChild : null;
  if (!node) return;
  if (counting.get(el) === node) return;   // ya se está contando este mismo valor
  const target = node.data; const parts = parseFigure(target);
  last.set(el, target);
  if (!parts || reduced() || !visible(el)) return;
  const prev = numbersOf(parseFigure(fromText));
  const from = prev && prev.length === numbersOf(parts).length ? prev : null;
  if (from && from.every((v, i) => v === numbersOf(parts)[i])) return;
  cancelAnimationFrame(running.get(el));
  const t0 = performance.now() + delay;
  const step = now => {
    if (node.parentNode !== el) return;   // la vista ya escribió otro valor: ese manda
    const x = Math.max(0, Math.min(1, (now - t0) / duration));
    const e = 1 - Math.pow(1 - x, 4);     // sale rápido y se posa
    node.data = x < 1 ? formatFigure(parts, e, from) : target;
    if (x < 1) running.set(el, requestAnimationFrame(step)); else counting.delete(el);
  };
  node.data = formatFigure(parts, 0, from); counting.set(el, node);
  running.set(el, requestAnimationFrame(step));
}

/** Atajo de element.animate que respeta «reducir movimiento» y no deja nada puesto al terminar. */
export function play(el, keyframes, opts) {
  if (reduced() || !el.animate) return null;
  return el.animate(keyframes, { easing: EASE, fill: 'backwards', ...opts });
}

// ---------- ¿Esto llega o solo se vuelve a mostrar? ----------
const pageOf = el => el.closest?.('.page');
/** La pantalla está abierta desde antes (no es el mismo instante en que se mostró): lo que pase ahí es contenido nuevo. */
function settled(el) {
  const page = pageOf(el);
  if (!page) return visible(el);
  return visible(page) && performance.now() - (shownAt.get(page) ?? -1e9) > 80;
}
const SKIP = '[data-popover], select, .segmented, dialog, .toaster, .drawer, [role="menu"], [role="listbox"], .viz, .sidebar, .skeleton';
const BLOCKS = new Set(['DIV', 'SECTION', 'ARTICLE', 'UL', 'OL', 'LI', 'TABLE', 'TR', 'FIELDSET', 'FORM', 'FIGURE', 'HEADER', 'P', 'BUTTON', 'A', 'LABEL', 'NAV', 'ASIDE']);
const BARS = '.progress > span, .cap-bar > span, .st-bar > span, .burn > span, .setup-bar i';

function growBars(scope, delay) {
  for (const b of scope.querySelectorAll(BARS)) play(b, [{ transform: 'scaleX(0)', transformOrigin: 'left center' }, { transform: 'none', transformOrigin: 'left center' }], { duration: 700, delay: delay + 80 });
}

/** Filas y tarjetas que Alpine acaba de insertar (x-for / x-if): entran en cascada. */
function arrive(nodes) {
  let i = 0;
  for (const n of nodes) {
    const delay = Math.min(i++, 10) * 28;
    if (n.tagName === 'TR') play(n, [{ opacity: 0 }, { opacity: 1 }], { duration: 300, delay });
    else play(n, [{ opacity: 0, transform: 'translateY(6px) scale(0.985)' }, { opacity: 1, transform: 'none' }], { duration: 340, delay });
    growBars(n, delay);
    for (const el of n.querySelectorAll?.(KPI) || []) if (el.childNodes.length === 1) countUp(el, '', { delay });
  }
}

/** Un bloque que x-show muestra dentro de una pantalla ya abierta (pestaña, lista que terminó de cargar, estado vacío). */
function reveal(el) {
  if (el.matches('svg.i') && el.closest('.tick, .setup-mark')) return play(el, [{ transform: 'scale(0.4)', opacity: 0 }, { transform: 'scale(1.12)', opacity: 1, offset: 0.6 }, { transform: 'none' }], { duration: 320, easing: SPRING });
  if (!BLOCKS.has(el.tagName) || el.closest(SKIP)) return;
  if (el.tagName === 'TR') play(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 260 });
  else play(el, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 260 });
  const ic = el.matches('.empty-state') ? el.querySelector(':scope > .ic') : null;
  if (ic) play(ic, [{ transform: 'scale(0.6)', opacity: 0 }, { transform: 'scale(1.08)', opacity: 1, offset: 0.6 }, { transform: 'none' }], { duration: 420, delay: 80, easing: SPRING });
  growBars(el, 0);
}

const hiddenStyle = v => /display:\s*none/.test(v || '');

export function startMotion(root = document.body) {
  if (!root || typeof MutationObserver === 'undefined') return;
  freezeOnThemeChange();
  for (const p of root.querySelectorAll('.page')) if (visible(p)) shownAt.set(p, performance.now());
  const mo = new MutationObserver(list => {
    const now = performance.now();
    // Primero, las pantallas que se acaban de mostrar: lo que se pinte en ellas en este mismo instante no es «nuevo».
    for (const m of list) if (m.type === 'attributes' && m.attributeName === 'style' && m.target.classList?.contains('page') && hiddenStyle(m.oldValue) && !hiddenStyle(m.target.getAttribute('style'))) shownAt.set(m.target, now);
    const batches = new Map();
    for (const m of list) {
      const t = m.target;
      if (m.type === 'attributes') {
        if (m.attributeName === 'disabled') sync(t);
        else if (hiddenStyle(m.oldValue) && !hiddenStyle(t.getAttribute('style')) && !t.classList.contains('page') && settled(t)) reveal(t);
        continue;
      }
      const b = t.closest?.('button.btn'); if (b) sync(b);
      if (t.nodeType === 1 && t.closest(KPI) && counting.get(t) !== t.firstChild) {
        const prev = last.get(t);
        if (t.textContent !== prev) countUp(t, prev ?? '');
      }
      // Lo que insertó un x-for o un x-if (son hermanos de su <template>)
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1 || n.tagName === 'TEMPLATE' || !n.parentElement?.querySelector(':scope > template')) continue;
        if (/^(OPTION|TD|TH|DIALOG)$/.test(n.tagName) || n.closest(SKIP)) continue;
        if (!batches.has(n.parentElement)) batches.set(n.parentElement, []);
        batches.get(n.parentElement).push(n);
      }
    }
    for (const [parent, nodes] of batches) {
      // Lo que ya se había mostrado en esta lista y vuelve justo al abrir la sección es el mismo contenido recargado: no entra
      // otra vez. Pasado ese momento (filtrar, mover una tarjeta, un ítem nuevo), sí.
      const page = pageOf(parent), fresh = !page || now - (shownAt.get(page) ?? -1e9) > REVISIT_MS;
      const known = seen.get(parent) || new Set(); seen.set(parent, known);
      // Se anotan todos (también lo que se pintó con la sección oculta), aunque no se animen.
      arrive(nodes.filter(n => {
        if (!n.isConnected) return false;
        const sig = n.tagName + (n.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        const again = known.has(sig); known.add(sig);
        return settled(n) && (fresh || !again);
      }));
    }
  });
  // disabled: botones ocupados · style (con su valor anterior): x-show · childList: x-for, x-if y x-text.
  mo.observe(root, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['disabled', 'style'], childList: true });
  return mo;
}

/**
 * Al entrar o salir de .dark, apaga las transiciones de CSS durante dos cuadros (.theme-switching en <html>, ui/motion.css):
 * si no, las tarjetas, las filas y el menú animan el color y se ven un instante con el fondo claro y el texto del tema oscuro.
 * Lo observa en <html> para cubrir cualquier camino (menú, sistema, otra pestaña).
 */
let themeWatched = false;
function freezeOnThemeChange() {
  const html = typeof document !== 'undefined' && document.documentElement;
  if (themeWatched || !html?.classList || typeof requestAnimationFrame !== 'function') return;
  themeWatched = true;
  let dark = html.classList.contains('dark');
  new MutationObserver(() => {
    if (html.classList.contains('dark') === dark) return;
    dark = !dark;
    html.classList.add('theme-switching');
    requestAnimationFrame(() => requestAnimationFrame(() => html.classList.remove('theme-switching')));
  }).observe(html, { attributes: true, attributeFilter: ['class'] });
}

/** Cambio de tema con fundido cruzado (View Transitions); sin soporte o con «reducir movimiento», directo. */
export function withThemeTransition(apply) {
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || typeof document === 'undefined' || !document.startViewTransition) return apply();
  document.startViewTransition(apply);
}
