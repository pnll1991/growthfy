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

export function startMotion(root = document.body) {
  if (!root || typeof MutationObserver === 'undefined') return;
  const mo = new MutationObserver(list => {
    for (const m of list) {
      if (m.type === 'attributes') sync(m.target);
      else { const b = m.target.closest?.('button.btn'); if (b) sync(b); }
    }
  });
  // disabled cambia junto con el texto; childList cubre el caso del texto que llega en un tick aparte.
  mo.observe(root, { subtree: true, attributes: true, attributeFilter: ['disabled'], childList: true, characterData: false });
  return mo;
}

/** Cambio de tema con fundido cruzado (View Transitions); sin soporte o con «reducir movimiento», directo. */
export function withThemeTransition(apply) {
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || typeof document === 'undefined' || !document.startViewTransition) return apply();
  document.startViewTransition(apply);
}
