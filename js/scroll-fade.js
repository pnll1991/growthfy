// Tiras que se desplazan de costado en el teléfono (segmentados, pestañas, chips del portal): el CSS les pone un fundido
// en el borde derecho mientras haya algo más para ver (.has-more) y la opción activa se trae a la vista cuando cambia.
// Sin JS no hay fundido: la tira se desplaza igual. Ver ui/responsive.css y ui/portal.css («Desborde horizontal con pista»).
export const STRIPS = '.seg-scroll, .cl-tabs.page-tabs, .rp-tabs, .crm-mseg, .pt-chips, .week-strip, .rp-chan, .st-toc, .list-wrap';
const ACTIVE = '[aria-pressed="true"], [aria-selected="true"], [aria-current="true"], [aria-current="page"]';
const shown = new WeakMap();

/** ¿Queda contenido a la derecha? (tolerancia de 2 px por el redondeo de subpíxeles). */
export const hasMore = ({ scrollLeft, clientWidth, scrollWidth }) => scrollWidth - clientWidth - scrollLeft > 2;

function update(el) {
  if (!el.clientWidth) return;
  el.classList.toggle('has-more', hasMore(el));
  const active = el.querySelector(ACTIVE);
  if (!active || shown.get(el) === active) return;
  shown.set(el, active);
  if (el.scrollWidth <= el.clientWidth) return;
  // A mano y no con scrollIntoView: así la página no salta en vertical.
  const a = active.getBoundingClientRect(), r = el.getBoundingClientRect(), pad = 16;
  if (a.left < r.left) el.scrollLeft -= r.left - a.left + pad;
  else if (a.right > r.right) el.scrollLeft += a.right - r.right + pad;
}

export function startScrollFade(root = document.body) {
  if (!root || typeof MutationObserver === 'undefined') return;
  let queued = false;
  const all = () => { queued = false; for (const el of root.querySelectorAll(STRIPS)) update(el); };
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(all); } };
  root.addEventListener('scroll', e => { if (e.target.matches?.(STRIPS)) update(e.target); }, { capture: true, passive: true });
  addEventListener('resize', later, { passive: true });
  new MutationObserver(later).observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-selected', 'aria-current', 'style'] });
  later();
}
