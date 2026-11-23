// Gráficos SVG propios (sin dependencias), con el estilo de las planillas de pozo: fondo liso, grilla punteada,
// líneas finas negra y roja, y recuadros de anotación con línea guía hasta el punto que explican.
// Cada función dibuja dentro de un elemento, se redibuja sola al cambiar el ancho y trae su capa de tooltip.
// Los colores son variables CSS (.viz en ui/patterns.css): claro y oscuro se resuelven ahí.

import { countUp, play, reduced } from './motion.js';
import { esc } from './data/text.js';

const NS = 'http://www.w3.org/2000/svg';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const CH = 6.3;   // ancho medio de un carácter a 11,5 px (para medir recuadros sin tocar el DOM)

/** Escala lineal [d0,d1] → [r0,r1]. */
function scale(d0, d1, r0, r1) { const k = d1 === d0 ? 0 : (r1 - r0) / (d1 - d0); const f = v => r0 + (v - d0) * k; f.inv = p => k ? d0 + (p - r0) / k : d0; return f; }

/** Marcas «redondas» para un eje: ~n divisiones de 1, 2, 2,5 o 5 × 10^k. */
export function niceTicks(min, max, n = 5) {
  if (!(max > min)) return min === 0 ? [0, 1] : niceTicks(Math.min(0, min), Math.max(0, max), n);
  const raw = (max - min) / n, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
  const out = []; for (let v = Math.floor(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Math.round(v / step) * step);
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

/** Para conteos (obras, tareas): marcas enteras, sin «0,5 tareas». */
function intTicks(t, on) {
  if (!on || t.length < 2 || t[1] - t[0] >= 1) return t;
  const a = Math.floor(t[0]), b = Math.max(a + 1, Math.ceil(t[t.length - 1])), out = []; for (let v = a; v <= b; v++) out.push(v); return out;
}

/** Marcas de fecha (x en días desde 1970): meses, trimestres o años según el rango. */
function dateTicks(d0, d1, width, fmtMonth, fmtDay) {
  const span = d1 - d0, maxTicks = Math.max(2, Math.floor(width / 70));
  // períodos cortos (una obra que recién empieza): marcas cada 1, 2, 7 o 14 días
  if (fmtDay && span < 80) { const st = [1, 2, 7, 14].find(s => span / s <= maxTicks) || 14, out = []; for (let d = Math.ceil(d0 / st) * st; d <= d1; d += st) out.push({ v: d, label: fmtDay(d) }); return out; }
  const steps = [1, 2, 3, 6, 12, 24, 36, 60];
  const months = span / 30.44, step = steps.find(s => months / s <= maxTicks) || 60;
  const a = new Date(d0 * 864e5), out = [];
  let k = a.getUTCFullYear() * 12 + a.getUTCMonth() + (a.getUTCDate() > 1 ? 1 : 0);   // primer comienzo de mes ≥ d0
  k = Math.ceil(k / step) * step;
  for (let i = 0; i < 80; i++, k += step) {
    const y = Math.floor(k / 12), m = k % 12, d = Date.UTC(y, m, 1) / 864e5; if (d > d1) break;
    out.push({ v: d, label: fmtMonth(y, m, step) });
  }
  return out;
}

function svg(w, h, label) {
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('viewBox', `0 0 ${w} ${h}`); s.setAttribute('width', w); s.setAttribute('height', h);
  s.setAttribute('role', 'img'); if (label) s.setAttribute('aria-label', label);
  return s;
}
const node = (tag, attrs = {}, parent) => { const n = document.createElementNS(NS, tag);
  // En anchos muy chicos (o mientras se achica la ventana) un ancho/alto puede dar negativo: SVG lo rechaza con un error en consola.
  for (const k in attrs) if (attrs[k] != null) n.setAttribute(k, (k === 'width' || k === 'height') && typeof attrs[k] === 'number' ? Math.max(0, attrs[k]) : attrs[k]); parent?.appendChild(n); return n; };
const text = (parent, x, y, str, attrs = {}) => { const t = node('text', { x, y, ...attrs }, parent); t.textContent = str; return t; };

/** Monta el gráfico: guarda el spec, se redibuja al cambiar el ancho y deja una capa para el tooltip. */
function mount(el, spec, draw) {
  el._spec = spec; el._draw = draw;
  el.classList.add('viz');
  if (!el._ro) { el._ro = new ResizeObserver(() => { const w = Math.round(el.clientWidth); if (w && w !== el._w) { el._w = w; el._draw(el, el._spec); } }); el._ro.observe(el); }
  el._w = Math.round(el.clientWidth) || 640;
  draw(el, spec);
  if (dataChanged(el, spec)) enterChart(el);
}

// ---------- Entrada de los gráficos ----------
// Solo cuando llegan datos nuevos (el primer dibujo, otro período, otro filtro): no al redibujar por ancho ni al volver a la
// pantalla con los mismos datos. Las barras crecen desde la base en cascada, las líneas se dibujan, los puntos aparecen al
// final y los valores escritos cuentan hasta su cifra. Con Web Animations: no queda nada puesto al terminar.

/** ¿Los datos del gráfico son otros que los del último dibujo? (Las funciones del spec, formato y tooltip, no cuentan.) */
export function dataChanged(el, spec) {
  let key; try { key = JSON.stringify(spec, (k, v) => (typeof v === 'function' ? undefined : v)); } catch { key = Math.random(); }
  const changed = el._key !== key; el._key = key; return changed;
}

/** Marca una barra para la entrada: crece en `axis` desde (ox, oy), en el orden `i` de su categoría. */
export function bar(n, i, axis, ox, oy) {
  n.classList.add('viz-bar'); n.dataset.i = i; n.dataset.ax = axis;
  n.style.transformBox = 'view-box'; n.style.transformOrigin = `${ox}px ${oy}px`;
  return n;
}

export function enterChart(el) {
  const s = el.querySelector(':scope > svg');
  if (!s || reduced() || !el.getClientRects().length) return;
  const fade = (n, delay = 0, duration = 320) => play(n, [{ opacity: 0 }, { opacity: 1 }], { duration, delay });
  for (const n of s.querySelectorAll('.viz-grid, .viz-zero, .viz-tick, .viz-axis, .viz-axis-title, .viz-band, .viz-label')) fade(n, 0, 260);
  for (const n of el.querySelectorAll(':scope > .viz-legend > span')) fade(n, 60, 260);
  const bars = [...s.querySelectorAll('.viz-bar')], n = bars.reduce((m, b) => Math.max(m, +b.dataset.i), 0) + 1;
  const step = Math.min(45, 420 / n), end = Math.min(n * step, 420) + 520;
  for (const b of bars) {
    const from = b.dataset.ax === 'x' ? 'scaleX(0)' : 'scaleY(0)';
    play(b, [{ transform: from, opacity: 0.4 }, { transform: 'none', opacity: 1 }], { duration: 620, delay: +b.dataset.i * step });
  }
  const lines = [...s.querySelectorAll('.viz-line')], after = bars.length ? 260 : 0;
  lines.forEach((ln, k) => {
    const dashed = /dasharray/.test(ln.getAttribute('style') || '');
    if (dashed || !ln.getTotalLength) return play(ln, [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], { duration: 900, delay: after + k * 120 });
    const len = Math.ceil(ln.getTotalLength());
    play(ln, [{ strokeDasharray: `${len} ${len}`, strokeDashoffset: len }, { strokeDasharray: `${len} ${len}`, strokeDashoffset: 0 }], { duration: 950, delay: after + k * 120, easing: 'cubic-bezier(0.65, 0, 0.35, 1)' });
  });
  const lineEnd = lines.length ? after + 700 : end - 300;
  [...s.querySelectorAll('.viz-pt, .viz-anchor')].forEach((p, k) => play(p, [{ transform: 'scale(0)', transformBox: 'fill-box', transformOrigin: 'center' }, { transform: 'scale(1.25)', transformBox: 'fill-box', transformOrigin: 'center', offset: 0.6 }, { transform: 'none', transformBox: 'fill-box', transformOrigin: 'center' }], { duration: 360, delay: lineEnd + Math.min(k * 18, 300), easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' }));
  for (const c of s.querySelectorAll('.viz-callout, .viz-leader, .viz-band-label')) play(c, [{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }], { duration: 320, delay: lineEnd + 120 });
  for (const c of s.querySelectorAll('.viz-cell')) play(c, [{ opacity: 0 }, { opacity: 1 }], { duration: 380, delay: Math.min(+c.dataset.i * 14, 520) });
  // Valores escritos al lado de cada barra: cuentan mientras la barra crece
  for (const v of s.querySelectorAll('.viz-value')) {
    const i = +(v.closest('.viz-row')?.querySelector('.viz-bar')?.dataset.i || 0);
    fade(v, i * step + 120, 300); countUp(v, '', { delay: i * step, duration: 620 });
  }
}
function tipLayer(el) {
  let tip = el.querySelector(':scope > .viz-tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'viz-tip'; tip.setAttribute('role', 'status'); el.appendChild(tip); }
  tip.hidden = true;
  return tip;
}
function placeTip(el, tip, px, py, html) {
  tip.innerHTML = html; tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight, W = el.clientWidth;
  let x = px + 14; if (x + w > W - 4) x = px - w - 14; x = clamp(x, 4, Math.max(4, W - w - 4));
  tip.style.left = x + 'px'; tip.style.top = clamp(py - h / 2, 4, Math.max(4, el.clientHeight - h - 4)) + 'px';
}
// Marca de la leyenda: punto para barras, trazo para líneas (`line: true`) y trazo punteado para referencias (`dash`)
export const legendHtml = items => `<div class="viz-legend">${items.map(s => `<span><i ${s.dash ? 'class="dash"' : s.line ? `class="line" style="color:${s.color}"` : `style="background:${s.color}"`}></i>${esc(s.name)}</span>`).join('')}</div>`;

// =====================================================================================================
// Curva (líneas sobre tiempo o días). Es el gráfico «de pozo»: series acumuladas, bandas de parada y recuadros.
// spec: { title, height, x: { type: 'date'|'num', fmt(v), fmtMonth(y,m,step), label }, y: { fmt(v), label },
//         series: [{ name, color, points: [[x,y]], step, dash, width }], bands: [{ x0, x1, label }],
//         callouts: [{ x, y, lines: [..], series? }], tip(x) → html, zero,
//         points: true → un punto en cada dato (series cortas, p. ej. una por mes), x.pad → margen en unidades de x a cada lado
//         (para datos mensuales, medio mes: los puntos quedan en el centro de su mes y no pegados a los bordes) }
// =====================================================================================================
export function curve(el, spec) { mount(el, spec, drawCurve); }

function drawCurve(el, spec) {
  const W = el._w, H = spec.height || 420, compact = W < 560;
  const m = { t: spec.legend === false ? 16 : 40, r: compact ? 12 : 24, b: 34, l: compact ? 58 : 76 };
  const all = spec.series.flatMap(s => s.points);
  el.replaceChildren(); el.style.position = 'relative';
  if (!all.length) { el.innerHTML = '<p class="viz-empty">Sin datos para graficar.</p>'; return; }
  const xs = all.map(p => p[0]), ys = all.map(p => p[1]);
  const pad = spec.x.pad || 0, x0 = (spec.x.min ?? Math.min(...xs)) - pad, x1 = (spec.x.max ?? Math.max(...xs)) + pad;
  const yt = intTicks(niceTicks(Math.min(0, ...ys), Math.max(0, ...ys), H < 300 ? 4 : 6), spec.y.integer);
  const X = scale(x0, x1 === x0 ? x0 + 1 : x1, m.l, W - m.r), Y = scale(yt[0], yt[yt.length - 1], H - m.b, m.t);
  const s = svg(W, H, spec.title);
  if (spec.legend !== false) el.insertAdjacentHTML('beforeend', legendHtml(spec.series.map(sr => ({ ...sr, line: true }))));
  el.appendChild(s);

  // bandas (paradas): franja tenue con su rótulo arriba
  for (const b of spec.bands || []) {
    const a = X(b.x0), z = X(b.x1); if (z - a < 2) continue;
    node('rect', { x: a, y: m.t, width: z - a, height: H - m.t - m.b, class: 'viz-band' }, s);
  }
  // grilla horizontal punteada a todo el ancho (como la planilla) y rótulos del eje
  for (const v of yt) {
    const y = Y(v);
    node('line', { x1: m.l, x2: W - m.r, y1: y, y2: y, class: v === 0 ? 'viz-zero' : 'viz-grid' }, s);
    text(s, m.l - 8, y + 4, spec.y.fmt(v), { class: 'viz-axis', 'text-anchor': 'end' });
  }
  const xt = spec.x.type === 'date' ? dateTicks(x0, x1, W - m.l - m.r, spec.x.fmtMonth, spec.x.fmtDay) : niceTicks(x0, x1, Math.max(2, Math.floor((W - m.l - m.r) / 80))).filter(v => v >= x0 && v <= x1).map(v => ({ v, label: spec.x.fmt(v) }));
  for (const t of xt) {
    const x = X(t.v);
    node('line', { x1: x, x2: x, y1: H - m.b, y2: H - m.b + 4, class: 'viz-tick' }, s);
    text(s, x, H - m.b + 18, t.label, { class: 'viz-axis', 'text-anchor': 'middle' });
  }
  if (spec.x.label && !compact) text(s, W - m.r, H - 4, spec.x.label, { class: 'viz-axis-title', 'text-anchor': 'end' });

  // series
  const paths = spec.series.map(sr => {
    const pts = sr.points; if (!pts.length) return [];
    const px = [];
    pts.forEach((p, i) => { if (sr.step && i) px.push([X(p[0]), Y(pts[i - 1][1])]); px.push([X(p[0]), Y(p[1])]); });
    node('path', { d: 'M' + px.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join('L'), class: 'viz-line', style: `stroke:${sr.color};stroke-width:${sr.width || 2}px${sr.dash ? ';stroke-dasharray:6 4' : ''}` }, s);
    return px;
  });
  // puntos por dato (spec.points): solo si entran sin tocarse
  if (spec.points) spec.series.forEach(sr => {
    if (!sr.points.length || (W - m.l - m.r) / sr.points.length < 9) return;
    for (const p of sr.points) node('circle', { cx: X(p[0]), cy: Y(p[1]), r: 3.5, class: 'viz-pt', style: `fill:${sr.color}` }, s);
  });
  // recuadros de anotación: se ubican sin pisarse, sin tapar las líneas ni los rótulos de las bandas, y dentro del área.
  // Si un recuadro no tiene lugar libre, se omite (salvo el principal): mejor uno menos que dos encimados.
  // Los rótulos de banda se dibujan después de los recuadros: si el principal (que siempre se muestra) igual cae encima
  // (pasa en anchos chicos), el rótulo sube al margen de arriba del área, fuera del alcance de los recuadros.
  const placed = [], linePts = paths.flat().filter((_, i) => i % 2 === 0), bandLabels = [];
  for (const b of spec.bands || []) {
    const a = X(b.x0), z = X(b.x1); if (!b.label || z - a < 26) continue;
    const w = b.label.length * 5.8, r = { x: (a + z) / 2 - w / 2, y: m.t + 1, w, h: 14 };
    placed.push(r); bandLabels.push({ x: (a + z) / 2, label: b.label, r });
  }
  const area = { x0: m.l + 4, x1: W - m.r - 4, y0: m.t + 2, y1: H - m.b - 4 };
  const hits = (r) => placed.some(q => r.x < q.x + q.w + 6 && r.x + r.w + 6 > q.x && r.y < q.y + q.h + 6 && r.y + r.h + 6 > q.y)
    || linePts.some(([a, b]) => a > r.x - 3 && a < r.x + r.w + 3 && b > r.y - 3 && b < r.y + r.h + 3);
  const maxCallouts = compact ? 3 : (spec.maxCallouts || 8);
  for (const c of (spec.callouts || []).slice(0, maxCallouts)) {
    const ax = X(c.x), ay = Y(c.y), maxChars = Math.floor((Math.min(W - m.l - m.r - 8, 460) - 26) / 6.9);
    const lines = c.lines.filter(Boolean).map(l => (l.length > maxChars ? l.slice(0, maxChars - 1) + '…' : l)); if (!lines.length) continue;
    const w = Math.max(...lines.map((l, i) => l.length * (i === 0 && c.strong ? 6.9 : 6.5))) + (lines.length > 1 ? 26 : 18), h = lines.length * 15 + 10;
    const cand = [];
    for (const d of [56, 96, 140, 190, 240, 300, 380]) for (const [sx, sy] of [[1, -1], [-1, -1], [1, 1], [-1, 1]]) {
      cand.push({ x: sx > 0 ? ax + d * 0.55 : ax - d * 0.55 - w, y: sy > 0 ? ay + d * 0.45 : ay - d * 0.45 - h });
      cand.push({ x: ax - w / 2 + sx * d * 0.2, y: sy > 0 ? ay + d * 0.6 : ay - d * 0.6 - h });
    }
    let best = null, bestScore = Infinity;
    for (const p of cand) {
      const r = { x: clamp(p.x, area.x0, area.x1 - w), y: clamp(p.y, area.y0, area.y1 - h), w, h };
      const inside = !(ax > r.x - 4 && ax < r.x + w + 4 && ay > r.y - 4 && ay < r.y + h + 4);
      const score = (hits(r) ? 1000 : 0) + (inside ? 0 : 500) + Math.hypot(r.x + w / 2 - ax, r.y + h / 2 - ay) * 0.1;
      if (score < bestScore) { bestScore = score; best = r; } if (score < 60) break;
    }
    if (bestScore >= 1000 && !c.strong) continue;
    placed.push(best);
    const cx = clamp(ax, best.x, best.x + w), cy = clamp(ay, best.y, best.y + h);
    node('line', { x1: ax, y1: ay, x2: cx, y2: cy, class: 'viz-leader' }, s);
    node('circle', { cx: ax, cy: ay, r: 3.5, class: 'viz-anchor', style: c.color ? `stroke:${c.color}` : null }, s);
    const g = node('g', { class: 'viz-callout' }, s);
    node('rect', { x: best.x, y: best.y, width: w, height: h, rx: 2 }, g);
    lines.forEach((l, i) => text(g, best.x + 9, best.y + 17 + i * 15, (lines.length > 1 ? '• ' : '') + l, { class: i === 0 && c.strong ? 'strong' : null }));
  }
  const overlaps = (r, q) => r.x < q.x + q.w && r.x + r.w > q.x && r.y < q.y + q.h && r.y + r.h > q.y;
  for (const bl of bandLabels) {
    const covered = placed.some(q => q !== bl.r && !bandLabels.some(o => o.r === q) && overlaps(bl.r, q));
    text(s, bl.x, covered ? m.t - 6 : m.t + 12, bl.label, { class: 'viz-band-label', 'text-anchor': 'middle' });
  }

  // capa de hover: retícula vertical, puntos en cada serie y tooltip
  const tip = tipLayer(el), cross = node('line', { y1: m.t, y2: H - m.b, class: 'viz-cross', visibility: 'hidden' }, s);
  const dots = spec.series.map(sr => node('circle', { r: 4, class: 'viz-dot', style: `fill:${sr.color}`, visibility: 'hidden' }, s));
  const hit = node('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, class: 'viz-hit' }, s);
  const valueAt = (sr, x) => { let lo = 0, hi = sr.points.length - 1, v = null; while (lo <= hi) { const mid = (lo + hi) >> 1; if (sr.points[mid][0] <= x) { v = sr.points[mid][1]; lo = mid + 1; } else hi = mid - 1; } return v; };
  const allX = [...new Set(xs)].sort((a, b) => a - b);
  const move = ev => {
    const r = s.getBoundingClientRect(), px = (ev.clientX - r.left) * (W / r.width);
    const xv = X.inv(px); let lo = 0, hi = allX.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (allX[mid] < xv) lo = mid; else hi = mid; }
    const xn = Math.abs(allX[lo] - xv) <= Math.abs(allX[hi] - xv) ? allX[lo] : allX[hi], cx = X(xn);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    spec.series.forEach((sr, i) => { const v = valueAt(sr, xn); if (v == null) return dots[i].setAttribute('visibility', 'hidden'); dots[i].setAttribute('cx', cx); dots[i].setAttribute('cy', Y(v)); dots[i].setAttribute('visibility', 'visible'); });
    const html = spec.tip ? spec.tip(xn, sr => valueAt(sr, xn)) : spec.series.map(sr => `<div><i style="background:${sr.color}"></i>${esc(sr.name)} <b>${esc(spec.y.fmt(valueAt(sr, xn) ?? 0))}</b></div>`).join('');
    placeTip(el, tip, cx * (r.width / W), (ev.clientY - r.top), html);
  };
  const leave = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dots.forEach(d => d.setAttribute('visibility', 'hidden')); };
  hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move); hit.addEventListener('pointerleave', leave);
}

// =====================================================================================================
// Columnas agrupadas (p. ej. ingresos y egresos por mes) con una serie opcional en puntos y línea (mismo eje y unidad).
// spec: { height, cats: [label], series: [{ name, color, values }], line?: { name, color, values }, y: { fmt }, tip(i) → html, labelEvery }
// =====================================================================================================
export function columns(el, spec) { mount(el, spec, drawColumns); }

function drawColumns(el, spec) {
  // Arriba solo hace falta lugar para la etiqueta del eje: la leyenda es HTML aparte (spec.legend === false: sin leyenda, para una sola serie que ya nombra el título)
  const W = el._w, H = spec.height || 300, compact = W < 560, m = { t: 16, r: compact ? 8 : 16, b: 30, l: compact ? 56 : 72 };
  el.replaceChildren(); el.style.position = 'relative';
  const n = spec.cats.length; if (!n) { el.innerHTML = '<p class="viz-empty">Sin datos para graficar.</p>'; return; }
  const vals = [...spec.series.flatMap(s => s.values), ...(spec.line?.values || [])].filter(Number.isFinite);
  const yt = intTicks(niceTicks(Math.min(0, ...vals), Math.max(0, ...vals), 5), spec.y.integer);
  const Y = scale(yt[0], yt[yt.length - 1], H - m.b, m.t), band = (W - m.l - m.r) / n, k = spec.series.length;
  const gap = band > 14 ? 2 : 1, inner = Math.max(1, band * (band > 10 ? 0.78 : 0.9)), bw = Math.max(1, (inner - gap * (k - 1)) / k);
  if (spec.legend !== false) el.insertAdjacentHTML('beforeend', legendHtml([...spec.series, ...(spec.line ? [{ ...spec.line, line: true }] : [])]));
  const s = svg(W, H, spec.title); el.appendChild(s);
  for (const v of yt) { const y = Y(v); node('line', { x1: m.l, x2: W - m.r, y1: y, y2: y, class: v === 0 ? 'viz-zero' : 'viz-grid' }, s); text(s, m.l - 8, y + 4, spec.y.fmt(v), { class: 'viz-axis', 'text-anchor': 'end' }); }
  const every = spec.labelEvery || Math.max(1, Math.ceil(n / Math.floor((W - m.l - m.r) / (spec.labelWidth || 54))));
  const y0 = Y(0);
  const groups = [];
  spec.cats.forEach((c, i) => {
    const bx = m.l + i * band + (band - inner) / 2, cg = node('g', { class: 'viz-colg' }, s); groups.push(cg);
    spec.series.forEach((sr, j) => {
      const v = sr.values[i] || 0, y = Y(v), x = bx + j * (bw + gap), h = Math.abs(y - y0); if (h < 0.5) return;
      const r = Math.min(3, bw / 2, h);
      // extremo redondeado lejos de la base, base recta
      const top = v >= 0 ? y : y0, bot = v >= 0 ? y0 : y;
      const d = v >= 0
        ? `M${x},${bot}V${top + r}Q${x},${top} ${x + r},${top}H${x + bw - r}Q${x + bw},${top} ${x + bw},${top + r}V${bot}Z`
        : `M${x},${top}V${bot - r}Q${x},${bot} ${x + r},${bot}H${x + bw - r}Q${x + bw},${bot} ${x + bw},${bot - r}V${top}Z`;
      bar(node('path', { d, style: `fill:${sr.color}` }, cg), i, 'y', 0, y0);
    });
    if (i % every === 0) {
      const max = Math.max(3, Math.floor((band * every) / 6) - 1), lab = c.length > max ? c.slice(0, max - 1) + '…' : c;
      text(s, m.l + i * band + band / 2, H - m.b + 18, lab, { class: 'viz-axis', 'text-anchor': 'middle' });
    }
  });
  if (spec.line) {
    const pts = spec.line.values.map((v, i) => [m.l + i * band + band / 2, Y(v)]);
    node('path', { d: 'M' + pts.map(p => p.join(',')).join('L'), class: 'viz-line', style: `stroke:${spec.line.color};stroke-width:1.5px` }, s);
    if (band >= 9) pts.forEach(p => node('circle', { cx: p[0], cy: p[1], r: 3.5, class: 'viz-pt', style: `fill:${spec.line.color}` }, s));
  }
  const tip = tipLayer(el), hl = node('rect', { y: m.t, height: H - m.t - m.b, width: band, class: 'viz-col-hl', visibility: 'hidden' }, s);
  s.insertBefore(hl, s.firstChild);
  const hit = node('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, class: 'viz-hit' }, s);
  const move = ev => {
    const r = s.getBoundingClientRect(), px = (ev.clientX - r.left) * (W / r.width), i = clamp(Math.floor((px - m.l) / band), 0, n - 1);
    hl.setAttribute('x', m.l + i * band); hl.setAttribute('visibility', 'visible');
    s.classList.add('is-hover'); groups.forEach((g, k) => g.classList.toggle('on', k === i));
    placeTip(el, tip, (m.l + i * band + band / 2) * (r.width / W), ev.clientY - r.top, spec.tip ? spec.tip(i) : esc(spec.cats[i]));
  };
  hit.addEventListener('pointermove', move); hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => { tip.hidden = true; hl.setAttribute('visibility', 'hidden'); s.classList.remove('is-hover'); });
}

// =====================================================================================================
// Barras horizontales divergentes desde cero (resultado por obra). Rótulo y valor directos en cada fila.
// spec: { rows: [{ label, value, sub }], pos, neg, fmt, tip(row) → html, rowH, integer? (solo marcas enteras en el eje),
//         clip?: [min, max] (recorta la escala: un valor extremo no aplasta a los demás; su barra llega al borde con una marca de corte
//         y el rótulo sigue mostrando el valor real) }
// =====================================================================================================
export function hbars(el, spec) { mount(el, spec, drawHbars); }

function drawHbars(el, spec) {
  const W = el._w, rowH = spec.rowH || 26, rows = spec.rows, compact = W < 560;
  el.replaceChildren(); el.style.position = 'relative';
  if (!rows.length) { el.innerHTML = '<p class="viz-empty">Sin datos para graficar.</p>'; return; }
  const labW = compact ? Math.min(120, W * 0.34) : Math.min(210, W * 0.3), valW = compact ? 66 : 92;
  const [cLo, cHi] = spec.clip || [-Infinity, Infinity], cv = v => clamp(v, Math.min(0, cLo), Math.max(0, cHi));
  const H = rows.length * rowH + 24, vals = rows.map(r => cv(r.value));
  const lo = Math.min(0, ...vals), hi = Math.max(0, ...vals), X = scale(lo, hi || 1, labW + 8 + (lo < 0 ? valW : 0), W - valW - 4);
  const s = svg(W, H, spec.title); el.appendChild(s);
  const x0 = X(0);
  node('line', { x1: x0, x2: x0, y1: 0, y2: H - 20, class: 'viz-zero' }, s);
  // spec.integer: para conteos (oportunidades, tareas) solo marcas enteras, sin «0,5 oportunidades»
  for (const v of niceTicks(lo, hi, compact ? 2 : 4)) if (v >= lo && v <= hi && v !== 0 && (!spec.integer || Number.isInteger(v))) {
    node('line', { x1: X(v), x2: X(v), y1: 0, y2: H - 20, class: 'viz-grid' }, s);
    text(s, X(v), H - 6, spec.fmt(v), { class: 'viz-axis', 'text-anchor': 'middle' });
  }
  const maxChars = Math.floor(labW / CH);
  rows.forEach((r, i) => {
    const v = cv(r.value), cut = v !== r.value;
    const y = i * rowH + 4, bh = rowH - 10, x = X(v), a = Math.min(x, x0), w = Math.max(1, Math.abs(x - x0)), rr = Math.min(3, w / 2, bh / 2);
    const d = r.value >= 0 ? `M${a},${y}H${a + w - rr}Q${a + w},${y} ${a + w},${y + rr}V${y + bh - rr}Q${a + w},${y + bh} ${a + w - rr},${y + bh}H${a}Z`
      : `M${a + w},${y}H${a + rr}Q${a},${y} ${a},${y + rr}V${y + bh - rr}Q${a},${y + bh} ${a + rr},${y + bh}H${a + w}Z`;
    const g = node('g', { class: 'viz-row' }, s);
    node('rect', { x: 0, y: y - 4, width: W, height: rowH, class: 'viz-row-hit' }, g);
    bar(node('path', { d, style: `fill:${r.color && r.value >= 0 ? r.color : r.value >= 0 ? spec.pos : spec.neg}` }, g), i, 'x', x0, 0);
    // fuera de escala: dos cortes diagonales cerca de la punta (la barra «sigue») y el valor real en el rótulo
    if (cut) for (const k of [6, 10]) { const cx = r.value >= 0 ? a + w - k : a + k; node('line', { x1: cx - 2, y1: y + bh + 1, x2: cx + 2, y2: y - 1, class: 'viz-break' }, g); }
    const lab = r.label.length > maxChars ? r.label.slice(0, maxChars - 1) + '…' : r.label;
    text(g, labW, y + bh / 2 + 4, lab, { class: 'viz-label', 'text-anchor': 'end' });
    text(g, r.value >= 0 ? x + 6 : x - 6, y + bh / 2 + 4, spec.fmt(r.value), { class: 'viz-value' + (cut ? ' viz-cut' : ''), 'text-anchor': r.value >= 0 ? 'start' : 'end' });
    if (spec.tip) {
      const tip = tipLayer(el);
      g.addEventListener('pointermove', ev => { const b = el.getBoundingClientRect(); placeTip(el, tip, ev.clientX - b.left, ev.clientY - b.top, spec.tip(r)); });
      g.addEventListener('pointerleave', () => { el.querySelector('.viz-tip').hidden = true; });
    }
  });
}

// =====================================================================================================
// Columnas apiladas al 100 % (composición por año). Separación de 2 px entre segmentos.
// spec: { cats: [label], series: [{ name, color, values }], tip(i) → html, height }
// =====================================================================================================
export function stack100(el, spec) { mount(el, spec, drawStack); }

function drawStack(el, spec) {
  const W = el._w, H = spec.height || 280, m = { t: 8, r: 8, b: 26, l: 40 };
  el.replaceChildren(); el.style.position = 'relative';
  const n = spec.cats.length; if (!n) { el.innerHTML = '<p class="viz-empty">Sin datos para graficar.</p>'; return; }
  const s = svg(W, H, spec.title); el.appendChild(s);
  const Y = scale(0, 100, H - m.b, m.t), band = (W - m.l - m.r) / n, bw = Math.min(56, band * 0.7);
  for (const v of [0, 25, 50, 75, 100]) { node('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v ? 'viz-grid' : 'viz-zero' }, s); text(s, m.l - 6, Y(v) + 4, v + '%', { class: 'viz-axis', 'text-anchor': 'end' }); }
  const tip = tipLayer(el);
  const base = Y(0);
  spec.cats.forEach((c, i) => {
    const tot = spec.series.reduce((t, sr) => t + Math.max(0, sr.values[i] || 0), 0), x = m.l + i * band + (band - bw) / 2;
    let acc = 0;
    const g = node('g', { class: 'viz-row' }, s);
    node('rect', { x: m.l + i * band, y: m.t, width: band, height: H - m.t - m.b, class: 'viz-row-hit' }, g);
    spec.series.forEach(sr => {
      const v = Math.max(0, sr.values[i] || 0); if (!tot || !v) return;
      const p = v / tot * 100, y1 = Y(acc), y2 = Y(acc + p); acc += p;
      const h = Math.max(0, y1 - y2 - 2); if (h <= 0) return;
      bar(node('rect', { x, y: y2 + 1, width: bw, height: h, rx: Math.min(2, h / 2), style: `fill:${sr.color}` }, g), i, 'y', 0, base);
    });
    text(s, x + bw / 2, H - m.b + 17, c, { class: 'viz-axis', 'text-anchor': 'middle' });
    g.addEventListener('pointermove', ev => { const b = el.getBoundingClientRect(); placeTip(el, tip, ev.clientX - b.left, ev.clientY - b.top, spec.tip(i)); });
    g.addEventListener('pointerleave', () => { tip.hidden = true; });
  });
}

// =====================================================================================================
// Mapa de calor año × mes, divergente (rojo pérdida · gris cero · azul ganancia). Cada celda con su tooltip.
// spec: { rows: [label], cols: [label], value(r,c) → number|null, fmt, tip(r,c) → html }
// =====================================================================================================
export function heatmap(el, spec) { mount(el, spec, drawHeat); }

function drawHeat(el, spec) {
  const W = el._w, compact = W < 560, labW = 44, top = 20, ch = compact ? 22 : 28;
  el.replaceChildren(); el.style.position = 'relative';
  const nr = spec.rows.length, nc = spec.cols.length; if (!nr) { el.innerHTML = '<p class="viz-empty">Sin datos para graficar.</p>'; return; }
  const cw = (W - labW - 4) / nc, H = top + nr * ch + 4;
  const s = svg(W, H, spec.title); el.appendChild(s);
  const vals = []; for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) { const v = spec.value(r, c); if (v != null) vals.push(Math.abs(v)); }
  vals.sort((a, b) => a - b); const cap = vals[Math.floor(vals.length * 0.9)] || 1;   // percentil 90: un mes extremo no apaga a los demás
  spec.cols.forEach((c, i) => text(s, labW + i * cw + cw / 2, 13, c, { class: 'viz-axis', 'text-anchor': 'middle' }));
  const tip = tipLayer(el);
  spec.rows.forEach((rl, r) => {
    text(s, labW - 6, top + r * ch + ch / 2 + 4, rl, { class: 'viz-axis', 'text-anchor': 'end' });
    spec.cols.forEach((_, c) => {
      const v = spec.value(r, c), x = labW + c * cw + 1, y = top + r * ch + 1;
      const t = v == null ? 0 : clamp(Math.abs(v) / cap, 0, 1);
      const fill = v == null ? 'var(--viz-empty)' : `color-mix(in srgb, ${v >= 0 ? 'var(--viz-pos)' : 'var(--viz-neg)'} ${Math.round(12 + t * 80)}%, var(--viz-mid))`;
      const cell = node('rect', { x, y, width: Math.max(1, cw - 2), height: ch - 2, rx: 2, style: `fill:${fill}`, class: 'viz-cell', 'data-i': r + c }, s);
      if (v == null) return;
      cell.addEventListener('pointermove', ev => { const b = el.getBoundingClientRect(); placeTip(el, tip, ev.clientX - b.left, ev.clientY - b.top, spec.tip(r, c)); });
      cell.addEventListener('pointerleave', () => { tip.hidden = true; });
    });
  });
}

// =====================================================================================================
// Carriles en el tiempo (vida de cada obra): una barra por fila desde x0 hasta x1, línea de «hoy» y valor directo a la derecha.
// spec: { rows: [{ label, x0, x1, color, value, open }], today, fmtMonth(y,m,step), tip(row) → html, rowH }
// `open`: la barra sigue (sin fin conocido) y termina en una punta en lugar de un extremo redondeado.
// =====================================================================================================
export function lanes(el, spec) { mount(el, spec, drawLanes); }

function drawLanes(el, spec) {
  const W = el._w, rowH = spec.rowH || 22, rows = spec.rows, compact = W < 560;
  el.replaceChildren(); el.style.position = 'relative';
  if (!rows.length) { el.innerHTML = '<p class="viz-empty">Sin datos para graficar.</p>'; return; }
  const labW = compact ? Math.min(110, W * 0.32) : Math.min(200, W * 0.24), valW = compact ? 44 : 64, top = 6;
  const x0 = Math.min(...rows.map(r => r.x0)), x1 = Math.max(spec.today ?? -Infinity, ...rows.map(r => r.x1));
  const X = scale(x0, x1 === x0 ? x0 + 1 : x1, labW + 10, W - valW - 6), H = top + rows.length * rowH + 26;
  const s = svg(W, H, spec.title); el.appendChild(s);
  for (const t of dateTicks(x0, x1, W - labW - valW, spec.fmtMonth, spec.fmtDay)) {
    node('line', { x1: X(t.v), x2: X(t.v), y1: top, y2: H - 22, class: 'viz-grid' }, s);
    text(s, X(t.v), H - 6, t.label, { class: 'viz-axis', 'text-anchor': 'middle' });
  }
  if (spec.today != null) { node('line', { x1: X(spec.today), x2: X(spec.today), y1: top - 4, y2: H - 22, class: 'viz-zero' }, s); text(s, X(spec.today) + 4, top + 4, 'hoy', { class: 'viz-axis-title', 'text-anchor': 'start' }); }
  const tip = tipLayer(el), maxChars = Math.floor(labW / CH);
  rows.forEach((r, i) => {
    const y = top + i * rowH, bh = Math.max(6, rowH - 10), a = X(r.x0), z = Math.max(a + 3, X(r.x1)), g = node('g', { class: 'viz-row' }, s);
    node('rect', { x: 0, y, width: W, height: rowH, class: 'viz-row-hit' }, g);
    const yy = y + (rowH - bh) / 2, rr = Math.min(3, bh / 2);
    const d = r.open ? `M${a + rr},${yy}H${z - 4}L${z + 2},${yy + bh / 2}L${z - 4},${yy + bh}H${a + rr}Q${a},${yy + bh} ${a},${yy + bh - rr}V${yy + rr}Q${a},${yy} ${a + rr},${yy}Z`
      : `M${a + rr},${yy}H${z - rr}Q${z},${yy} ${z},${yy + rr}V${yy + bh - rr}Q${z},${yy + bh} ${z - rr},${yy + bh}H${a + rr}Q${a},${yy + bh} ${a},${yy + bh - rr}V${yy + rr}Q${a},${yy} ${a + rr},${yy}Z`;
    bar(node('path', { d, style: `fill:${r.color}` }, g), i, 'x', a, 0);
    text(g, labW, y + rowH / 2 + 4, r.label.length > maxChars ? r.label.slice(0, maxChars - 1) + '…' : r.label, { class: 'viz-label', 'text-anchor': 'end' });
    if (r.value != null) text(g, W - valW + 2, y + rowH / 2 + 4, r.value, { class: 'viz-value' });
    if (spec.tip) {
      g.addEventListener('pointermove', ev => { const b = el.getBoundingClientRect(); placeTip(el, tip, ev.clientX - b.left, ev.clientY - b.top, spec.tip(r)); });
      g.addEventListener('pointerleave', () => { tip.hidden = true; });
    }
  });
}
