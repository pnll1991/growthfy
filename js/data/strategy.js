// Reglas puras de la estrategia de cliente (docs/DATA-MODEL.md → «Estrategia de cliente»). La base (save_strategy) valida lo mismo.
// los mismos valores que content_item.channel / content_item.format (docs/DATA-MODEL.md)
export const CHANNELS = ['instagram', 'facebook', 'tiktok', 'linkedin', 'x', 'youtube', 'blog', 'email', 'ads', 'other'];
export const FORMATS = ['post', 'carousel', 'reel', 'story', 'video', 'article', 'newsletter', 'ad', 'other'];
export const STRATEGY_TEXT_FIELDS = ['summary', 'objectives', 'audience', 'value_proposition', 'tone_of_voice', 'visual_style', 'dos', 'donts', 'hashtags', 'notes'];
export const STRATEGY_LIST_FIELDS = ['brand_colors', 'typography', 'assets', 'content_pillars', 'channels', 'competitors'];
export const LIMITS = { text: 8000, brand_colors: 12, typography: 6, assets: 20, content_pillars: 8, channels: 10, competitors: 12 };
export const SECTIONS = [
  { key: 'summary', label: 'El negocio' }, { key: 'objectives', label: 'Objetivos y KPIs' }, { key: 'audience', label: 'Público objetivo' },
  { key: 'value_proposition', label: 'Propuesta de valor y mensajes' }, { key: 'tone_of_voice', label: 'Tono de voz' }, { key: 'visual_style', label: 'Estilo visual' },
  { key: 'brand_colors', label: 'Colores' }, { key: 'brand_assets', label: 'Tipografías y archivos de marca' }, { key: 'content_pillars', label: 'Pilares de contenido' },
  { key: 'channels', label: 'Canales y frecuencia' },
];
export const emptyStrategy = client_id => ({
  client_id, status: 'draft', approved_at: null, approved_by_name: null, ...Object.fromEntries(STRATEGY_TEXT_FIELDS.map(k => [k, null])),
  ...Object.fromEntries(STRATEGY_LIST_FIELDS.map(k => [k, []])), source_url: null, locale_variant: 'es-AR',
  version: 0, updated_by: null, updated_at: null, share_in_portal: true,
});
const has = v => (Array.isArray(v) ? v.length > 0 : !!String(v ?? '').trim());
/** % de secciones con contenido (10 secciones). */
export function strategyCompleteness(s) {
  if (!s) return 0;
  const done = SECTIONS.filter(({ key }) => (key === 'brand_assets' ? has(s.typography) || has(s.assets) : has(s[key]))).length;
  return Math.round((done / SECTIONS.length) * 100);
}
export const missingSections = s => SECTIONS.filter(({ key }) => !(key === 'brand_assets' ? has(s?.typography) || has(s?.assets) : has(s?.[key]))).map(x => x.label);
export const validHex = v => /^#[0-9a-f]{6}$/i.test(String(v || ''));
export const httpsUrl = v => { try { return new URL(v).protocol === 'https:'; } catch { return false; } };
/** Valida los campos de save_strategy. Devuelve '' o el mensaje (los mismos que la base). */
export function strategyError(f) {
  for (const k of STRATEGY_TEXT_FIELDS) if (f[k] != null && String(f[k]).length > LIMITS.text) return `El texto de «${k}» es demasiado largo (máximo ${LIMITS.text} caracteres).`;
  if (f.source_url && !httpsUrl(f.source_url)) return 'El link del sitio web tiene que empezar con https://';
  if (f.locale_variant && !/^[a-z]{2}(-[A-Za-z0-9]{2,4})?$/.test(String(f.locale_variant).trim())) return 'La variante regional no es válida.';
  for (const k of STRATEGY_LIST_FIELDS) if (f[k] != null && (!Array.isArray(f[k]) || f[k].length > LIMITS[k])) return `Hay demasiados elementos en «${k}» (máximo ${LIMITS[k]}).`;
  for (const c of f.brand_colors || []) { if (!String(c.name || '').trim()) return 'Cada color necesita un nombre.'; if (!validHex(c.hex)) return `El color «${c.name}» tiene que ser un hex como #15803D.`; }
  for (const t of f.typography || []) { if (!String(t.name || '').trim()) return 'Cada tipografía necesita un nombre.'; if (t.url && !httpsUrl(t.url)) return `El link de «${t.name}» tiene que empezar con https://`; }
  for (const a of f.assets || []) { if (!String(a.label || '').trim() || !httpsUrl(a.url)) return 'Cada archivo de marca necesita un nombre y un link https://'; }
  for (const c of f.competitors || []) { if (!String(c.name || '').trim()) return 'Cada referente necesita un nombre.'; if (c.url && !httpsUrl(c.url)) return `El link de «${c.name}» tiene que empezar con https://`; }
  const share = (f.content_pillars || []).reduce((a, p) => a + (Number(p.share_pct) || 0), 0);
  if ((f.content_pillars || []).some(p => !String(p.name || '').trim())) return 'Cada pilar necesita un nombre.';
  if (share > 100) return `Los pilares suman ${share} %: no pueden pasar de 100 %.`;
  for (const ch of f.channels || []) {
    if (!ch.channel) return 'Elegí el canal de cada fila.';
    if (!CHANNELS.includes(ch.channel)) return `El canal «${ch.channel}» no es válido.`;
    for (const fm of ch.formats || []) if (!FORMATS.includes(fm)) return `El formato «${fm}» no es válido.`;
    if (ch.frequency_per_week != null && ch.frequency_per_week !== '' && !(Number(ch.frequency_per_week) >= 0 && Number(ch.frequency_per_week) <= 100)) return `La frecuencia de «${ch.channel}» tiene que ser un número de 0 a 100 por semana.`;
  }
  return '';
}
/** Texto «una idea por línea» → lista. */
export const lines = t => String(t || '').split('\n').map(s => s.replace(/^[-•]\s*/, '').trim()).filter(Boolean);

// ---- Agregados (Fase 3a, módulo Estrategia): ayudantes puros compartidos por Estrategia, Contenidos («Guía de marca») y el portal.
/** Secciones que además se editan (no cuentan para la completitud). */
export const EXTRA_SECTIONS = [
  { key: 'dos_donts', label: 'Qué sí y qué no' }, { key: 'competitors', label: 'Competencia y referentes' },
  { key: 'hashtags', label: 'Hashtags' }, { key: 'notes', label: 'Notas internas' },
];
/** Campos de cada sección (para validar y comparar por sección). */
export const SECTION_FIELDS = {
  summary: ['summary'], objectives: ['objectives'], audience: ['audience'], value_proposition: ['value_proposition'], tone_of_voice: ['tone_of_voice'],
  visual_style: ['visual_style'], brand_colors: ['brand_colors'], brand_assets: ['typography', 'assets'], content_pillars: ['content_pillars'], channels: ['channels'],
  dos_donts: ['dos', 'donts'], competitors: ['competitors'], hashtags: ['hashtags'], notes: ['notes'],
};
const norm = v => (Array.isArray(v) ? JSON.stringify(v) : String(v ?? '').trim());
/** Etiquetas de las secciones cuyo contenido cambió entre dos versiones (`a` y `b` son filas o snapshots). */
export function changedSections(a, b) {
  return [...SECTIONS, ...EXTRA_SECTIONS].filter(({ key }) => SECTION_FIELDS[key].some(f => norm(a?.[f] ?? (STRATEGY_LIST_FIELDS.includes(f) ? [] : null)) !== norm(b?.[f] ?? (STRATEGY_LIST_FIELDS.includes(f) ? [] : null))))
    .map(x => x.label);
}
/** Luminancia relativa de un hex #RRGGBB (WCAG 2.x). */
export function luminance(hex) {
  const n = String(hex || '').replace('#', '');
  const [r, g, b] = [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** Contraste WCAG entre dos colores (1 a 21). */
export function contrastRatio(a, b) {
  if (!validHex(a) || !validHex(b)) return null;
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}
/** Texto legible sobre un color: blanco o casi negro, el que más contraste tenga. */
export const inkOn = hex => (!validHex(hex) ? '#111111' : contrastRatio(hex, '#FFFFFF') >= contrastRatio(hex, '#111111') ? '#FFFFFF' : '#111111');
/** Nivel WCAG de un contraste para texto normal: 'AAA' (≥ 7), 'AA' (≥ 4,5), 'AA grande' (≥ 3) o ''. */
export const wcagLevel = r => (r == null ? '' : r >= 7 ? 'AAA' : r >= 4.5 ? 'AA' : r >= 3 ? 'AA grande' : '');
/**
 * Resumen de la estrategia para producir una pieza («Guía de marca» de Contenidos). null si no hay estrategia.
 * Solo lo que se usa al escribir o diseñar: tono, colores, tipografías, pilares, qué sí / qué no y hashtags.
 */
export function brandGuide(s) {
  if (!s) return null;
  const colors = (s.brand_colors || []).filter(c => validHex(c.hex)).map(c => ({ name: c.name || '', hex: c.hex.toUpperCase(), usage: c.usage || '', ink: inkOn(c.hex) }));
  const fonts = (s.typography || []).filter(t => String(t.name || '').trim()).map(t => ({ name: t.name.trim(), usage: t.usage || '' }));
  const pillars = (s.content_pillars || []).filter(p => String(p.name || '').trim()).map(p => ({ name: p.name.trim(), description: p.description || '', share_pct: Number(p.share_pct) || 0 }));
  const g = { client_id: s.client_id, status: s.status, version: s.version, completeness: strategyCompleteness(s), tone: String(s.tone_of_voice || '').trim(),
    visual: String(s.visual_style || '').trim(), colors, fonts, pillars, dos: lines(s.dos), donts: lines(s.donts), hashtags: String(s.hashtags || '').trim() };
  g.empty = !g.tone && !g.visual && !colors.length && !fonts.length && !pillars.length && !g.dos.length && !g.donts.length && !g.hashtags;
  return g;
}
