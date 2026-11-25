// Vara visual (docs/STYLE-GUIDE.md §10): los criterios V1…V25 que se pueden mirar sin abrir el navegador.
// Lee el CSS (ui/*.css, ui/modules/*.css) y las vistas HTML (views/*.html, portal.html, admin.html, index.html)
// con un parser mínimo, sin dependencias. El HTML que arma el JS (charts.js, alertas) no se mira acá: queda para las capturas.
// Cada excepción va en la lista de su test con el motivo. `lint-allow` en un comentario de la misma línea también deja pasar un caso.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(path.join(ROOT, f), 'utf8');
const list = (dir, ext) => readdirSync(path.join(ROOT, dir)).filter(f => f.endsWith(ext)).sort().map(f => path.join(dir, f));
const CSS = [...list('ui', '.css'), ...list('ui/modules', '.css')];
const HTML = [...list('views', '.html'), 'portal.html', 'admin.html', 'index.html'];
const fail = (bad, title) => assert.equal(bad.length, 0, `${title} (docs/STYLE-GUIDE.md §10):\n` + bad.slice(0, 60).join('\n'));

/* ───────────────────────── CSS: reglas hoja con su selector, declaraciones, línea y @media ───────────────────────── */

const lineAt = src => { const nl = [0]; for (let i = 0; i < src.length; i++) if (src[i] === '\n') nl.push(i + 1); return i => { let lo = 0, hi = nl.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (nl[m] <= i) lo = m; else hi = m - 1; } return lo + 1; }; };

/** Parte en el separador de primer nivel (fuera de paréntesis y comillas). */
function splitTop(s, sep) {
  const out = []; let depth = 0, q = null, cur = '';
  for (const c of s) {
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '(' || c === '[') depth++;
    if (c === ')' || c === ']') depth--;
    if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function parseCss(file) {
  const raw = read(file), at = lineAt(raw);
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '));
  const rules = [], stack = [];
  let start = 0, q = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === q && src[i - 1] !== '\\') q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '{') { if (stack.length) stack[stack.length - 1].child = true; stack.push({ prelude: src.slice(start, i).trim(), pos: start + (src.slice(start, i).length - src.slice(start, i).trimStart().length), body: i + 1, child: false }); start = i + 1; }
    else if (c === '}') {
      const b = stack.pop();
      const outer = stack.map(s => s.prelude);
      if (b && !b.child && !b.prelude.startsWith('@') && !outer.some(p => /^@(-webkit-)?keyframes|^@font-face/.test(p))) {
        const body = src.slice(b.body, i), decls = {};
        for (const d of splitTop(body, ';')) { const k = d.indexOf(':'); if (k > 0) decls[d.slice(0, k).trim().toLowerCase()] = d.slice(k + 1).trim(); }
        rules.push({ file, line: at(b.pos), sel: b.prelude.replace(/\s+/g, ' '), sels: splitTop(b.prelude.replace(/\s+/g, ' '), ',').map(s => s.trim()), decls, media: outer.filter(p => p.startsWith('@')).join(' '), lintAllow: /lint-allow/.test(raw.split('\n')[at(b.pos) - 1]) });
      }
      start = i + 1;
    } else if (c === ';' && stack.length === 0) start = i + 1;
  }
  return rules;
}
const RULES = CSS.flatMap(parseCss).filter(r => !r.lintAllow);
const where = r => `${r.file}:${r.line} ${r.sel.slice(0, 90)}`;
/** Último compuesto de un selector (el elemento al que se aplica la regla). */
const subject = sel => { const parts = splitTop(sel.replace(/\s*([>+~])\s*/g, ' $1 '), ' ').filter(p => !/^[>+~]$/.test(p)); return parts[parts.length - 1] || ''; };
const noImp = v => v.replace(/\s*!important\s*$/, '');
const toPx = v => { const m = /^(-?[\d.]+)(rem|px)$/.exec(noImp(v).trim()); return m ? Number(m[1]) * (m[2] === 'rem' ? 16 : 1) : null; };

/* ───────────────────────── HTML: árbol mínimo con padres, clases, atributos y texto ───────────────────────── */

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const TOKEN = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=>\/"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*(\/?)>/g;
function parseHtml(file) {
  const src = read(file), at = lineAt(src), lines = src.split('\n');
  const root = { tag: '#root', attrs: {}, cls: new Set(), children: [], parent: null };
  let cur = root, last = 0;
  const text = (s, i) => { if (s.trim()) cur.children.push({ tag: '#text', text: s, line: at(i), parent: cur }); };
  for (const m of src.matchAll(TOKEN)) {
    text(src.slice(last, m.index), last); last = m.index + m[0].length;
    if (m[0].startsWith('<!--') || m[1]) continue;
    if (m[2]) { const t = m[2].toLowerCase(); let n = cur; while (n && n.tag !== t) n = n.parent; if (n && n.parent) cur = n.parent; continue; }
    const attrs = {};
    for (const a of (m[4] || '').matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)) attrs[a[1]] = a[2] ?? a[3] ?? a[4] ?? '';
    const line = at(m.index);
    const el = { tag: m[3].toLowerCase(), attrs, cls: new Set((attrs.class || '').split(/\s+/).filter(Boolean)), children: [], parent: cur, line, file, lintAllow: /lint-allow/.test(lines[line - 1]) };
    cur.children.push(el);
    if (!VOID.has(el.tag) && !m[5]) cur = el;
  }
  text(src.slice(last), last);
  return root;
}
const DOCS = Object.fromEntries(HTML.map(f => [f, parseHtml(f)]));
function* walk(n) { for (const c of n.children || []) { yield c; yield* walk(c); } }
const elements = () => Object.values(DOCS).flatMap(d => [...walk(d)].filter(n => n.tag !== '#text' && !n.lintAllow));
const ancestors = n => { const out = []; for (let p = n.parent; p && p.tag !== '#root'; p = p.parent) out.push(p); return out; };
const inside = (n, pred) => ancestors(n).some(pred);
const has = (n, c) => n.cls?.has(c);
/** Texto visible estático de un elemento (nodos de texto y literales de x-text). */
const textOf = n => [...walk(n)].map(c => c.tag === '#text' ? c.text : [...(c.attrs['x-text'] || '').matchAll(/'([^']*)'|`([^`]*)`/g)].map(s => s[1] ?? s[2]).join(' ')).join(' ')
  + ' ' + [...(n.attrs['x-text'] || '').matchAll(/'([^']*)'|`([^`]*)`/g)].map(s => s[1] ?? s[2]).join(' ');
const at = n => `${n.file}:${n.line} <${n.tag}${n.attrs.class ? ` class="${n.attrs.class}"` : ''}>`;

/* ───────────────────────── Color: oklch / oklab / color-mix → sRGB → contraste WCAG ───────────────────────── */

const BASECOAT = {   // basecoat-css@1.1.0 (CDN, no está en el repo): solo los tokens que tokens.css no redefine y usa este test
  root: { '--background': 'oklch(1 0 0)', '--foreground': 'oklch(.145 0 0)', '--card': 'oklch(1 0 0)', '--muted': 'oklch(.97 0 0)', '--destructive': 'oklch(.577 .245 27.325)' },
  dark: { '--background': 'oklch(.145 0 0)', '--foreground': 'oklch(.985 0 0)', '--card': 'oklch(.205 0 0)', '--muted': 'oklch(.269 0 0)', '--destructive': 'oklch(.704 .191 22.216)' },
};
function themeVars(dark) {
  const theme = parseCss('ui/tokens.css').filter(r => !r.media);
  const pick = sel => Object.fromEntries(theme.filter(r => r.sels.includes(sel)).flatMap(r => Object.entries(r.decls).filter(([k]) => k.startsWith('--'))));
  // Mismo orden que la cascada: Basecoat se carga antes que tokens.css, y :root y .dark están en <html> con la misma especificidad.
  return dark ? { ...BASECOAT.root, ...BASECOAT.dark, ...pick(':root'), ...pick('.dark') } : { ...BASECOAT.root, ...pick(':root') };
}
const pct = s => s.trim().endsWith('%') ? parseFloat(s) / 100 : parseFloat(s);
const oklabToSrgb = ([L, a, b]) => {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  const lin = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
  return lin.map(c => { c = Math.min(1, Math.max(0, c)); return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055; });   // fuera de gama: recorte, como Chrome
};
const srgbToOklab = rgb => {
  const [r, g, b] = rgb.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
};
// Un color resuelto: { space: 'oklch'|'oklab'|'srgb', c: [3 componentes], alpha } (hue null = ausente, como el de un gris en oklch).
function toSpace(col, space) {
  if (col.space === space) return col;
  let lab = col.space === 'oklch' ? [col.c[0], col.c[1] * Math.cos((col.c[2] || 0) * Math.PI / 180), col.c[1] * Math.sin((col.c[2] || 0) * Math.PI / 180)] : col.space === 'oklab' ? col.c : srgbToOklab(col.c);
  if (space === 'oklab') return { space, c: lab, alpha: col.alpha };
  if (space === 'srgb') return { space, c: oklabToSrgb(lab), alpha: col.alpha };
  const C = Math.hypot(lab[1], lab[2]), H = C < 1e-4 ? null : (Math.atan2(lab[2], lab[1]) * 180 / Math.PI + 360) % 360;
  return { space, c: [lab[0], C, H], alpha: col.alpha };
}
/** Resuelve un valor de color con var() y color-mix(); devuelve null (con el motivo en `why`) si usa algo que este test no sabe resolver. */
function resolveColor(value, vars, why = [], depth = 0) {
  const v = noImp(value).trim();
  if (depth > 20) { why.push('var() circular'); return null; }
  let m;
  if ((m = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(v))) { const val = vars[m[1]] ?? m[2]; if (val == null) { why.push(`${m[1]} sin definir`); return null; } return resolveColor(val, vars, why, depth + 1); }
  if (v === 'transparent') return { space: 'srgb', c: [0, 0, 0], alpha: 0 };
  if (v === 'white') return { space: 'srgb', c: [1, 1, 1], alpha: 1 };
  if (v === 'black') return { space: 'srgb', c: [0, 0, 0], alpha: 1 };
  if ((m = /^(oklch|oklab)\(\s*([^\s/]+)\s+([^\s/]+)\s+([^\s/)]+)\s*(?:\/\s*([^)]+))?\)$/.exec(v))) {
    const L = pct(m[2]) <= 1 || m[2].endsWith('%') ? pct(m[2]) : NaN;
    const c = [L, parseFloat(m[3]), m[1] === 'oklch' && (m[4] === 'none' || parseFloat(m[3]) === 0) ? null : parseFloat(m[4])];
    return { space: m[1], c, alpha: m[5] ? pct(m[5]) : 1 };
  }
  if ((m = /^#([\da-f]{6})$/i.exec(v))) return { space: 'srgb', c: [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16) / 255), alpha: 1 };
  if ((m = /^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.%]+))?\)$/.exec(v))) return { space: 'srgb', c: [m[1], m[2], m[3]].map(x => x / 255), alpha: m[4] ? pct(m[4]) : 1 };
  if ((m = /^color-mix\(\s*in\s+(oklch|oklab|srgb)\s*,(.*)\)$/.exec(v))) {
    const space = m[1], parts = splitTop(m[2], ',').map(p => p.trim());
    if (parts.length !== 2) { why.push(`color-mix con ${parts.length} colores`); return null; }
    const ps = parts.map(p => { const pm = /\s+([\d.]+)%$/.exec(p); return { col: resolveColor(pm ? p.slice(0, pm.index) : p, vars, why, depth + 1), p: pm ? Number(pm[1]) / 100 : null }; });
    if (ps.some(x => !x.col)) return null;
    let [p1, p2] = [ps[0].p, ps[1].p];
    if (p1 == null && p2 == null) p1 = p2 = 0.5; else if (p1 == null) p1 = 1 - p2; else if (p2 == null) p2 = 1 - p1;
    const sum = p1 + p2, mult = Math.min(1, sum); p1 /= sum; p2 /= sum;
    const [a, b] = ps.map(x => toSpace(x.col, space));
    const alpha = a.alpha * p1 + b.alpha * p2;
    const c = [0, 1, 2].map(i => {
      if (space === 'oklch' && i === 2) {   // tono: ausente toma el del otro; si no, el camino más corto
        if (a.c[2] == null || a.alpha === 0) return b.c[2]; if (b.c[2] == null || b.alpha === 0) return a.c[2];
        let d = b.c[2] - a.c[2]; if (d > 180) d -= 360; if (d < -180) d += 360; return (a.c[2] + d * p2 + 360) % 360;
      }
      const ai = a.alpha === 0 && !(space === 'oklch' && i === 2) ? b.c[i] : a.c[i], bi = b.alpha === 0 ? ai : b.c[i];   // transparente: sus componentes no pesan (alfa premultiplicado)
      return alpha === 0 ? 0 : (ai * a.alpha * p1 + bi * b.alpha * p2) / alpha;
    });
    return { space, c, alpha: alpha * mult };
  }
  why.push(`no sé resolver «${v.slice(0, 50)}»`);
  return null;
}
const srgbOf = col => toSpace(col, 'srgb').c;
/** Compone `top` (con su alfa) sobre un fondo opaco, en sRGB como el navegador. */
const over = (top, bg) => { const t = srgbOf(top), b = srgbOf(bg); return { space: 'srgb', c: t.map((x, i) => x * top.alpha + b[i] * (1 - top.alpha)), alpha: 1 }; };
const lum = col => { const [r, g, b] = srgbOf(col).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

/* ═════════════════════════ Tipografía y escala ═════════════════════════ */

const KPI_VALUE = /\.(stat|kpi|rp-kpi|bo-kpi)-value(?![\w-])/;
test('V1 · el h1 es más grande que la cifra de KPI, y las cifras de KPI usan var(--kpi-size)', () => {
  const bad = [];
  const theme = parseCss('ui/tokens.css');
  for (const r of theme.filter(r => r.decls['--h1-size'] || r.decls['--kpi-size'])) {
    const h1 = toPx(r.decls['--h1-size'] || ''), kpi = toPx(r.decls['--kpi-size'] || '');
    if (h1 == null || kpi == null || h1 <= kpi) bad.push(`${where(r)} ${r.media}: --h1-size (${r.decls['--h1-size']}) tiene que ser mayor que --kpi-size (${r.decls['--kpi-size']}) y los dos van juntos`);
  }
  if (!theme.some(r => r.decls['--h1-size'])) bad.push('ui/tokens.css: falta --h1-size');
  // Excepción: la 2.ª cifra de un par (`.x-kpi-value + .x-kpi-value`) es contexto y va chica, como .money-pair (V9).
  for (const r of RULES) for (const s of r.sels) {
    if (!KPI_VALUE.test(subject(s)) || /\+\s*[^,]*-value/.test(s)) continue;
    for (const p of ['font-size', 'font']) { const v = r.decls[p]; if (v && !/var\(--kpi-size\)|inherit/.test(v) && !/\b(unit|cur)\b/.test(s)) bad.push(`${where(r)}: ${p}: ${v} → var(--kpi-size)`); }
  }
  fail(bad, 'Escala de títulos y cifras');
});

const CARD_TITLE = [/\.viz-head h2/, /\.ag-card > header h2/, /\.imp-h(?![\w-])/, /\.bo-h(?![\w-])/, /\.pt-[\w-]+-title(?![\w-])/, /\.home-card-head h2/];
test('V2 · los títulos de tarjeta usan --title-card-size / --title-card-weight', () => {
  const bad = [];
  for (const r of RULES) for (const s of r.sels) {
    if (!CARD_TITLE.some(re => re.test(s)) || /::?(before|after)/.test(s)) continue;
    if (r.decls['font-size'] && !/var\(--title-card-size\)/.test(r.decls['font-size'])) bad.push(`${where(r)}: font-size: ${r.decls['font-size']} → var(--title-card-size)`);
    if (r.decls['font-weight'] && !/var\(--title-card-weight\)/.test(r.decls['font-weight'])) bad.push(`${where(r)}: font-weight: ${r.decls['font-weight']} → var(--title-card-weight)`);
    if (r.decls.font) bad.push(`${where(r)}: font abreviado en un título de tarjeta`);
  }
  fail(bad, 'Títulos de tarjeta fuera de los tokens');
});

// Mayúsculas que no son rótulos: hojas para imprimir (factura, propuesta, estrategia: tipografía de papel), la primera letra de un mes,
// los colores hex que se escriben en mayúsculas y las iniciales de los días en la escala del Gantt (una letra, sin tracking).
const UPPER_OK = [/\.(ps|pps|sts)-/, /::first-letter/, /\.st-hex\b/, /\.g-scale-bottom i\b/];
test('V3 · los rótulos en mayúsculas usan --eyebrow-size y --eyebrow-track', () => {
  const bad = [];
  for (const r of RULES) {
    if (!/uppercase/.test(r.decls['text-transform'] || '') || UPPER_OK.some(re => re.test(r.sel))) continue;
    if (!/^var\(--eyebrow-size\)$/.test(noImp(r.decls['font-size'] || ''))) bad.push(`${where(r)}: font-size: ${r.decls['font-size'] || '(falta)'} → var(--eyebrow-size)`);
    if (!/^var\(--eyebrow-track\)$/.test(noImp(r.decls['letter-spacing'] || ''))) bad.push(`${where(r)}: letter-spacing: ${r.decls['letter-spacing'] || '(falta)'} → var(--eyebrow-track)`);
  }
  fail(bad, 'Rótulos en mayúsculas con tamaño o tracking propio');
});

// Lo que sí va en monoespaciada: código, claves y tokens, URLs y hosts, colores hex, hashtags, identificadores de cuenta,
// número fiscal y CAE, mensajes y fechas de los logs (Consola de desarrollo y backoffice) y lo que se pega como planilla.
const MONO_HTML_OK = /hex|token|url|href|account_ref|message|\.code\b|fiscal|cae|hashtags|\.tool\b|imp-paste|cur\.id|linkOf|created_at|\.ics\b/i;
const MONO_CSS_OK = [/\bcode\b/, /\.mono\b/, /\.code-block\b/, /\.oa-host\b/, /\.pt-mono\b/, /\.pt-swatch span/];
test('V4 · la monoespaciada solo aparece en código; las cifras usan .tnum', () => {
  const bad = [];
  for (const n of elements()) {
    if (!has(n, 'mono')) continue;
    const src = Object.entries(n.attrs).map(([k, v]) => `${k}="${v}"`).join(' ') + ' ' + textOf(n);
    if (!MONO_HTML_OK.test(src)) bad.push(`${at(n)}: .mono fuera de código, claves, hosts o hex`);
  }
  for (const r of RULES) if (/--font-mono|monospace/.test(r.decls['font-family'] || r.decls.font || '') && !r.sels.every(s => MONO_CSS_OK.some(re => re.test(s)))) bad.push(`${where(r)}: font-family mono en algo que no es código (usar .tnum)`);
  fail(bad, 'Monoespaciada fuera de código');
});

test('V5 · ningún font-weight pide un peso que la fuente no carga', () => {
  const bad = [];
  const links = HTML.filter(f => !f.startsWith('views/')).map(f => [f, /fonts\.googleapis\.com\/css2\?([^"]+)"/.exec(read(f))?.[1]]).filter(x => x[1]);
  assert.ok(links.length >= 3, 'No encontré el <link> de Google Fonts en las páginas');
  let inter = null, mono = null;
  for (const [f, q] of links) {
    const i = /family=Inter:[^&]*wght@[\d.]+,(\d+)\.\.(\d+)/.exec(q) || /family=Inter:wght@(\d+)\.\.(\d+)/.exec(q), g = /family=Geist\+Mono:wght@([\d;]+)/.exec(q);
    if (!i || !g) { bad.push(`${f}: el <link> de fuentes no declara los pesos de Inter y Geist Mono`); continue; }
    const iw = [Number(i[1]), Number(i[2])], gw = g[1].split(';').map(Number);
    if (inter && (inter[0] !== iw[0] || inter[1] !== iw[1] || String(mono) !== String(gw))) bad.push(`${f}: carga otros pesos que las demás páginas`);
    inter = iw; mono = gw;
  }
  const num = v => ({ normal: 400, bold: 700 })[noImp(v).trim()] ?? (/^\d+$/.test(noImp(v).trim()) ? Number(noImp(v)) : null);
  for (const r of RULES) {
    const w = num(r.decls['font-weight'] || '');
    if (w == null) continue;
    const isMono = /--font-mono|monospace/.test(r.decls['font-family'] || '') || r.sels.every(s => /\.mono\b|\bcode\b|\.pt-mono\b/.test(subject(s)));
    if (isMono && !mono.includes(w)) bad.push(`${where(r)}: Geist Mono ${w} (carga ${mono.join(', ')}): sale una negrita sintética`);
    else if (!isMono && (w < inter[0] || w > inter[1])) bad.push(`${where(r)}: Inter ${w} (carga ${inter.join('–')})`);
  }
  for (const n of elements()) if (has(n, 'mono') && /^(b|strong|th|h[1-6])$/.test(n.tag)) bad.push(`${at(n)}: .mono en <${n.tag}> pide Geist Mono en negrita`);
  fail(bad, 'Pesos de fuente que no se cargan');
});

test('V6 · el subtítulo del page-head tiene medida de lectura (≤ 80ch) y text-wrap: pretty', () => {
  const rs = RULES.filter(r => r.sels.includes('.page-head p'));
  const mw = rs.map(r => r.decls['max-width']).filter(Boolean), tw = rs.map(r => r.decls['text-wrap']).filter(Boolean);
  const ch = mw.map(v => /^([\d.]+)ch$/.exec(v)?.[1]).map(Number);
  assert.ok(mw.length && ch.every(x => x > 0 && x <= 80), `.page-head p: max-width ${mw.join(', ') || '(falta)'}: tiene que ser ≤ 80ch (docs/STYLE-GUIDE.md §10, V6)`);
  assert.ok(tw.length && tw.every(v => v === 'pretty'), `.page-head p: text-wrap ${tw.join(', ') || '(falta)'} → pretty (docs/STYLE-GUIDE.md §10, V6)`);
});

// El subtítulo resume la pantalla en un renglón (como «8 personas · 1 pendiente»): con las acciones al lado,
// a 1024 px quedan ~300 px. Cuentan el texto fijo y cada variante de x-text; la pista de atajos (.kbd-hint) se oculta sola.
test('V28 · el subtítulo de cada pantalla entra en un renglón (≤ 80 caracteres por variante)', () => {
  const bad = [];
  for (const f of list('views', '.html')) {
    const src = read(f);
    for (const m of src.matchAll(/<div class="page-head[^"]*"[^>]*>[\s\S]*?<p\b((?:[^>"]|"[^"]*")*)>([\s\S]*?)<\/p>/g)) {
      const xt = /x-text="([^"]*)"/.exec(m[1]);
      const texts = xt ? [...xt[1].matchAll(/'([^']*)'/g)].map(x => x[1]).filter(t => t.length > 12)
        : [m[2].replace(/<span class="kbd-hint">[\s\S]*?<\/span>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()];
      for (const t of texts) if (t.length > 80) bad.push(`${f}: ${t.length} caracteres «${t}»`);
    }
  }
  fail(bad, 'Subtítulo de pantalla de más de un renglón: resumilo (V28)');
});

/* ═════════════════════════ KPIs ═════════════════════════ */

const FOOT = ['stat-foot', 'kpi-foot', 'rp-kpi-foot', 'bo-kpi-foot'], LABEL = ['stat-label', 'kpi-label', 'rp-kpi-label', 'bo-kpi-label'];
test('V8 · un pie de KPI es una línea de contexto: sin <br>, sin abreviaturas y sin repetir el rótulo', () => {
  const bad = [];
  for (const n of elements()) {
    if (!FOOT.some(c => has(n, c))) continue;
    if ([...walk(n)].some(c => c.tag === 'br')) bad.push(`${at(n)}: <br> dentro del pie`);
    const t = textOf(n);
    const ab = /\b(Exp|Contr|pond|Pond|Prom|aprox)\./.exec(t); if (ab) bad.push(`${at(n)}: abreviatura «${ab[0]}» en el pie (escribirla completa o pasarla al title)`);
    const label = (n.parent.children || []).find(c => LABEL.some(l => has(c, l)));
    const lt = label && textOf(label).trim().toLowerCase();
    const ft = t.replace(/\s+/g, ' ').trim().toLowerCase();   // repetir = el pie es el rótulo o arranca con él («Activos: activos este mes»)
    if (lt && lt.length >= 4 && (ft === lt || ft.startsWith(lt + ' ') || ft.startsWith(lt + ':'))) bad.push(`${at(n)}: el pie repite el rótulo «${lt}»`);
  }
  fail(bad, 'Pies de KPI');
});

/* ═════════════════════════ Controles y layout ═════════════════════════ */

// Controles de las barras: su caja mide var(--control-h). No cuentan: @media (pointer: coarse) (objetivos táctiles de 40 px),
// los botones internos del segmentado (el riel mide 32 px con ellos adentro), ni los controles que no están en una barra.
const CONTROL = [/\.toolbar\b[^,]*(\.input|\.select|\.btn|\.chip-btn|input|select)/, /\.search-field input/, /^\.chip-btn$/, /^\.segmented$/, /\.page-head\b[^,]*(\.segmented|\.btn)/, /\.toolbar\b[^,]*\.segmented$/];
test('V10 · los controles de la toolbar y del page-head miden var(--control-h)', () => {
  const bad = [];
  const theme = parseCss('ui/tokens.css').find(r => r.decls['--control-h']);
  if (theme?.decls['--control-h'] !== '2rem') bad.push(`ui/tokens.css: --control-h: ${theme?.decls['--control-h'] || '(falta)'} → 2rem (32 px)`);
  for (const r of RULES) {
    if (/pointer:\s*coarse/.test(r.media)) continue;
    for (const s of r.sels) {
      if (!CONTROL.some(re => re.test(s)) || /\bbutton\b|::?(before|after)|\.i\b|kbd|svg/.test(subject(s))) continue;
      for (const p of ['height', 'min-height']) if (r.decls[p] && !/var\(--control-h\)|^auto$/.test(r.decls[p])) bad.push(`${where(r)}: ${p}: ${r.decls[p]} → var(--control-h)`);
    }
  }
  fail(bad, 'Controles con otra altura');
});

test('V12 · nada se desplaza de costado sin pista: scrollbar-width: none lleva fundido (mask-image)', () => {
  const bad = [];
  const strips = /STRIPS\s*=\s*'([^']+)'/.exec(read('js/scroll-fade.js'))[1].split(',').map(s => s.trim());
  const masks = RULES.filter(r => r.decls['mask-image'] || r.decls['-webkit-mask-image']);
  for (const r of RULES) {
    if (r.decls['scrollbar-width'] !== 'none' || !/auto|scroll/.test(r.decls['overflow-x'] || r.decls.overflow || '')) continue;
    if (r.decls['mask-image']) continue;   // fundido en la misma regla (p. ej. con animation-timeline)
    for (const s of r.sels) {
      const subj = subject(s), alts = /^:is\((.*)\)$/.test(subj) ? splitTop(subj.slice(4, -1), ',').map(x => x.trim()) : [subj];
      for (const alt of alts) {
        const cls = alt.match(/\.[\w-]+/g) || [];
        const has = ms => cls.every(c => new RegExp(c.replace('.', '\\.') + '(?![\\w-])').test(ms));
        const m = masks.find(x => x.sels.some(has));
        if (!m) { bad.push(`${where(r)}: ${alt} se desplaza sin scrollbar y sin fundido (sumarlo a la regla .has-more de ui/app.css)`); continue; }
        if (/\.has-more/.test(m.sel) && !strips.some(has)) bad.push(`${where(r)}: ${alt} tiene fundido con .has-more pero no está en STRIPS de js/scroll-fade.js`);
      }
    }
  }
  fail(bad, 'Desborde horizontal sin pista');
});

// Contadores: sin «0» en pestañas, cabeceras y menú. En un segmentado de filtros van todos o ninguno.
// No cuentan las columnas de un tablero (.count de tareas, CRM y contenidos): ahí el 0 dice que la columna está vacía.
const COUNTERS = ['tab-count', 'cl-tab-n', 'home-n', 'pt-count', 'bell-count', 'bo-count'];
test('V14 · los contadores en 0 no se muestran (x-show), y en un segmentado van todos o ninguno', () => {
  const bad = [];
  for (const n of elements()) {
    if (COUNTERS.some(c => has(n, c))) {
      const expr = (n.attrs['x-text'] || '').replace(/\.length\b.*$/, '').trim();
      const guard = [n, ...ancestors(n).slice(0, 6)].map(a => (a.attrs?.['x-show'] || '') + ' ' + (a.attrs?.['x-if'] || '')).join(' ');
      if (n.attrs['x-text'] && !(expr && guard.includes(expr)) && !/\.length|> ?0|!== ?0|count/i.test(n.attrs['x-show'] || '')) bad.push(`${at(n)}: contador sin x-show que lo oculte en 0`);
    }
    if (has(n, 'segmented')) {
      const btns = n.children.filter(c => c.tag === 'button' || c.tag === 'template');
      const withN = btns.filter(b => [...walk(b)].some(c => has(c, 'seg-n') || has(c, 'count')));
      if (withN.length && withN.length !== btns.length) bad.push(`${at(n)}: ${withN.length} de ${btns.length} opciones con contador (todas o ninguna)`);
      for (const c of [...walk(n)].filter(c => has(c, 'seg-n') && c.attrs['x-show'])) bad.push(`${at(c)}: el contador del segmentado no se oculta en 0 (usar data-zero)`);
    }
  }
  fail(bad, 'Contadores en 0');
});

test('V15 · la pista de atajos se oculta entera: todo <kbd> del page-head está en un botón o en .kbd-hint', () => {
  const bad = [];
  for (const n of elements()) {
    if (n.tag !== 'kbd' && !has(n, 'kbd')) continue;
    if (!inside(n, a => has(a, 'page-head'))) continue;
    if (!inside(n, a => a.tag === 'button' || has(a, 'btn') || has(a, 'kbd-hint') || has(a, 'search-field') || has(a, 'search-trigger'))) bad.push(`${at(n)}: <kbd> suelto en el page-head (envolver la pista en .kbd-hint)`);
  }
  fail(bad, 'Pistas de atajos');
});

/* ═════════════════════════ Tablas ═════════════════════════ */

test('V16 · .tbl td va alineada arriba y los th de tbody/tfoot no llevan el fondo de la cabecera', () => {
  const bad = [];
  const td = RULES.filter(r => r.sels.includes('.tbl td') && r.decls['vertical-align']);
  if (!td.length || td.some(r => r.decls['vertical-align'] !== 'top')) bad.push(`.tbl td: vertical-align ${td.map(r => r.decls['vertical-align']).join(', ') || '(falta)'} → top`);
  for (const r of RULES) for (const s of r.sels) if (/^\.tbl\b/.test(s) && /\btd\b/.test(subject(s)) && /middle|center|baseline/.test(r.decls['vertical-align'] || '')) bad.push(`${where(r)}: vertical-align: ${r.decls['vertical-align']} en una celda de .tbl`);
  const th = RULES.filter(r => r.sels.some(s => /^\.tbl :where\(tbody, ?tfoot\) th$/.test(s)));
  if (!th.some(r => /transparent|none/.test(r.decls.background || r.decls['background-color'] || ''))) bad.push('.tbl :where(tbody, tfoot) th: falta background: transparent');
  fail(bad, 'Tablas');
});

test('V17 · una celda sin dato muestra «—»: ningún x-text ni placeholder usa «·» o «–» como vacío', () => {
  const bad = [];
  for (const n of elements()) for (const a of ['x-text', ':placeholder', 'placeholder']) {
    const v = n.attrs[a]; if (v == null) continue;
    if (a === 'placeholder' ? /^\s*[·–-]\s*$/.test(v) : /(\?|:|\|\||\?\?)\s*'[·–-]'|'[·–-]'\s*:/.test(v)) bad.push(`${at(n)}: ${a} con «${/[·–-]/.exec(v)[0]}» como vacío → «—» (.nil)`);
  }
  fail(bad, 'Celdas sin dato');
});

// El «·» de un ::before va pegado al dato anterior con espacio duro ("\00a0· "): así nunca empieza un renglón.
const DOT_OK = [/\.pp-det li::before/];   // viñeta de una lista vertical (un ítem por renglón), no un separador
test('V18 · ningún «·» de CSS queda colgando al principio de un renglón', () => {
  const bad = [];
  for (const r of RULES) {
    const c = r.decls.content; if (!c || !/·/.test(c) || DOT_OK.some(re => re.test(r.sel))) continue;
    if (!/^["']\\0*a0 ?· ["']$/i.test(c)) bad.push(`${where(r)}: content: ${c} → "\\00a0· " (pegado al dato anterior)`);
  }
  fail(bad, 'Separadores «·» en CSS');
});

/* ═════════════════════════ Color, estado y contraste ═════════════════════════ */

const STATE_VAR = /var\(--(success|warning|danger|destructive|brand|accent-2|transfer|income|expense|info|pace-(ok|warn|over))\b/;
const SOFT_OK = [
  /\.empty-state\b[^,]*\.ic\b/,   // ilustración del estado vacío: un dibujo grande del tipo de vacío (nunca hubo datos, sin permiso), no un estado chico
  /^\.alert\[data-variant/,         // aviso en línea: superficie con su tinte propio y el texto oscurecido aparte (ui/app.css, «Avisos»)
  /^\.crm-mark\b/,                  // marca de etapa del CRM: color de identidad de la etapa (--st), no un estado
];
test('V20 · texto e íconos de estado sobre fondo suave usan el par --X-soft / --X-on-soft', () => {
  const bad = [];
  for (const r of RULES) {
    if (r.file === 'ui/tokens.css' || SOFT_OK.some(re => re.test(r.sel))) continue;
    const bg = r.decls.background || r.decls['background-color'] || '';
    if (/color-mix\([^;]*currentColor/i.test(bg)) bad.push(`${where(r)}: fondo con color-mix(… currentColor …) → var(--X-soft)`);
    else if (/color-mix\(/.test(bg) && STATE_VAR.test(bg) && STATE_VAR.test(r.decls.color || '')) bad.push(`${where(r)}: color ${r.decls.color} sobre ${bg.slice(0, 60)} → var(--X-on-soft) sobre var(--X-soft)`);
    else if (/var\(--[\w-]+-soft\)/.test(bg) && r.decls.color && !/-on-soft\)/.test(r.decls.color) && (STATE_VAR.test(r.decls.color) || /destructive-text/.test(r.decls.color))) bad.push(`${where(r)}: color ${r.decls.color} sobre ${bg} → el -on-soft del mismo tono`);
  }
  fail(bad, 'Estado sobre fondo suave sin el par de tokens');
});

test('V21 · contraste de los tokens de tokens.css en claro y en oscuro', () => {
  const bad = [], skipped = [];
  for (const dark of [false, true]) {
    const vars = themeVars(dark), mode = dark ? '.dark' : ':root';
    const col = name => { const why = []; const c = resolveColor(`var(${name})`, vars, why); if (!c) skipped.push(`${mode} ${name}: ${why.join('; ')}`); return c; };
    const check = (fg, bg, min, label) => { if (!fg || !bg) return; const r = ratio(fg, bg); if (process.env.VISUAL_DEBUG) console.log(`${mode} ${label}: ${r.toFixed(2)}:1`); if (r < min) bad.push(`${mode} ${label}: ${r.toFixed(2)}:1 (mínimo ${min}:1)`); };   // VISUAL_DEBUG=1 lista todas las relaciones
    const card = col('--card'), muted = col('--muted');
    for (const x of ['danger', 'warning', 'success', 'info', 'accent-2']) {
      const soft = col(`--${x}-soft`), on = col(`--${x}-on-soft`);
      if (soft && card) check(on, over(soft, card), 4.5, `--${x}-on-soft sobre --${x}-soft (sobre --card)`);
    }
    check(col('--muted-foreground'), card, 4.5, '--muted-foreground sobre --card');
    check(col('--muted-foreground'), muted, 4.5, '--muted-foreground sobre --muted');
    const prim = col('--primary'); check(col('--primary-foreground'), prim && over(prim, card), 4.5, '--primary-foreground sobre --primary');
    const input = col('--input'); if (input && card) check(over(input, card), card, 3, '--input (borde de campo) contra --card');   // WCAG 1.4.11
    // Barras de consumo: lo que se lee es el relleno contra el riel vacío (WCAG 1.4.11), no el riel contra la tarjeta.
    const track = col('--burn-track');
    if (track && card) for (const f of ['--pace-ok', '--pace-warn', '--pace-over']) check(col(f), over(track, card), 3, `${f} (relleno de barra) sobre --burn-track`);
  }
  // Ningún token de la lista puede quedar sin calcular: si tokens.css empieza a usar algo que este test no resuelve, que falle a la vista.
  assert.equal(skipped.length, 0, 'Tokens que el test de contraste no supo resolver (ampliar resolveColor en tests/visual.test.mjs):\n' + skipped.join('\n'));
  fail(bad, 'Contraste insuficiente');
});

// Barras y puntos de estado: en la misma fila (padre o abuelo) tiene que haber un .state, un .pace-text o texto (fijo o con x-text).
// Excepción: el punto de una pestaña de Configuración (views/agency.html) marca que adentro hay un error o un aviso; el detalle está en la pestaña.
const STATE_OK = n => n.file === 'views/agency.html' && inside(n, a => a.attrs?.role === 'tab');
test('V22 · un estado nunca va solo por color: barras y puntos llevan palabra al lado', () => {
  const bad = [];
  for (const n of elements()) {
    if (!['burn', 'cap-bar', 'pace-dot', 'pt-bar'].some(c => has(n, c))) continue;
    if (inside(n, a => has(a, 'burn') || has(a, 'cap-bar')) || STATE_OK(n)) continue;   // la marca dentro de la barra
    const row = ancestors(n).slice(0, 3);
    const ok = row.some(a => [...walk(a)].some(c => c !== n && (has(c, 'state') || has(c, 'pace-text') || has(c, 'sr-only')
      || (c.tag === '#text' && /\p{L}{3,}/u.test(c.text)) || (c.attrs && c.attrs['x-text']))));
    if (!ok) bad.push(`${at(n)}: barra o punto de estado sin texto ni .state en la misma fila`);
  }
  fail(bad, 'Estado solo por color');
});

test('V23 · íconos: ninguno de menos de 12 px, el aviso info no usa el triángulo y «Importar» usa #import', () => {
  const bad = [];
  for (const r of RULES) for (const s of r.sels) {
    if (!/(^|[\s>])(svg)?\.i(?![\w-])/.test(subject(s))) continue;
    for (const p of ['width', 'height']) { const px = toPx(r.decls[p] || ''); if (px != null && px < 12) bad.push(`${where(r)}: ${p}: ${r.decls[p]} (${px} px, mínimo 12 px)`); }
  }
  for (const n of elements()) {
    const icon = [...walk(n)].find(c => c.tag === 'use')?.attrs.href || '';
    if (has(n, 'alert') && n.attrs['data-variant'] == null && n.attrs[':data-variant'] == null) {
      const first = n.children.find(c => c.tag === 'svg'); const href = first && [...walk(first)].find(c => c.tag === 'use')?.attrs.href;
      if (/#alert$/.test(href || '')) bad.push(`${at(n)}: aviso info (sin data-variant) con #alert → #info`);
    }
    if ((n.tag === 'button' || n.tag === 'a') && (/gf:import|openImport/.test(n.attrs['@click'] || '') || /^\s*Importar\b/.test(textOf(n))) && icon && !/#import$/.test(icon)) bad.push(`${at(n)}: «Importar» con ${icon} → #import`);
  }
  fail(bad, 'Íconos');
});

test('V24 · avisos con la estructura svg.i + section > p: nada de texto suelto en .alert > section', () => {
  const bad = [];
  for (const n of elements()) {
    if (!has(n, 'alert') || has(n, 'alert-dialog') || n.tag === 'dialog') continue;
    for (const s of n.children.filter(c => c.tag === 'section')) {
      if (s.attrs['x-text'] || s.attrs['x-html']) bad.push(`${at(s)}: x-text en la section del aviso → <section><p x-text="…"></p></section>`);
      for (const c of s.children) {
        if (c.tag === '#text') bad.push(`${s.file}:${c.line} texto suelto «${c.text.trim().slice(0, 40)}» en .alert > section → <p>`);
        else if (/^(strong|b|span|em|a|code)$/.test(c.tag)) bad.push(`${at(c)}: <${c.tag}> suelto en .alert > section → dentro de un <p>`);
      }
    }
  }
  fail(bad, 'Estructura de avisos');
});

// Una sola acción primaria rellena por pantalla en el page-head y su toolbar. Las condicionadas (x-show / x-if) no cuentan de a dos:
// se espera que se excluyan entre sí (eso lo confirma la captura).
test('V25 · una sola acción primaria rellena visible en el page-head y la toolbar', () => {
  const bad = [];
  for (const [file, doc] of Object.entries(DOCS)) {
    const heads = [...walk(doc)].filter(n => has(n, 'page-head') || has(n, 'toolbar'));
    const prim = new Set();
    for (const h of heads) for (const b of walk(h)) if (has(b, 'btn') && !b.lintAllow && (b.attrs['data-variant'] == null || b.attrs['data-variant'] === 'primary') && b.attrs[':data-variant'] == null) prim.add(b);
    const fixed = [...prim].filter(b => ![b, ...ancestors(b)].some(a => a.attrs?.['x-show'] != null || a.attrs?.['x-if'] != null || has(a, 'show-sm') || has(a, 'hide-sm')));
    // Las páginas sueltas (portal, backoffice) tienen varias secciones: ahí se cuenta por page-head.
    const scopes = file.startsWith('views/') ? [fixed] : heads.filter(h => has(h, 'page-head')).map(h => fixed.filter(b => ancestors(b).includes(h)));
    for (const sc of scopes) if (sc.length > 1) bad.push(`${file}: ${sc.length} botones primarios siempre visibles (${sc.map(b => b.line).join(', ')}): dejar uno y pasar el resto a outline/ghost`);
  }
  fail(bad, 'Más de una acción primaria');
});

// La cifra de un KPI va en el color del texto; solo pasa a rojo (.danger / .neg) cuando la cifra misma es un problema.
// Nunca en verde ni en naranja: lo bueno y los avisos van en el pie. Se mira la cifra y todo lo que tiene adentro.
const VALUE = ['stat-value', 'kpi-value', 'rp-kpi-value', 'bo-kpi-value'];
const TINT = /(^|[\s'"{,])(pos|ok|good|income|success|warn|warning)(?=[\s'":,}]|$)/;
test('V26 · las cifras de KPI no van en verde ni en naranja', () => {
  const bad = [];
  for (const n of elements()) {
    if (!VALUE.some(c => has(n, c))) continue;
    for (const e of [n, ...walk(n)]) {
      if (e.tag === '#text' || e.lintAllow) continue;
      const cls = `${e.attrs.class || ''} ${e.attrs[':class'] || ''}`;
      const m = TINT.exec(cls);
      if (m) bad.push(`${at(e)}: «${m[2]}» en una cifra de KPI → color del texto (lo bueno va en el pie)`);
    }
  }
  for (const r of RULES) for (const s of r.sels) {
    if (!/(stat|kpi)-value/.test(s) || !r.decls.color) continue;
    if (/--(success|income|warning|warn)/.test(r.decls.color)) bad.push(`${where(r)}: color: ${r.decls.color} en una cifra de KPI`);
  }
  fail(bad, 'Cifras de KPI en verde o naranja');
});

/* ═════════════════════════ Estructura del CSS (§11) ═════════════════════════ */

// Un módulo ubica un componente compartido (ancho, márgenes, orden, posición) y lo tiñe por contexto, pero no le cambia
// tamaño ni forma: eso va en una variante de ui/components.css o ui/patterns.css (§11). Se mira el sujeto del selector,
// sin pseudoclases (.x:has(> .badge) no tiene como sujeto al badge).
const SHARED = ['btn', 'chip-btn', 'badge', 'input', 'select', 'field', 'card', 'tab', 'tabs', 'segmented', 'alert', 'tbl', 'av', 'client-mark', 'dialog', 'drawer', 'toolbar'];
const SHAPE = /^(height|min-height|max-height|padding(-[\w-]+)?|font|font-size|font-weight|line-height|border-radius|gap|row-gap|column-gap|letter-spacing|border-width)$/;
test('§11 · los módulos no redefinen tamaño ni forma de un componente compartido', () => {
  const bad = [];
  for (const r of RULES.filter(r => r.file.startsWith('ui/modules/'))) {
    const props = Object.keys(r.decls).filter(p => SHAPE.test(p));
    if (!props.length) continue;
    for (const s of r.sels) {
      const subj = subject(s).replace(/::?[\w-]+(\((?:[^()]|\([^()]*\))*\))?/g, '');
      const comp = SHARED.filter(c => new RegExp(`\\.${c}(?![\\w-])`).test(subj));
      if (comp.length) bad.push(`${where(r)}: .${comp[0]} con ${props.join(', ')} → variante compartida (.badge.xs, .input.sm, data-size…)`);
    }
  }
  assert.equal(bad.length, 0, 'Módulos que redefinen un componente compartido (docs/STYLE-GUIDE.md §11):\n' + bad.join('\n'));
});

// Las dos formas de KPI (.stat en las franjas, .kpi en las tarjetas de Inicio) comparten una sola anatomía en ui/patterns.css:
// la tipografía del rótulo, la cifra y el pie. Fuera de ahí nadie la vuelve a declarar (la tarjeta solo agrega lo suyo).
const KPI_PART = /\.(stat|kpi)-(label|value|foot)(?![\w-])/;
const KPI_TYPE = /^(font|font-size|font-weight|font-family|letter-spacing)$/;   // el color por estado lo cuida V26
test('§11 · rótulo, cifra y pie de KPI se definen una sola vez para .stat y .kpi', () => {
  const bad = [];
  for (const r of RULES.filter(r => r.file !== 'ui/patterns.css')) {
    const props = Object.keys(r.decls).filter(p => KPI_TYPE.test(p));
    if (!props.length) continue;
    for (const s of r.sels) if (KPI_PART.test(subject(s).replace(/::?[\w-]+(\((?:[^()]|\([^()]*\))*\))?/g, ''))) bad.push(`${where(r)}: ${props.join(', ')} → anatomía compartida en ui/patterns.css`);
  }
  const shared = new Set(RULES.filter(r => r.file === 'ui/patterns.css' && r.decls['font-size']).map(r => /^:is\(\.stat-(label|value|foot), \.kpi-\1\)$/.exec(r.sel)?.[1]).filter(Boolean));
  assert.equal(shared.size, 3, 'falta la anatomía compartida :is(.stat-label, .kpi-label), :is(.stat-value, .kpi-value) y :is(.stat-foot, .kpi-foot) en ui/patterns.css');
  assert.equal(bad.length, 0, 'Tipografía de KPI redefinida fuera de la anatomía compartida (docs/STYLE-GUIDE.md §11):\n' + bad.join('\n'));
});

// Medidas con nombre (§11): un tamaño de letra que está en la escala se escribe con su token (--fs-*), y los radios derivados
// de --radius, con el suyo (--radius-sm/md/xl, --card-radius, --radius-pill). Lo que queda fuera de la escala (em, tamaños de exhibición) sigue escrito.
const FS_SCALE = { '0.625rem': 'fs-3xs', '0.6875rem': 'fs-2xs', '0.75rem': 'fs-xs', '0.8125rem': 'fs-sm', '0.875rem': 'fs-md', '0.9375rem': 'fs-lg', '1rem': 'fs-xl', '1.125rem': 'fs-2xl', '1.25rem': 'fs-3xl', '10px': 'fs-3xs', '11px': 'fs-2xs', '12px': 'fs-xs', '13px': 'fs-sm', '14px': 'fs-md', '15px': 'fs-lg', '16px': 'fs-xl', '18px': 'fs-2xl', '20px': 'fs-3xl' };
const RADIUS_TOKEN = [[/calc\(var\(--radius\) \+ 2px\)/, 'card-radius'], [/calc\(var\(--radius\) - 2px\)|^0\.5rem$|^8px$/, 'radius-md'], [/calc\(var\(--radius\) - 4px\)|^6px$/, 'radius-sm'], [/calc\(var\(--radius\) \+ 4px\)/, 'radius-xl'], [/^999px$/, 'radius-pill']];
// !important solo donde una regla tiene que ganarle a todo: ocultar ([x-cloak], .hide-sm/.hide-md), el modo de impresión,
// «menos movimiento», el cambio de tema, el cursor mientras se arrastra y los 16 px que evitan el zoom de iOS.
// Contra otra regla nuestra se gana con especificidad o con una variable (--drawer-w, --h-c); Basecoat va en @layer y ya pierde.
const IMPORTANT_OK = r => /@media print|prefers-reduced-motion/.test(r.media)
  || /\[x-cloak\]|\.hide-(sm|md)\b|gf-printing|\.theme-switching|is-dragging|is-resizing|::view-transition/.test(r.sel)
  || (/pointer: coarse/.test(r.media) && Object.entries(r.decls).every(([k, v]) => !/!important/.test(v) || k === 'font-size'));
test('§11 · !important solo en las reglas que tienen que ganarle a todo', () => {
  const bad = RULES.filter(r => Object.values(r.decls).some(v => /!important/.test(v)) && !IMPORTANT_OK(r))
    .map(r => `${where(r)} ${r.media}: ${Object.entries(r.decls).filter(([, v]) => /!important/.test(v)).map(([k]) => k).join(', ')}`);
  assert.equal(bad.length, 0, '!important para ganar una pelea de especificidad (docs/STYLE-GUIDE.md §11): usá un selector más específico o una variable:\n' + bad.join('\n'));
});

// En el teléfono hay una barra de accesos fija abajo (.app-tabbar, shell.css): lo que va fijo o pegado al borde inferior
// (la barra de guardado, el «¿Terminada?» de Tareas) se sube var(--tabbar-h); si no, queda tapado.
test('V27 · en el teléfono, lo fijo o pegado abajo deja lugar a la barra de accesos (var(--tabbar-h))', () => {
  const APP = RULES.filter(r => !/ui\/(admin|portal|legal)\.css$/.test(r.file) && !/print/.test(r.media));
  const pinned = new Set(APP.filter(r => /^(fixed|sticky)$/.test(noImp(r.decls.position || '').trim())).flatMap(r => r.sels)
    .filter(sel => !/::|\.app-tabbar|card-ghost|\.topbar|\.st-index|thead|th\b|\.sidebar/.test(sel)));
  const bad = [];
  for (const sel of pinned) {
    const rules = APP.filter(r => r.sels.includes(sel) && r.decls.bottom && noImp(r.decls.bottom).trim() !== 'auto');
    if (!rules.length) continue;
    // mandan las del teléfono (@media max-width); si no hay, la regla base
    const mobile = rules.filter(r => /max-width/.test(r.media) && !/min-width/.test(r.media));
    for (const r of mobile.length ? mobile : rules.filter(r => !r.media))
      if (!/--tabbar-h/.test(r.decls.bottom)) bad.push(`${where(r)} ${r.media}: bottom: ${r.decls.bottom}`);
  }
  assert.equal(bad.length, 0, 'Queda tapado por la barra de accesos del teléfono: sumale var(--tabbar-h) al bottom:\n' + bad.join('\n'));
});

test('§11 · tamaños de letra y radios con su token', () => {
  const bad = [];
  for (const r of RULES.filter(r => r.file !== 'ui/tokens.css')) {
    const fs = r.decls['font-size'] && noImp(r.decls['font-size']).trim();
    if (FS_SCALE[fs]) bad.push(`${where(r)}: font-size: ${fs} → var(--${FS_SCALE[fs]})`);
    const br = r.decls['border-radius'] && noImp(r.decls['border-radius']).trim();
    const hit = br && RADIUS_TOKEN.find(([re]) => re.test(br));
    if (hit) bad.push(`${where(r)}: border-radius: ${br} → var(--${hit[1]})`);
  }
  // Fuera de la escala solo lo que se exhibe o se imprime: títulos grandes (.lg h1, .st-ed-title, .st-font-sample), los comprobantes
  // impresos (.ps-*, .pps-*), el texto de los gráficos SVG (.viz-*), la letra del avatar mínimo (.av.xxs) y @media print.
  const DISPLAY = /\.lg h1|\.st-ed-title|\.st-font-sample|\.p?ps-|\.viz-|\.av\.xxs/;
  for (const r of RULES.filter(r => r.file !== 'ui/tokens.css' && !/print/.test(r.media) && !DISPLAY.test(r.sel))) {
    const fs = r.decls['font-size'] && noImp(r.decls['font-size']).trim();
    if (fs && /^[\d.]+(rem|px)$/.test(fs) && !FS_SCALE[fs]) bad.push(`${where(r)}: font-size: ${fs} fuera de la escala → el --fs-* más cercano`);
  }
  // Espaciado: gap, padding y margin con un valor de la escala van con su --space-N (N = px)
  const SPACE = { '0.125rem': 2, '0.25rem': 4, '0.375rem': 6, '0.5rem': 8, '0.625rem': 10, '0.75rem': 12, '0.875rem': 14, '1rem': 16, '1.25rem': 20, '1.5rem': 24, '2rem': 32, '2.5rem': 40, '3rem': 48 };
  for (const r of RULES.filter(r => r.file !== 'ui/tokens.css'))
    for (const [k, v] of Object.entries(r.decls)) {
      if (!/^((row-|column-)?gap|padding|margin)(-|$)/.test(k)) continue;
      for (const [, x] of noImp(v).matchAll(/(?<![\w.(-])(\d*\.?\d+rem)\b/g)) if (SPACE[x]) bad.push(`${where(r)}: ${k}: ${x} → var(--space-${SPACE[x]})`);
    }
  assert.equal(bad.length, 0, 'Medidas escritas a mano que ya tienen token (docs/STYLE-GUIDE.md §11):\n' + bad.join('\n'));
});
