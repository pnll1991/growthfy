// Arrastre con eventos de puntero (funciona igual en todos los navegadores y desde cualquier punto de la tarjeta).
// Lo usan los tableros de Tareas, CRM y Contenidos, y el Gantt de Tareas.

/**
 * Sigue el puntero hasta que se suelta: `move(ev)` en cada movimiento y `end(ev, cancel)` una sola vez al soltar,
 * al cancelarse el puntero o con Esc (cancel = true). Agrega y saca los listeners.
 */
export function trackPointer(move, end) {
  const off = () => {
    window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', abort); window.removeEventListener('keydown', esc, true);
  };
  const up = ev => { off(); end(ev, false); }, abort = ev => { off(); end(ev, true); };
  const esc = ev => { if (ev.key === 'Escape') { ev.stopPropagation(); off(); end(ev, true); } };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', abort); window.addEventListener('keydown', esc, true);
}

/**
 * Arrastra la tarjeta de `e.currentTarget` con una copia flotante. Por debajo de 5 px es un clic (no pasa nada).
 * `at(x, y)` dice sobre qué destino está el puntero; `onStart()` al empezar, `onMove(destino)` al moverse y
 * `onEnd(destino)` al soltar (null si se canceló). Si nunca pasó el umbral no se llama a ninguno.
 */
export function dragCard(e, { at, onStart, onMove, onEnd }) {
  const card = e.currentTarget, sx = e.clientX, sy = e.clientY;
  let ghost = null, dx = 0, dy = 0;
  trackPointer(ev => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;   // umbral: por debajo es un clic
      const r = card.getBoundingClientRect(); dx = sx - r.left; dy = sy - r.top;
      ghost = card.cloneNode(true); ghost.setAttribute('x-ignore', '');   // copia estática: que Alpine no inicialice sus directivas
      ghost.classList.add('card-ghost'); ghost.classList.remove('dragging');
      ghost.removeAttribute('tabindex'); ghost.removeAttribute('data-id'); ghost.style.width = r.width + 'px';
      document.body.append(ghost); document.body.classList.add('is-dragging');
      onStart?.();
    }
    ev.preventDefault();
    ghost.style.left = (ev.clientX - dx) + 'px'; ghost.style.top = (ev.clientY - dy) + 'px';
    onMove?.(at(ev.clientX, ev.clientY));
  }, (ev, cancel) => {
    if (!ghost) return;
    ghost.remove(); document.body.classList.remove('is-dragging');
    onEnd(cancel ? null : at(ev.clientX, ev.clientY));
  });
}
