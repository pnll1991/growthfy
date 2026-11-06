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

// Cifras de los KPIs: cuentan hasta su valor cuando llegan los datos, al abrir una pantalla y cuando cambian
// (de la cifra anterior a la nueva). Se respeta el formato que puso la vista («$ 1.234.567», «39,4 %», «12,5 h»):
// solo se interpolan los números y se reescribe el mismo nodo de texto, así Alpine sigue siendo el dueño del valor
// (cuando vuelve a escribir, reemplaza el nodo y se anima hacia el valor nuevo).
const KPI = '.stat-value, .kpi-value, .rp-kpi-value, .bo-kpi-value';
const NUM = /\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?/g;
const COUNT_MS = 650;
const last = new WeakMap();    // elemento → último texto final que puso la vista
const running = new WeakMap(); // elemento → requestAnimationFrame en curso

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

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

/** Vuelve a armar el texto con cada número multiplicado por t (0 → 1) desde `from` (mismas partes, o ceros). */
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
const visible = el => el.isConnected && el.getClientRects().length > 0;

function countUp(el, fromText) {
  const node = el.childNodes.length === 1 && el.firstChild.nodeType === 3 ? el.firstChild : null;
  if (!node) return;
  const target = node.data; const parts = parseFigure(target);
  last.set(el, target);
  if (!parts || reduced() || !visible(el)) return;
  const prev = numbersOf(parseFigure(fromText));
  const from = prev && prev.length === numbersOf(parts).length ? prev : null;
  if (from && from.every((v, i) => v === numbersOf(parts)[i])) return;
  cancelAnimationFrame(running.get(el));
  const t0 = performance.now();
  const step = now => {
    if (node.parentNode !== el) return;   // la vista ya escribió otro valor: ese manda
    const x = Math.min(1, (now - t0) / COUNT_MS);
    const e = 1 - Math.pow(1 - x, 3);     // sale rápido y se posa
    node.data = x < 1 ? formatFigure(parts, e, from) : target;
    if (x < 1) running.set(el, requestAnimationFrame(step));
  };
  node.data = formatFigure(parts, 0, from);
  running.set(el, requestAnimationFrame(step));
}

/** Los nodos que muestran la cifra: el KPI mismo o sus hijos con un solo texto (p. ej. varias monedas). */
function figuresIn(scope) {
  const out = [];
  for (const k of scope.querySelectorAll(KPI)) {
    for (const el of [k, ...k.querySelectorAll('*')]) if (el.childNodes.length === 1 && el.firstChild.nodeType === 3) out.push(el);
  }
  return out;
}

export function startMotion(root = document.body) {
  if (!root || typeof MutationObserver === 'undefined') return;
  const mo = new MutationObserver(list => {
    for (const m of list) {
      const t = m.target;
      if (m.type === 'attributes') {
        if (m.attributeName === 'disabled') sync(t);
        // Una pantalla que se abre (x-show le saca display:none): sus cifras cuentan desde cero, junto con la cascada.
        else if (t.classList?.contains('page') && t.style.display !== 'none') {
          for (const el of figuresIn(t)) if (t.contains(el)) countUp(el, '');
        }
        continue;
      }
      const b = t.closest?.('button.btn'); if (b) sync(b);
      if (t.nodeType === 1 && t.closest(KPI)) {
        const prev = last.get(t);
        if (t.textContent !== prev) countUp(t, prev ?? '');
      }
    }
  });
  // disabled cambia junto con el texto; childList cubre el caso del texto que llega en un tick aparte.
  // style solo importa en las .page (el resto se descarta en la primera comparación).
  mo.observe(root, { subtree: true, attributes: true, attributeFilter: ['disabled', 'style'], childList: true, characterData: false });
  return mo;
}

/** Cambio de tema con fundido cruzado (View Transitions); sin soporte o con «reducir movimiento», directo. */
export function withThemeTransition(apply) {
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || typeof document === 'undefined' || !document.startViewTransition) return apply();
  document.startViewTransition(apply);
}
