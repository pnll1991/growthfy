// Capa pura del Estudio Creativo IA (Fase 1, docs/DATA-MODEL.md → «Estudio Creativo IA»).
// Sin DOM ni red: testeable directo con `node --test` y compartida entre Estrategia y Contenidos.
import { CHANNELS, FORMATS, brandGuide } from './strategy.js';

export const LOCALE_VARIANTS = [
  { code: 'es-AR', label: 'Español (Argentina · voseo)' },
  { code: 'es-MX', label: 'Español (México)' },
  { code: 'es-CO', label: 'Español (Colombia)' },
  { code: 'es-ES', label: 'Español (España)' },
  { code: 'es-419', label: 'Español neutro (Latam)' },
  { code: 'en-US', label: 'Inglés (EE. UU.)' },
  { code: 'pt-BR', label: 'Portugués (Brasil)' },
];

export const IDEA_ANGLES = [
  { key: 'auto', label: 'Automático' },
  { key: 'practical_guide', label: 'Guía práctica' },
  { key: 'contrarian', label: 'Contrarian / Mito' },
  { key: 'storytelling', label: 'Historia real' },
  { key: 'comparison', label: 'Comparativa' },
  { key: 'listicle', label: 'Lista accionable' },
  { key: 'case_study', label: 'Caso de éxito' },
];

export const SOURCE_KINDS = [
  { key: 'free', label: 'Idea libre' },
  { key: 'url', label: 'Link de noticia' },
  { key: 'product', label: 'Desde producto' },
  { key: 'headline', label: 'Titular sugerido' },
];

/** Los 7 formatos de repurposing mapeados a los enums exactos de content_item (docs/DATA-MODEL.md). */
export const OUTPUT_FORMATS = [
  { key: 'x_thread', label: 'Hilo en X', short: 'Hilo X', channel: 'x', format: 'post', description: 'Secuencia de posteos cortos para abrir conversación.' },
  { key: 'carousel', label: 'Carrusel', short: 'Carrusel', channel: 'instagram', format: 'carousel', description: 'Copy principal + láminas editables paso a paso.' },
  { key: 'image_post', label: 'Post con imagen', short: 'Post imagen', channel: 'instagram', format: 'post', description: 'Pieza visual directa con nota creativa para diseño.' },
  { key: 'text_post', label: 'Post de texto', short: 'Post texto', channel: 'linkedin', format: 'post', description: 'Publicación editorial pensada para lectura rápida.' },
  { key: 'video_script', label: 'Guion de video', short: 'Guion video', channel: 'tiktok', format: 'reel', description: 'Gancho de 3 segundos + escenas habladas y visuales.' },
  { key: 'blog_article', label: 'Artículo SEO / GEO', short: 'Artículo', channel: 'blog', format: 'article', description: 'Nota estructurada con meta descripción y palabras clave.' },
  { key: 'newsletter', label: 'Newsletter', short: 'Newsletter', channel: 'email', format: 'newsletter', description: 'Asunto, texto de vista previa y cuerpo listo para enviar.' },
];

export const FORMAT_BY_KEY = Object.fromEntries(OUTPUT_FORMATS.map(f => [f.key, f]));
export const ANGLE_LABEL = Object.fromEntries(IDEA_ANGLES.map(a => [a.key, a.label]));
export const LOCALE_LABEL = Object.fromEntries(LOCALE_VARIANTS.map(l => [l.code, l.label]));
export const SOURCE_LABEL = Object.fromEntries(SOURCE_KINDS.map(s => [s.key, s.label]));

const txt = v => String(v ?? '').trim();

// ---------------------------------------------------------------- Validación anti-SSRF (URLs públicas https://)
function isPrivateIpv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return a >= 224;
}

function isPrivateIpv6(ip) {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!s || s === '::1' || s === '::') return true;
  if (s.startsWith('fc') || s.startsWith('fd') || /^fe[89ab][0-9a-f]?:/i.test(s) || s.startsWith('ff')) return true;
  if (s.startsWith('100:') || s.startsWith('2001:db8:')) return true;
  if (s.startsWith('::ffff:') || /^(?:0{1,4}:){5}ffff:/i.test(s)) return true;
  return false;
}

/** Valida que una URL sea pública, https:// y sin hosts locales o IPs privadas. */
export function isSafePublicUrl(raw) {
  const s = txt(raw);
  if (!s || s.length > 1000) return false;
  let u;
  try { u = new URL(s); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.arpa')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return !isPrivateIpv4(h);
  if (h.includes(':')) return !isPrivateIpv6(h);
  return h.includes('.');
}

// ---------------------------------------------------------------- Validadores de entidades
export function productError(p) {
  if (!p || typeof p !== 'object') return 'Los datos del producto no son válidos.';
  const name = txt(p.name);
  if (!name || name.length > 160) return 'Escribí el nombre del producto o servicio (hasta 160 caracteres).';
  if (txt(p.url) && !isSafePublicUrl(p.url)) return 'El link del producto tiene que ser una URL pública con https://.';
  if (txt(p.image_url) && !isSafePublicUrl(p.image_url)) return 'El link de la imagen tiene que empezar con https://.';
  if (String(p.summary || '').length > 2000) return 'La descripción del producto es demasiado larga (máximo 2000 caracteres).';
  if (String(p.price_text || '').length > 80) return 'El precio de referencia puede tener hasta 80 caracteres.';
  if (p.highlights != null && (!Array.isArray(p.highlights) || p.highlights.length > 12)) return 'Podés cargar hasta 12 beneficios clave.';
  return '';
}

export function audienceError(a) {
  if (!a || typeof a !== 'object') return 'Los datos del público no son válidos.';
  const name = txt(a.name);
  if (!name || name.length > 160) return 'Escribí el nombre del público (hasta 160 caracteres).';
  if (String(a.description || '').length > 2000) return 'La descripción del público es demasiado larga (máximo 2000 caracteres).';
  for (const [k, label] of [['pain_points', 'dolores'], ['desired_outcomes', 'escenarios deseados'], ['objections', 'objeciones']]) {
    if (a[k] != null && (!Array.isArray(a[k]) || a[k].length > 15)) return `Podés cargar hasta 15 ${label}.`;
  }
  return '';
}

export function ideaError(i) {
  if (!i || typeof i !== 'object') return 'Los datos de la idea no son válidos.';
  if (!txt(i.client_id)) return 'Elegí el cliente.';
  const kind = txt(i.source_kind || 'free');
  if (!SOURCE_LABEL[kind]) return 'Elegí un origen válido para la idea.';
  if (kind === 'url' && !isSafePublicUrl(i.source_url)) return 'Pegá una URL pública válida con https:// para leer la noticia.';
  if (kind !== 'url' && txt(i.source_url) && !isSafePublicUrl(i.source_url)) return 'La URL de referencia tiene que ser pública y empezar con https://.';
  const title = txt(i.title);
  if (!title || title.length > 240) return 'Escribí un título o idea (hasta 240 caracteres).';
  if (String(i.brief || '').length > 4000) return 'El contexto es demasiado largo (máximo 4000 caracteres).';
  return '';
}

// ---------------------------------------------------------------- Contexto y resúmenes
export function summarizeAudience(a) {
  if (!a) return '';
  const pains = (a.pain_points || []).filter(Boolean);
  const desires = (a.desired_outcomes || []).filter(Boolean);
  const objs = (a.objections || []).filter(Boolean);
  const bits = [];
  if (pains.length) bits.push(`${pains.length} ${pains.length === 1 ? 'dolor' : 'dolores'}`);
  if (desires.length) bits.push(`${desires.length} ${desires.length === 1 ? 'deseo' : 'deseos'}`);
  if (objs.length) bits.push(`${objs.length} ${objs.length === 1 ? 'objeción' : 'objeciones'}`);
  return [txt(a.name), bits.join(' · ')].filter(Boolean).join(' — ');
}

export function buildBrandContext(strategy, product = null, audience = null) {
  const guide = brandGuide(strategy);
  return {
    locale: strategy?.locale_variant || 'es-AR',
    summary: txt(strategy?.summary),
    value_proposition: txt(strategy?.value_proposition),
    tone: guide?.tone || '',
    visual: guide?.visual || '',
    colors: guide?.colors || [],
    pillars: guide?.pillars || [],
    dos: guide?.dos || [],
    donts: guide?.donts || [],
    hashtags: guide?.hashtags || '',
    product: product ? {
      id: product.id, name: txt(product.name), summary: txt(product.summary),
      price_text: txt(product.price_text), highlights: (product.highlights || []).filter(Boolean),
    } : null,
    audience: audience ? {
      id: audience.id, name: txt(audience.name), description: txt(audience.description),
      pain_points: (audience.pain_points || []).filter(Boolean),
      desired_outcomes: (audience.desired_outcomes || []).filter(Boolean),
      objections: (audience.objections || []).filter(Boolean),
    } : null,
  };
}

// ---------------------------------------------------------------- Conversión de formato → content_item
function buildCopyForFormat(formatKey, out) {
  if (!out || typeof out !== 'object') return '';
  if (formatKey === 'x_thread') {
    const tweets = Array.isArray(out.tweets) ? out.tweets.map(txt).filter(Boolean) : [];
    if (tweets.length) return tweets.map((t, i) => `${i + 1}/${tweets.length} ${t}`).join('\n\n');
    return txt(out.copy);
  }
  if (formatKey === 'carousel') {
    const slides = Array.isArray(out.slides) ? out.slides : [];
    const slidesTxt = slides.map((s, i) =>
      `Lámina ${i + 1}: ${txt(s.headline)}${txt(s.body) ? '\n' + txt(s.body) : ''}${txt(s.visual_note) ? `\n[Visual: ${txt(s.visual_note)}]` : ''}`
    ).join('\n\n');
    return [txt(out.copy), slidesTxt ? '---\n' + slidesTxt : ''].filter(Boolean).join('\n\n');
  }
  if (formatKey === 'image_post') {
    return [txt(out.copy), txt(out.visual_note) ? `[Nota visual: ${txt(out.visual_note)}]` : ''].filter(Boolean).join('\n\n');
  }
  if (formatKey === 'video_script') {
    const scenes = Array.isArray(out.scenes) ? out.scenes : [];
    const scTxt = scenes.map(s => `[${txt(s.beat) || 'Escena'}] Hablado: ${txt(s.spoken)}${txt(s.visual) ? ` | Visual: ${txt(s.visual)}` : ''}`).join('\n');
    return [
      txt(out.hook) ? `Gancho (0-3s): ${txt(out.hook)}` : '',
      scTxt,
      txt(out.copy) ? `Caption:\n${txt(out.copy)}` : '',
    ].filter(Boolean).join('\n\n');
  }
  if (formatKey === 'blog_article') {
    const kw = Array.isArray(out.keywords) && out.keywords.length ? `Palabras clave: ${out.keywords.join(', ')}` : '';
    return [
      txt(out.meta_description) ? `Meta descripción: ${txt(out.meta_description)}` : '',
      kw,
      txt(out.copy),
    ].filter(Boolean).join('\n\n');
  }
  if (formatKey === 'newsletter') {
    return [
      txt(out.subject) ? `Asunto: ${txt(out.subject)}` : '',
      txt(out.preview_text) ? `Vista previa: ${txt(out.preview_text)}` : '',
      txt(out.copy),
    ].filter(Boolean).join('\n\n');
  }
  return txt(out.copy);
}

/**
 * Convierte uno de los 7 formatos de `content_idea.outputs` en un payload limpio listo para insertar en `content_item`.
 * Respeta los enums de `content_item` (channel, format) y los topes de largo (title <= 200, copy <= 10000).
 */
export function formatOutputToContentItem(idea, formatKey, { client_id, publish_on = null, status = 'idea' } = {}) {
  const meta = FORMAT_BY_KEY[formatKey];
  if (!meta) throw new Error(`Formato desconocido: ${formatKey}`);
  const out = idea?.outputs?.[formatKey];
  if (!out) throw new Error(`La idea no tiene contenido generado para «${meta.label}».`);
  const channel = CHANNELS.includes(out.channel) ? out.channel : meta.channel;
  const format = FORMATS.includes(out.format) ? out.format : meta.format;
  const rawTitle = txt(out.title) || `${txt(idea?.title) || 'Idea'} · ${meta.short}`;
  const title = rawTitle.slice(0, 200);
  const copy = buildCopyForFormat(formatKey, out).slice(0, 10000) || null;
  return {
    client_id: client_id || idea?.client_id || '',
    title,
    channel,
    format,
    publish_on: publish_on || null,
    status: ['idea', 'in_progress'].includes(status) ? status : 'idea',
    copy,
  };
}

// ---------------------------------------------------------------- Simuladores realistas para modo demo (?demo)
export function simulateBrandResearch(client, url) {
  const name = client?.name || 'La marca';
  const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'sitio-web.com'; } })();
  const ind = client?.industry || 'servicios digitales';
  return {
    source_url: url,
    summary: `${name} (${host}) opera en el rubro ${ind} con foco en atención directa, propuesta clara y conversión digital sin fricciones.`,
    value_proposition: `Resolver el problema principal del cliente en menos tiempo, con transparencia en precios y acompañamiento real de ${name}.`,
    tone_of_voice: `Cercano, concreto y confiable en español rioplatense (voseo). Frases cortas, cero humo corporativo.\nEjemplo: «En ${name} te mostramos el paso a paso sin letra chica.»`,
    visual_style: 'Fotografía real del producto y del equipo con luz natural, tipografía legible y alto contraste para lectura rápida en el teléfono.',
    locale_variant: 'es-AR',
    brand_colors: [
      { name: 'Principal marca', hex: '#15803D', usage: 'botones y acentos' },
      { name: 'Tinta oscura', hex: '#18181B', usage: 'títulos y texto' },
      { name: 'Fondo cálido', hex: '#F4F4F5', usage: 'fondos y tarjetas' },
    ],
    typography: [
      { name: 'Plus Jakarta Sans', usage: 'títulos', url: 'https://fonts.google.com/specimen/Plus+Jakarta+Sans' },
      { name: 'Inter', usage: 'textos', url: 'https://fonts.google.com/specimen/Inter' },
    ],
    dos: '- Mostrar casos reales y resultados concretos\n- Explicar precios y pasos con claridad\n- Cerrar siempre con un llamado a la acción simple',
    donts: '- Usar fotos de stock genéricas\n- Prometer resultados mágicos o irreales\n- Escribir párrafos largos sin subtítulos',
    hashtags: `#${name.replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ]/g, '')} #MarketingReal #ClientesFelices`,
    content_pillars: [
      { name: 'Producto en acción', description: 'Demostraciones, usos y diferenciales concretos', share_pct: 40 },
      { name: 'Educación práctica', description: 'Guías cortas que resuelven dudas frecuentes', share_pct: 30 },
      { name: 'Prueba social', description: 'Historias de clientes y detrás de escena', share_pct: 20 },
      { name: 'Ofertas y novedades', description: 'Promos de temporada y lanzamientos', share_pct: 10 },
    ],
    products: [
      { name: `Pack principal de ${name}`, summary: `La oferta insignia de ${name} pensada para clientes que buscan resultados rápidos.`, price_text: 'Consultar plan', highlights: ['Entrega ágil', 'Soporte directo', 'Calidad garantizada'] },
      { name: `Experiencia inicial ${name}`, summary: 'Puerta de entrada ideal para probar el servicio sin compromiso largo.', price_text: 'Desde primer pedido', highlights: ['Sin fricción', 'Onboarding guiado'] },
    ],
    audiences: [
      {
        name: `Compradores frecuentes de ${ind}`,
        description: `Personas que ya conocen el rubro y buscan una opción más confiable y rápida que su alternativa actual.`,
        pain_points: ['Demoras en la respuesta y poca claridad en los tiempos', 'Calidad irregular según el día o el canal', 'Falta de información transparente antes de comprar'],
        desired_outcomes: ['Resolver su compra en minutos desde el teléfono', 'Recibir siempre el mismo nivel de calidad', 'Sentir que hay un equipo real detrás'],
        objections: ['«¿De verdad cumplen con lo que prometen?»', '«No quiero perder tiempo probando otra opción»', '«¿El precio justifica el cambio?»'],
      },
      {
        name: 'Nuevos clientes por recomendación',
        description: 'Personas que llegan por redes o boca en boca y necesitan confianza rápida para dar el primer paso.',
        pain_points: ['No saber qué producto elegir al principio', 'Miedo a equivocarse con el primer pedido', 'Procesos de compra complicados'],
        desired_outcomes: ['Una recomendación clara para empezar', 'Atención cálida por WhatsApp o redes', 'Una primera experiencia memorable'],
        objections: ['«¿Cuál me conviene si es mi primera vez?»', '«¿Tienen cambio o garantía?»'],
      },
    ],
  };
}

export function simulateProductAudiences(client, product) {
  const cname = client?.name || 'la marca';
  const pname = product?.name || 'este producto';
  return [
    {
      name: `Decisores prácticos para ${pname}`,
      description: `Buscan resolver su necesidad puntual con ${pname} sin perder horas comparando opciones.`,
      pain_points: [`Dudan si ${pname} se adapta a su rutina real`, 'Malas experiencias previas con opciones baratas', 'Falta de tiempos claros de entrega'],
      desired_outcomes: [`Aprovechar ${pname} desde el primer día`, 'Ahorrar tiempo y evitar idas y vueltas', `Confiar en el respaldo de ${cname}`],
      objections: ['«¿Es realmente distinto a lo que ya probé?»', '«¿Qué pasa si no me convence?»'],
    },
    {
      name: `Regaladores y ocasiones especiales (${pname})`,
      description: `Compran ${pname} para quedar bien con alguien o resolver una fecha puntual.`,
      pain_points: ['Miedo a llegar tarde con el pedido', 'No saber cómo viene presentado', 'Incertidumbre sobre stock disponible'],
      desired_outcomes: ['Quedar excelente con un detalle cuidado', 'Confirmar disponibilidad al instante', 'Entrega puntual sin sorpresas'],
      objections: ['«¿Llega a tiempo para el fin de semana?»', '«¿Se puede personalizar?»'],
    },
    {
      name: `Clientes recurrentes de ${cname}`,
      description: `Ya confían en ${cname} y están listos para sumar ${pname} a su compra habitual.`,
      pain_points: ['Caer siempre en la misma compra por costumbre', 'No enterarse de novedades o packs convenientes'],
      desired_outcomes: [`Descubrir cómo combinar ${pname} con lo que ya usan`, 'Acceder a beneficios por fidelidad'],
      objections: ['«¿Vale la pena sumarlo ahora?»', '«¿Tiene algún combo o ventaja?»'],
    },
  ];
}

export function simulateHeadlines(client, { topic, product = null, count = 25 } = {}) {
  const brand = client?.name || 'tu marca';
  const focus = product ? `${product.name} (${brand})` : brand;
  const t = txt(topic) || `novedades de ${focus}`;
  const templates = [
    ['practical_guide', 'carousel', `Guía rápida: cómo aprovechar ${t} en 5 pasos simples`],
    ['contrarian', 'x_thread', `Lo que nadie te dice sobre ${t} (y por qué cambia todo)`],
    ['storytelling', 'text_post', `Cómo en ${brand} cambiamos nuestra forma de encarar ${t}`],
    ['listicle', 'carousel', `7 errores comunes con ${t} que te hacen perder tiempo`],
    ['case_study', 'video_script', `Antes y después real: qué pasó cuando aplicamos ${t}`],
    ['comparison', 'carousel', `${t}: hacerlo a ojo vs. hacerlo con el método de ${brand}`],
    ['practical_guide', 'newsletter', `El checklist definitivo para empezar hoy con ${t}`],
    ['contrarian', 'image_post', `Dejá de complicar ${t}: la regla simple que sí funciona`],
    ['storytelling', 'video_script', `30 segundos detrás de escena: así trabajamos ${t} en ${brand}`],
    ['listicle', 'x_thread', `5 señales de que necesitás repensar ${t} este mes`],
    ['practical_guide', 'blog_article', `Todo lo que tenés que saber sobre ${t} antes de decidir`],
    ['case_study', 'text_post', `El detalle chico en ${t} que duplicó las consultas de nuestros clientes`],
    ['comparison', 'image_post', `Mitos vs. realidad sobre ${t} (con ejemplos de ${focus})`],
    ['listicle', 'video_script', `3 cosas que revisarías en 1 minuto si hoy arrancás con ${t}`],
    ['contrarian', 'text_post', `Por qué lo más caro en ${t} suele ser no tomar una decisión`],
    ['practical_guide', 'carousel', `Paso a paso: cómo elegir bien en ${t} sin ser especialista`],
    ['storytelling', 'newsletter', `La pregunta que más nos hacen sobre ${t} (y nuestra respuesta honesta)`],
    ['case_study', 'carousel', `Caso real en ${brand}: cómo resolvimos ${t} en una semana`],
    ['listicle', 'blog_article', `Las 10 preguntas frecuentes sobre ${t}, respondidas sin vueltas`],
    ['comparison', 'x_thread', `Opción rápida vs. opción pensada en ${t}: cuál conviene según tu caso`],
    ['practical_guide', 'image_post', `Guardá este post: resumen visual de ${t} por ${brand}`],
    ['contrarian', 'video_script', `El consejo popular sobre ${t} que conviene ignorar`],
    ['storytelling', 'carousel', `Lo que aprendimos después de cientos de clientes buscando ${t}`],
    ['listicle', 'newsletter', `4 ideas concretas para mejorar ${t} esta misma semana`],
    ['case_study', 'blog_article', `Resultados medibles: cómo ${focus} transforma ${t}`],
  ];
  return templates.slice(0, Math.max(5, Math.min(25, count))).map(([angle, recommended_format, title], idx) => ({
    id: `hl-${idx + 1}`,
    title,
    brief: `Desarrollar desde la mirada de ${focus} con foco en «${t}», tono cercano y un cierre accionable.`,
    angle,
    recommended_format,
  }));
}

export function simulateRepurpose(client, strategy, { title, brief = '', angle = 'auto', product = null, audience = null, source_url = null } = {}) {
  const brand = client?.name || 'La marca';
  const audName = audience?.name || 'tu público ideal';
  const pain = audience?.pain_points?.[0] || 'perder tiempo con soluciones a medias';
  const desire = audience?.desired_outcomes?.[0] || 'lograr resultados claros desde el primer día';
  const prodLine = product ? ` con ${product.name}` : '';
  const tags = txt(strategy?.hashtags) || `#${brand.replace(/[^a-zA-Z0-9]/g, '')}`;
  const angleTxt = ANGLE_LABEL[angle] || 'Enfoque práctico';
  const ctxLine = txt(brief) ? `\n\n${txt(brief)}` : '';
  const srcNote = source_url ? `\nFuente de referencia: ${source_url}` : '';

  return {
    x_thread: {
      channel: 'x', format: 'post', title: `${title} (Hilo X)`,
      copy: `${title} — hilo de 5 posteos para ${audName}.`,
      tweets: [
        `${title}. Si hoy te pasa esto (${pain}), abrí este hilo de ${brand}. 🧵`,
        `El error más común de ${audName} es atacar el síntoma y no la causa.${prodLine ? ` Ahí es donde entra ${product.name}.` : ''}`,
        `Paso 1: definí el objetivo concreto (${desire}). Sin vueltas ni pasos de más.`,
        `Paso 2: aplicá un proceso repetible y medí una sola cosa por semana.${srcNote ? ' Basado en lo último del sector.' : ''}`,
        `¿Querés ver cómo lo aplicamos en ${brand}? Escribinos y te mostramos un ejemplo real. ${tags}`,
      ],
    },
    carousel: {
      channel: 'instagram', format: 'carousel', title: `${title} (Carrusel)`,
      copy: `${title}\n\nPensado para ${audName} que busca ${desire}.${ctxLine}\n\nGuardalo para tenerlo a mano y compartilo con alguien a quien le sirva.\n\n${tags}`,
      slides: [
        { headline: title, body: `Enfoque ${angleTxt.toLowerCase()} por ${brand}.`, visual_note: 'Portada limpia con título grande y color principal de la marca.' },
        { headline: 'El problema real', body: `Muchos tropiezan con lo mismo: ${pain}.`, visual_note: 'Fondo suave con contraste alto y frase destacada.' },
        { headline: 'El cambio de enfoque', body: `En lugar de improvisar, enfocá la energía en ${desire}.`, visual_note: 'Esquema comparativo simple en 2 columnas.' },
        { headline: product ? `Cómo ayuda ${product.name}` : 'Cómo aplicarlo hoy', body: product?.summary || `Elegí una sola acción concreta y ejecutala esta semana con criterio.`, visual_note: 'Foto real del producto o del equipo trabajando.' },
        { headline: 'Próximo paso', body: `Escribinos por mensaje en ${brand} y te ayudamos a bajarlo a tu caso.`, visual_note: 'Lámina de cierre con logo y llamado a la acción claro.' },
      ],
    },
    image_post: {
      channel: 'instagram', format: 'post', title: `${title} (Post imagen)`,
      copy: `${title}\n\nSi te cuesta avanzar por ${pain}, empezá por lo simple: ${desire}.${prodLine ? ` En ${brand} lo resolvemos${prodLine}.` : ''}\n\n¿Cuál de estos puntos te frena hoy? Te leemos en comentarios.\n\n${tags}`,
      visual_note: `Foto real con luz natural + placa tipográfica minimalista con la frase «${title.slice(0, 60)}» y colores de ${brand}.`,
    },
    text_post: {
      channel: 'linkedin', format: 'post', title: `${title} (Post texto)`,
      copy: `${title}\n\nCada semana hablamos con ${audName} y casi siempre aparece el mismo freno: ${pain}.\n\nLo que mejor funciona en ${brand} no es sumar más complejidad, sino ordenar tres cosas:\n- Claridad sobre el resultado buscado (${desire})\n- Ejecución simple y consistente\n- Seguimiento real sin letra chica${prodLine ? `\n\nPor eso diseñamos ${product.name}: para acortar el camino.` : ''}${srcNote}\n\n¿Cómo lo están resolviendo en tu equipo?`,
    },
    video_script: {
      channel: 'tiktok', format: 'reel', title: `${title} (Guion video)`,
      copy: `${title} — guardá este video si querés ${desire}. ${tags}`,
      hook: `Si todavía perdés tiempo con ${pain}, mirá esto en 30 segundos.`,
      scenes: [
        { beat: '0-3s', spoken: `Si todavía perdés tiempo con ${pain}, frená acá.`, visual: 'Plano medio a cámara con texto grande arriba.' },
        { beat: '3-12s', spoken: `La mayoría intenta resolver ${title} haciendo todo junto, y termina trabada.`, visual: 'Corte dinámico mostrando el proceso real en el local/estudio.' },
        { beat: '12-24s', spoken: `En ${brand} lo simplificamos${prodLine} para lograr ${desire} sin vueltas.`, visual: 'Primer plano del producto o demostración en acción.' },
        { beat: '24-30s', spoken: `Comentá «INFO» o escribinos y te pasamos el paso a paso.`, visual: 'Cierre con sonrisa, logo sutil y CTA en pantalla.' },
      ],
    },
    blog_article: {
      channel: 'blog', format: 'article', title: `${title}`,
      meta_description: `Descubrí cómo resolver ${title} desde la experiencia de ${brand}: guía práctica para ${audName}.`.slice(0, 160),
      keywords: [brand, product?.name || 'guía práctica', 'estrategia', 'solución'].filter(Boolean),
      copy: `# ${title}\n\nPara ${audName}, uno de los desafíos más frecuentes es ${pain}. En esta nota te mostramos cómo encararlo de forma práctica.\n\n## Por qué importa ahora\nCuando el proceso no está claro, se pierde tiempo y presupuesto. El objetivo es llegar a ${desire} con pasos verificables.${ctxLine}\n\n## Cómo aplicarlo paso a paso\n- Definí el punto de partida y una métrica simple.\n- Evitá decisiones a ciegas: apoyate en ejemplos reales.\n- Iterá cada semana con foco en lo que genera respuesta.${prodLine ? `\n\n## El rol de ${product.name}\n${product.summary || `Pensado por ${brand} para acompañar este proceso sin fricciones.`}` : ''}${srcNote}\n\n## Conclusión\nSi querés bajar estas ideas a tu caso, hablale al equipo de ${brand}.`,
    },
    newsletter: {
      channel: 'email', format: 'newsletter', title: `${title} (Newsletter)`,
      subject: title.slice(0, 48),
      preview_text: `Cómo lograr ${desire} sin caer en ${pain}.`.slice(0, 90),
      copy: `Hola,\n\nEsta semana queríamos compartirte una idea concreta sobre ${title}.\n\nMuchos nos cuentan que su principal traba es ${pain}. La buena noticia es que no hace falta reinventar la rueda para lograr ${desire}.\n\nTres ideas para aplicar hoy:\n1. Simplificá el primer paso.\n2. Mostrá ejemplos reales en lugar de promesas genéricas.\n3. Medí una sola cosa esta semana.${prodLine ? `\n\nSi querés probarlo${prodLine}, respondé este correo y te contamos cómo empezar.` : '\n\nRespondé este correo si querés que lo veamos juntos.'}\n\nUn abrazo,\nEl equipo de ${brand}`,
    },
  };
}

// ============================================================================ Fase 2: Estudio Visual (Activos, Anuncios, Posts, Carruseles e Historias)
export const VISUAL_PACK_KINDS = [
  { key: 'ad_pack', label: 'Anuncios', short: 'Anuncios', defaultRatio: '4:5', description: 'Pack de anuncios TOFU / MOFU / BOFU con gancho, texto principal, titular y CTA.' },
  { key: 'post_pack', label: 'Post', short: 'Post', defaultRatio: '4:5', description: 'Posts visuales para feed con imagen IA, titular, caption listo y hashtags.' },
  { key: 'carousel_visual', label: 'Carrusel', short: 'Carrusel', defaultRatio: '4:5', description: 'Carrusel visual lámina por lámina pensado para guardar y compartir.' },
  { key: 'story_pack', label: 'Historias', short: 'Historias', defaultRatio: '9:16', description: 'Secuencia vertical de historias 9:16 con placas, sticker/interacción y CTA.' },
];
export const VISUAL_PACK_LABEL = {
  ad_pack: 'Pack de Ads',
  post_pack: 'Post visual',
  carousel_visual: 'Carrusel visual',
  story_pack: 'Secuencia de Historias',
  ad_clone: 'Clon adaptado',
};

export const POST_CHANNELS = [
  { key: 'instagram', label: 'Instagram' },
  { key: 'facebook', label: 'Facebook' },
  { key: 'linkedin', label: 'LinkedIn' },
];

export const CLONE_FORMATS = [
  { key: 'ad', label: 'Anuncio', defaultRatio: '4:5', channel: 'ads', format: 'ad' },
  { key: 'post', label: 'Post', defaultRatio: '4:5', channel: 'instagram', format: 'post' },
  { key: 'carousel', label: 'Carrusel', defaultRatio: '4:5', channel: 'instagram', format: 'carousel' },
  { key: 'story', label: 'Historias', defaultRatio: '9:16', channel: 'instagram', format: 'story' },
];
export const CLONE_FORMAT_LABEL = Object.fromEntries(CLONE_FORMATS.map(f => [f.key, f.label]));

export const ASSET_KINDS = [
  { key: 'logo', label: 'Logo / Identidad' },
  { key: 'persona', label: 'Personas / Avatares' },
  { key: 'place', label: 'Lugares / Escenarios' },
  { key: 'outfit', label: 'Outfits / Vestuario' },
  { key: 'moodboard', label: 'Moodboards' },
  { key: 'product_ref', label: 'Referencias de producto' },
];
export const ASSET_KIND_LABEL = Object.fromEntries(ASSET_KINDS.map(k => [k.key, k.label]));

/** Detecta si un activo creativo corresponde al logo o identidad principal del cliente. */
export function isLogoAsset(a) {
  if (!a || typeof a !== 'object') return false;
  if (a.kind === 'logo') return true;
  if (Array.isArray(a.tags) && a.tags.some(t => /^logo$/i.test(String(t || '').trim()))) return true;
  return /\blogo\b/i.test(txt(a.name));
}

/** Normaliza una lista de URLs https:// únicas (hasta max = 20) para galerías de contenido. */
export function normalizeAssetUrls(urls, primaryUrl = null, max = 20) {
  const out = [];
  const seen = new Set();
  const push = raw => {
    const u = txt(raw);
    if (!u || seen.has(u) || !/^https:\/\//i.test(u) || u.length > 2000) return;
    seen.add(u);
    out.push(u);
  };
  if (Array.isArray(urls)) for (const u of urls) { push(u); if (out.length >= max) break; }
  if (out.length < max && primaryUrl) push(primaryUrl);
  return out;
}

/** Determina si una URL apunta directamente a una imagen renderizable en el navegador (Storage, extensión de imagen o data URL). */
export function isImageAssetUrl(raw) {
  const s = txt(raw);
  if (!s) return false;
  if (/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml)/i.test(s)) return true;
  if (!/^https:\/\//i.test(s)) return false;
  if (/\/storage\/v1\/object\/(sign|public)\//i.test(s)) return !/\.(mp4|mov|webm|pdf)(\?|#|$)/i.test(s);
  return /\.(png|jpe?g|webp|gif|avif|svg)(\?|#|$)/i.test(s);
}

/** Comprime y redimensiona una imagen en el navegador (máx. maxDim px, WebP/JPEG) para reducir >90 % el peso al subir capturas a IA. */
export async function compressImageFile(file, { maxDim = 1600, quality = 0.85 } = {}) {
  if (!file) throw new Error('Elegí una imagen válida.');
  const rawDataUrl = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error('No se pudo leer el archivo.'));
    fr.readAsDataURL(file);
  });
  if (typeof document === 'undefined' || typeof Image === 'undefined' || /image\/(svg|gif)/i.test(file.type || '')) {
    return rawDataUrl;
  }
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('No se pudo decodificar la imagen.'));
      el.src = rawDataUrl;
    });
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (!w || !h) return rawDataUrl;
    const scale = Math.min(1, maxDim / Math.max(w, h));
    if (scale === 1 && rawDataUrl.length < 350_000) return rawDataUrl;
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return rawDataUrl;
    ctx.drawImage(img, 0, 0, cw, ch);
    let out = canvas.toDataURL('image/webp', quality);
    if (!out.startsWith('data:image/webp')) out = canvas.toDataURL('image/jpeg', quality);
    return out.length < rawDataUrl.length ? out : rawDataUrl;
  } catch {
    return rawDataUrl;
  }
}

export const FUNNEL_STAGES = [
  { key: 'all', label: 'Embudo completo (TOFU · MOFU · BOFU)' },
  { key: 'tofu', label: 'TOFU · Descubrimiento' },
  { key: 'mofu', label: 'MOFU · Consideración' },
  { key: 'bofu', label: 'BOFU · Conversión' },
];
export const FUNNEL_LABEL = { all: 'Completo', tofu: 'TOFU', mofu: 'MOFU', bofu: 'BOFU' };

export const ASPECT_RATIOS = [
  { key: '4:5', label: '4:5 · Feed vertical' },
  { key: '1:1', label: '1:1 · Cuadrado' },
  { key: '9:16', label: '9:16 · Stories / Reels' },
  { key: '16:9', label: '16:9 · Horizontal' },
];

export function assetError(a) {
  if (!a || typeof a !== 'object') return 'Los datos del activo no son válidos.';
  if (!ASSET_KIND_LABEL[a.kind]) return 'Elegí el tipo de activo creativo.';
  const name = txt(a.name);
  if (!name || name.length > 160) return 'Escribí el nombre del activo (hasta 160 caracteres).';
  if (String(a.description || '').length > 2000) return 'La descripción es demasiado larga (máximo 2000 caracteres).';
  const img = txt(a.image_url);
  if (img && !img.startsWith('data:image/') && !isSafePublicUrl(img)) return 'El link de la imagen tiene que empezar con https://.';
  if (a.tags != null && (!Array.isArray(a.tags) || a.tags.length > 12)) return 'Podés cargar hasta 12 etiquetas.';
  return '';
}

export function packError(p) {
  if (!p || typeof p !== 'object') return 'Los datos del pack visual no son válidos.';
  if (!txt(p.client_id)) return 'Elegí el cliente.';
  if (!['carousel_visual', 'ad_pack', 'ad_clone', 'post_pack', 'story_pack'].includes(p.kind)) return 'Tipo de pack visual inválido.';
  const title = txt(p.title);
  if (!title || title.length > 240) return 'Escribí un título para el pack (hasta 240 caracteres).';
  if (p.funnel_stage && !FUNNEL_LABEL[p.funnel_stage]) return 'Etapa de embudo inválida.';
  if (p.aspect_ratio && !ASPECT_RATIOS.some(r => r.key === p.aspect_ratio)) return 'Relación de aspecto inválida.';
  return '';
}

/** Detecta el formato lógico de un pack (para `ad_clone` lee `target_format` de las piezas). */
export function packTargetFormat(pack) {
  if (!pack) return 'ad';
  if (pack.kind === 'carousel_visual') return 'carousel';
  if (pack.kind === 'post_pack') return 'post';
  if (pack.kind === 'story_pack') return 'story';
  if (pack.kind === 'ad_clone') {
    const first = Array.isArray(pack.items) ? pack.items[0] : null;
    if (first && ['ad', 'post', 'carousel', 'story'].includes(first.target_format)) return first.target_format;
  }
  return 'ad';
}

/** Convierte un pack visual (anuncio, post, carrusel, historia o clon) en un payload listo para content_item. */
export function packItemToContentItem(pack, itemIndex = 0, { client_id, publish_on = null, status = 'idea', wholeSequence = false } = {}) {
  if (!pack || !Array.isArray(pack.items) || !pack.items.length) throw new Error('El pack visual no tiene piezas para mandar.');
  const cid = client_id || pack.client_id || '';
  const st = ['idea', 'in_progress'].includes(status) ? status : 'idea';
  const targetFmt = packTargetFormat(pack);
  const modeNote = pack.break_brand_aesthetic ? '[Estilo: Romper estética institucional · UGC / Alto contraste]' : '[Estilo: Identidad de marca]';

  if (targetFmt === 'carousel') {
    const slidesTxt = pack.items.map((sl, i) =>
      `Lámina ${i + 1}: ${txt(sl.headline)}${txt(sl.body) ? '\n' + txt(sl.body) : ''}${txt(sl.visual_prompt) ? `\n[Prompt visual: ${txt(sl.visual_prompt)}]` : ''}`
    ).join('\n\n');
    const allHttps = normalizeAssetUrls(pack.items.map(s => txt(s.image_url)));
    const firstHttps = allHttps[0] || null;
    return {
      client_id: cid,
      title: txt(pack.title).slice(0, 200),
      channel: 'instagram',
      format: 'carousel',
      publish_on: publish_on || null,
      status: st,
      copy: `${modeNote} · Formato ${pack.aspect_ratio || '4:5'}\n\n${slidesTxt}`.slice(0, 10000),
      ...(firstHttps ? { asset_url: firstHttps, asset_urls: allHttps } : {}),
    };
  }

  if (targetFmt === 'story') {
    const sendWhole = wholeSequence || itemIndex === null;
    if (sendWhole) {
      const framesTxt = pack.items.map((fr, i) => [
        `Historia ${i + 1}${txt(fr.frame_role) ? ` (${txt(fr.frame_role)})` : ''}: ${txt(fr.headline)}`,
        txt(fr.body),
        txt(fr.sticker) ? `Sticker / interacción: ${txt(fr.sticker)}` : '',
        txt(fr.cta) ? `CTA: ${txt(fr.cta)}` : '',
        txt(fr.visual_prompt) ? `[Prompt visual: ${txt(fr.visual_prompt)}]` : '',
      ].filter(Boolean).join('\n')).join('\n\n');
      const allHttps = normalizeAssetUrls(pack.items.map(s => txt(s.image_url)));
      const firstHttps = allHttps[0] || null;
      return {
        client_id: cid,
        title: txt(pack.title).slice(0, 200),
        channel: 'instagram',
        format: 'story',
        publish_on: publish_on || null,
        status: st,
        copy: `${modeNote} · Historias ${pack.aspect_ratio || '9:16'}\n\n${framesTxt}`.slice(0, 10000),
        ...(firstHttps ? { asset_url: firstHttps, asset_urls: allHttps } : {}),
      };
    }
    const fr = pack.items[itemIndex];
    if (!fr) throw new Error('No se encontró esa historia dentro de la secuencia.');
    const httpsImg = /^https:\/\//i.test(txt(fr.image_url)) ? txt(fr.image_url) : null;
    const copy = [
      `${modeNote} · Historia ${itemIndex + 1}/${pack.items.length}${txt(fr.frame_role) ? ` (${txt(fr.frame_role)})` : ''} · ${pack.aspect_ratio || '9:16'}`,
      txt(fr.headline) ? `Texto en pantalla: ${txt(fr.headline)}` : '',
      txt(fr.body),
      txt(fr.sticker) ? `Sticker / interacción: ${txt(fr.sticker)}` : '',
      txt(fr.cta) ? `CTA: ${txt(fr.cta)}` : '',
      txt(fr.visual_prompt) ? `[Prompt visual: ${txt(fr.visual_prompt)}]` : '',
    ].filter(Boolean).join('\n\n').slice(0, 10000);
    return {
      client_id: cid,
      title: `${txt(fr.headline) || txt(pack.title)} (Historia ${itemIndex + 1})`.slice(0, 200),
      channel: 'instagram',
      format: 'story',
      publish_on: publish_on || null,
      status: st,
      copy,
      ...(httpsImg ? { asset_url: httpsImg, asset_urls: [httpsImg] } : {}),
    };
  }

  if (targetFmt === 'post') {
    const post = pack.items[itemIndex ?? 0];
    if (!post) throw new Error('No se encontró ese post dentro del pack.');
    const channel = CHANNELS.includes(post.channel) ? post.channel : 'instagram';
    const httpsImg = /^https:\/\//i.test(txt(post.image_url)) ? txt(post.image_url) : null;
    const copy = [
      txt(post.caption || post.primary_text || post.body),
      txt(post.hashtags),
      txt(post.cta) ? `CTA: ${txt(post.cta)}` : '',
      txt(post.visual_prompt) ? `[Prompt visual · ${pack.aspect_ratio || '4:5'}: ${txt(post.visual_prompt)}]` : '',
    ].filter(Boolean).join('\n\n').slice(0, 10000);
    return {
      client_id: cid,
      title: (txt(post.headline) || txt(pack.title)).slice(0, 200),
      channel,
      format: 'post',
      publish_on: publish_on || null,
      status: st,
      copy,
      ...(httpsImg ? { asset_url: httpsImg, asset_urls: [httpsImg] } : {}),
    };
  }

  const ad = pack.items[itemIndex ?? 0];
  if (!ad) throw new Error('No se encontró ese anuncio dentro del pack.');
  const stageTag = (ad.stage || 'tofu').toUpperCase();
  const adModeNote = pack.break_brand_aesthetic ? 'Disruptivo / UGC (rompe estética institucional)' : 'Estética de marca';
  const copy = [
    `[${stageTag} · ${ad.format_hint || 'Anuncio'} · ${pack.aspect_ratio || '4:5'} · ${adModeNote}]`,
    txt(ad.hook) ? `Gancho: ${txt(ad.hook)}` : '',
    txt(ad.primary_text) ? `Texto principal:\n${txt(ad.primary_text)}` : '',
    txt(ad.headline) ? `Titular: ${txt(ad.headline)}` : '',
    txt(ad.cta) ? `CTA: ${txt(ad.cta)}` : '',
    txt(ad.visual_prompt) ? `Prompt visual:\n${txt(ad.visual_prompt)}` : '',
  ].filter(Boolean).join('\n\n').slice(0, 10000);
  const httpsImg = /^https:\/\//i.test(txt(ad.image_url)) ? txt(ad.image_url) : null;
  return {
    client_id: cid,
    title: `[${stageTag}] ${txt(ad.headline) || txt(pack.title)}`.slice(0, 200),
    channel: 'ads',
    format: 'ad',
    publish_on: publish_on || null,
    status: st,
    copy,
    ...(httpsImg ? { asset_url: httpsImg, asset_urls: [httpsImg] } : {}),
  };
}

function escSvg(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function wrapLines(text, maxChars, maxLines) {
  const words = txt(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if ((cur + ' ' + w).length <= maxChars) cur += ' ' + w;
    else { lines.push(cur); cur = w; if (lines.length >= maxLines) break; }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

/** Genera una imagen SVG descargable (data URL) para previsualización en modo ?demo. */
export function renderVisualCardDataUrl({ headline = '', subtext = '', badge = 'IA', cta = '', brand = '', bgHex = '#18181B', accentHex = '#15803D', aspectRatio = '4:5' } = {}) {
  const dims = { '1:1': [1080, 1080], '4:5': [1080, 1350], '9:16': [1080, 1920], '16:9': [1920, 1080] }[aspectRatio] || [1080, 1350];
  const [w, h] = dims;
  const bg = /^#[0-9a-f]{6}$/i.test(bgHex) ? bgHex : '#18181B';
  const acc = /^#[0-9a-f]{6}$/i.test(accentHex) ? accentHex : '#15803D';
  const r = parseInt(bg.slice(1, 3), 16), g = parseInt(bg.slice(3, 5), 16), b = parseInt(bg.slice(5, 7), 16);
  const ink = (0.299 * r + 0.587 * g + 0.114 * b) > 155 ? '#111111' : '#FAFAFA';
  const ra = parseInt(acc.slice(1, 3), 16), ga = parseInt(acc.slice(3, 5), 16), ba = parseInt(acc.slice(5, 7), 16);
  const accInk = (0.299 * ra + 0.587 * ga + 0.114 * ba) > 155 ? '#111111' : '#FFFFFF';
  const headLines = wrapLines(headline || 'Pieza creativa', w > 1200 ? 30 : 20, 4);
  const subLines = wrapLines(subtext, w > 1200 ? 52 : 34, 3);
  const pad = Math.round(w * 0.08);
  const headY = Math.round(h * 0.34);
  const subY = headY + headLines.length * 76 + 36;
  const headSvg = headLines.map((l, i) => `<text x="${pad}" y="${headY + i * 76}" fill="${ink}" font-family="system-ui,-apple-system,sans-serif" font-size="64" font-weight="800">${escSvg(l)}</text>`).join('');
  const subSvg = subLines.map((l, i) => `<text x="${pad}" y="${subY + i * 44}" fill="${ink}" fill-opacity="0.86" font-family="system-ui,-apple-system,sans-serif" font-size="34" font-weight="500">${escSvg(l)}</text>`).join('');
  const ctaSvg = cta
    ? `<rect x="${pad}" y="${h - pad - 88}" width="${Math.min(w - pad * 2, Math.max(280, cta.length * 22 + 80))}" height="82" rx="41" fill="${acc}"/><text x="${pad + 40}" y="${h - pad - 36}" fill="${accInk}" font-family="system-ui,-apple-system,sans-serif" font-size="32" font-weight="700">${escSvg(cta)}</text>`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg}"/><stop offset="100%" stop-color="${acc}" stop-opacity="0.28"/></linearGradient></defs>
    <rect width="${w}" height="${h}" fill="${bg}"/><rect width="${w}" height="${h}" fill="url(#g)"/>
    <circle cx="${w - pad}" cy="${Math.round(h * 0.22)}" r="${Math.round(w * 0.26)}" fill="${acc}" fill-opacity="0.16"/>
    <rect x="${pad}" y="${pad}" width="${Math.min(420, Math.max(150, badge.length * 18 + 56))}" height="56" rx="28" fill="${acc}"/>
    <text x="${pad + 28}" y="${pad + 38}" fill="${accInk}" font-family="system-ui,-apple-system,sans-serif" font-size="24" font-weight="800">${escSvg(badge)}</text>
    ${brand ? `<text x="${w - pad}" y="${pad + 38}" text-anchor="end" fill="${ink}" fill-opacity="0.72" font-family="system-ui,-apple-system,sans-serif" font-size="26" font-weight="700">${escSvg(brand)}</text>` : ''}
    ${headSvg}${subSvg}${ctaSvg}
  </svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/** Paleta visual: usa los colores de marca o paleta disruptiva de alto contraste si break_brand_aesthetic = true. */
function pickPalette(strategy, breakBrand) {
  if (breakBrand) {
    return [
      { bg: '#FEF08A', accent: '#111111' }, // nota adhesiva amarilla + tinta negra
      { bg: '#111111', accent: '#FACC15' }, // negro crudo + amarillo alerta
      { bg: '#FFEDD5', accent: '#EA580C' }, // naranja UGC directo
      { bg: '#ECFCCB', accent: '#15803D' }, // verde marcador
      { bg: '#F4F4F5', accent: '#DC2626' }, // captura nativa + rojo foco
    ];
  }
  const colors = (strategy?.brand_colors || []).map(c => c.hex).filter(h => /^#[0-9a-f]{6}$/i.test(String(h || '')));
  const c1 = colors[0] || '#18181B', c2 = colors[1] || '#F4F4F5', c3 = colors[2] || '#15803D';
  return [
    { bg: c1, accent: c2 },
    { bg: c2, accent: c1 },
    { bg: c1, accent: c3 },
    { bg: '#FFFFFF', accent: c1 },
    { bg: c3, accent: '#FFFFFF' },
  ];
}

export function simulateCarouselVisual(client, strategy, { title, brief = '', product = null, audience = null, assets = [], aspect_ratio = '4:5', break_brand_aesthetic = false, slide_count = 5 } = {}) {
  const brand = client?.name || 'La marca';
  const pal = pickPalette(strategy, break_brand_aesthetic);
  const assetRefs = assets.length ? ` Referencias: ${assets.map(a => `${a.name} (${ASSET_KIND_LABEL[a.kind] || a.kind})`).join(', ')}.` : '';
  const styleLabel = break_brand_aesthetic
    ? 'Estética UGC / captura nativa de alto contraste (rompe manual institucional)'
    : `Estética de marca (${strategy?.visual_style ? strategy.visual_style.slice(0, 80) : 'fotografía natural y tipografía limpia'})`;
  const pain = audience?.pain_points?.[0] || 'perder tiempo con opciones genéricas';
  const desire = audience?.desired_outcomes?.[0] || 'resolverlo simple y rápido';
  const baseSlides = [
    { headline: title, body: `Por ${brand}${product ? ` · ${product.name}` : ''}.`, visual_prompt: `Portada ${aspect_ratio} con foco inmediato en «${title}». ${styleLabel}.${assetRefs}`, style_note: break_brand_aesthetic ? 'Titular gigante estilo nota de teléfono con resaltador.' : 'Portada limpia con color principal de marca.' },
    { headline: 'Lo que frena hoy', body: `El problema real: ${pain}.`, visual_prompt: `Escena cotidiana mostrando la fricción de «${pain}» con encuadre cercano.${assetRefs}`, style_note: 'Contraste alto, 1 frase por bloque.' },
    { headline: 'El giro práctico', body: `Enfocá en ${desire} sin pasos de más.`, visual_prompt: `Comparativa visual simple antes/después enfocada en ${desire}.${assetRefs}`, style_note: 'Dos columnas claras con íconos simples.' },
    { headline: product ? product.name : 'Cómo se aplica', body: product?.summary || (brief || `Proceso real del equipo de ${brand} paso a paso.`), visual_prompt: `Primer plano real del producto o servicio en uso con luz natural.${assetRefs}`, style_note: 'Foto real a sangre + pastilla de beneficio.' },
    { headline: 'Guardalo y escribinos', body: `Pedinos info por mensaje directo en ${brand}.`, visual_prompt: `Cierre limpio con llamada a la acción directa y prueba social.${assetRefs}`, style_note: 'CTA visible en el tercio inferior.' },
  ];
  const n = Math.max(3, Math.min(8, Number(slide_count) || 5));
  return Array.from({ length: n }, (_, i) => {
    const base = baseSlides[i % baseSlides.length];
    const col = pal[i % pal.length];
    return { index: i + 1, ...base, bg_hex: col.bg, accent_hex: col.accent, image_url: null };
  });
}

export function simulatePostPack(client, strategy, { title, brief = '', product = null, audience = null, assets = [], channel = 'instagram', aspect_ratio = '4:5', break_brand_aesthetic = false, post_count = 3 } = {}) {
  const brand = client?.name || 'La marca';
  const offer = product?.name || brand;
  const ch = CHANNELS.includes(channel) ? channel : 'instagram';
  const pal = pickPalette(strategy, break_brand_aesthetic);
  const tags = txt(strategy?.hashtags) || `#${brand.replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ]/g, '')} #ContenidoReal`;
  const pain = audience?.pain_points?.[0] || 'perder tiempo con opciones genéricas';
  const desire = audience?.desired_outcomes?.[0] || 'lograr resultados concretos sin vueltas';
  const assetRefs = assets.length ? ` Referencias: ${assets.map(a => `${a.name} (${ASSET_KIND_LABEL[a.kind] || a.kind})`).join(', ')}.` : '';
  const styleLabel = break_brand_aesthetic
    ? 'Estética UGC / foto espontánea de alto contraste para destacar en el feed'
    : `Estética orgánica de marca (${strategy?.visual_style ? strategy.visual_style.slice(0, 80) : 'fotografía natural y composición limpia'})`;

  const templates = [
    {
      format_hint: 'Post editorial',
      headline: title,
      caption: `${title}\n\nMuchos nos cuentan que les cuesta avanzar por ${pain}. En ${brand} lo resolvemos con foco en ${desire}.${brief ? `\n\n${brief}` : ''}\n\nGuardá este post y contanos en comentarios cuál es tu caso.`,
      hashtags: tags,
      cta: 'Guardalo y comentá',
      visual_prompt: `Post vertical ${aspect_ratio} para ${ch}. ${styleLabel}. Plano protagonista de ${offer} con titular limpio arriba y luz natural.${assetRefs}`,
      style_note: break_brand_aesthetic ? 'Titular grande con acento llamativo sobre foto real.' : 'Foto limpia con espacio negativo para titular de marca.',
    },
    {
      format_hint: 'Post producto / detalle',
      headline: `${offer}: el detalle que marca la diferencia`,
      caption: `Cuando buscás ${desire}, los detalles se notan desde el primer minuto.${product?.summary ? `\n\n${product.summary}` : ''}${product?.price_text ? `\nReferencia: ${product.price_text}.` : ''}\n\nEscribinos por mensaje y te asesoramos en ${brand}.`,
      hashtags: tags,
      cta: 'Escribinos por DM',
      visual_prompt: `Post ${aspect_ratio} para ${ch}. ${styleLabel}. Primer plano cálido mostrando ${offer} en uso real con composición editorial.${assetRefs}`,
      style_note: 'Foco nítido en el producto y pastilla de beneficio breve.',
    },
    {
      format_hint: 'Post prueba / cercanía',
      headline: `Por qué eligen ${brand} cada semana`,
      caption: `Sin letra chica ni promesas vacías: acompañamos a quienes quieren ${desire} sin lidiar con ${pain}.\n\n¿Querés dar el primer paso hoy? Tocá el link de la bio o mandanos un mensaje.`,
      hashtags: tags,
      cta: 'Link en bio',
      visual_prompt: `Post ${aspect_ratio} para ${ch}. ${styleLabel}. Retrato auténtico del equipo o cliente feliz con una frase destacada legible.${assetRefs}`,
      style_note: 'Composición humana y cercana con contraste alto.',
    },
    {
      format_hint: 'Post tip rápido',
      headline: `1 hábito simple para ${desire.slice(0, 36)}`,
      caption: `Si hoy te frena ${pain}, probá cambiar una sola cosa esta semana: ordená el paso inicial con el método de ${brand}.\n\nCompartilo con alguien a quien le sirva.`,
      hashtags: tags,
      cta: 'Compartí este tip',
      visual_prompt: `Post ${aspect_ratio} para ${ch}. ${styleLabel}. Placa tipográfica minimalista con ícono o foto de apoyo y lectura instantánea.${assetRefs}`,
      style_note: 'Tipografía protagonista y aire visual generoso.',
    },
  ];
  const n = Math.max(1, Math.min(6, Number(post_count) || 3));
  return Array.from({ length: n }, (_, i) => {
    const base = templates[i % templates.length];
    const col = pal[i % pal.length];
    return { index: i + 1, channel: ch, ...base, bg_hex: col.bg, accent_hex: col.accent, image_url: null };
  });
}

export function simulateStoryPack(client, strategy, { title, brief = '', product = null, audience = null, assets = [], aspect_ratio = '9:16', break_brand_aesthetic = false, story_count = 4 } = {}) {
  const brand = client?.name || 'La marca';
  const offer = product?.name || brand;
  const pal = pickPalette(strategy, break_brand_aesthetic);
  const pain = audience?.pain_points?.[0] || 'quedarte sin tiempo para resolverlo';
  const desire = audience?.desired_outcomes?.[0] || 'resolverlo hoy en 2 minutos';
  const assetRefs = assets.length ? ` Referencias: ${assets.map(a => `${a.name} (${ASSET_KIND_LABEL[a.kind] || a.kind})`).join(', ')}.` : '';
  const styleLabel = break_brand_aesthetic
    ? 'Estética espontánea de celular (estilo nativo de Stories, alto contraste)'
    : `Estética vertical limpia de ${brand} respetando zonas seguras superior e inferior de Stories`;

  const frames = [
    {
      frame_role: 'Gancho',
      headline: title,
      body: `¿Te pasa que terminás lidiando con ${pain}?`,
      sticker: 'Encuesta: Sí, todo el tiempo / Por suerte no',
      cta: 'Tocá para seguir →',
      visual_prompt: `Historia vertical ${aspect_ratio}. ${styleLabel}. Foto cercana al centro dejando margen libre arriba y abajo para la interfaz de Stories.${assetRefs}`,
      style_note: 'Texto corto en tercio central + espacio inferior para encuesta.',
    },
    {
      frame_role: 'Detrás de escena',
      headline: `Así lo hacemos en ${brand}`,
      body: brief || `Paso real mostrando cómo ${offer} te ayuda a ${desire}.`,
      sticker: 'Slider de emoji: 🔥',
      cta: 'Mirá el resultado',
      visual_prompt: `Historia vertical ${aspect_ratio}. ${styleLabel}. Escena real en acción de ${offer} con luz natural y encuadre vertical dinámico.${assetRefs}`,
      style_note: 'Foto a sangre con bajada corta de 2 líneas máximo.',
    },
    {
      frame_role: 'Interacción',
      headline: `¿Cuál elegirías hoy?`,
      body: product?.summary ? product.summary.slice(0, 100) : `Contanos qué necesitás para ${desire} y te respondemos en el momento.`,
      sticker: `Caja de preguntas: «Preguntanos sobre ${offer}»`,
      cta: 'Dejanos tu consulta',
      visual_prompt: `Historia vertical ${aspect_ratio}. ${styleLabel}. Fondo limpio con detalle del producto arriba y espacio amplio al centro para caja de preguntas.${assetRefs}`,
      style_note: 'Dejar el centro despejado para el sticker nativo de Instagram.',
    },
    {
      frame_role: 'Cierre / CTA',
      headline: `Pedí ${offer} hoy`,
      body: `${product?.price_text ? `${product.price_text} · ` : ''}Atención directa por mensaje o link.`,
      sticker: `Sticker de link: «Quiero ${offer}»`,
      cta: 'Respondé «INFO» acá abajo',
      visual_prompt: `Historia vertical ${aspect_ratio}. ${styleLabel}. Producto protagonista con iluminación nítida y flecha sutil hacia el sticker de link abajo.${assetRefs}`,
      style_note: 'CTA claro en el tercio inferior respetando la barra de respuesta.',
    },
    {
      frame_role: 'Prueba social',
      headline: `Lo que dicen quienes ya probaron`,
      body: `«Buscaba ${desire} y en ${brand} lo resolvieron al instante.»`,
      sticker: 'Reacción rápida: 🙌',
      cta: 'Ver más casos',
      visual_prompt: `Historia vertical ${aspect_ratio}. ${styleLabel}. Captura limpia de reseña o cliente feliz con fondo de marca suave.${assetRefs}`,
      style_note: 'Cita breve en tarjeta centrada de alta legibilidad.',
    },
  ];
  const n = Math.max(3, Math.min(8, Number(story_count) || 4));
  return Array.from({ length: n }, (_, i) => {
    const base = frames[i % frames.length];
    const col = pal[i % pal.length];
    return { index: i + 1, ...base, bg_hex: col.bg, accent_hex: col.accent, image_url: null };
  });
}

export function simulateAdPack(client, strategy, { title = '', brief = '', product = null, audience = null, assets = [], funnel_stage = 'all', aspect_ratio = '4:5', break_brand_aesthetic = false } = {}) {
  const brand = client?.name || 'La marca';
  const offer = product?.name || brand;
  const pain = audience?.pain_points?.[0] || 'perder tiempo buscando una opción confiable';
  const desire = audience?.desired_outcomes?.[0] || 'resolverlo hoy sin vueltas';
  const objection = audience?.objections?.[0] || '«¿Realmente vale la pena el cambio?»';
  const assetRefs = assets.length ? ` Usar activos: ${assets.map(a => a.name).join(', ')}.` : '';
  const pal = pickPalette(strategy, break_brand_aesthetic);
  const styleTag = break_brand_aesthetic ? 'UGC crudo / nota adhesiva / rompe estética institucional' : 'Pieza limpia alineada al manual de marca';

  const allAds = [
    {
      stage: 'tofu', format_hint: break_brand_aesthetic ? 'Captura nativa / UGC' : 'Imagen estática',
      hook: `¿Todavía te pasa esto? ${pain}.`,
      primary_text: `Si buscás ${desire}, mirá cómo en ${brand} simplificamos todo con ${offer}.${brief ? ' ' + brief : ''}`,
      headline: `Chau a ${pain.slice(0, 38)}`,
      cta: 'Ver cómo funciona',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Primer plano que ilustra el dolor «${pain}» con texto grande arriba.${assetRefs}`,
    },
    {
      stage: 'tofu', format_hint: 'Reel 15 s',
      hook: `3 señales de que necesitás probar ${offer} esta semana.`,
      primary_text: `Armamos ${offer} para quienes valoran resultados reales sin letra chica. Descubrilo en 15 segundos.`,
      headline: `Conocé ${offer} de ${brand}`,
      cta: 'Más información',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Secuencia rápida de 3 cortes reales mostrando el detrás de escena.${assetRefs}`,
    },
    {
      stage: 'mofu', format_hint: 'Carrusel comparativo',
      hook: `Opción tradicional vs. ${offer} de ${brand}.`,
      primary_text: `Compará tiempos, calidad y respaldo. Por eso cada semana más clientes eligen ${brand} para ${desire}.`,
      headline: `Por qué eligen ${offer}`,
      cta: 'Ver casos reales',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Placa dividida en 2 columnas: «Lo común» vs. «Con ${brand}».${assetRefs}`,
    },
    {
      stage: 'mofu', format_hint: 'Testimonio visual',
      hook: `«Lo probé una vez y no volví atrás».`,
      primary_text: `Historias reales de clientes que buscaban ${desire} y encontraron en ${brand} una respuesta consistente.`,
      headline: `Clientes reales de ${brand}`,
      cta: 'Consultar ahora',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Retrato real + cita breve destacada con puntaje y producto.${assetRefs}`,
    },
    {
      stage: 'bofu', format_hint: 'Oferta directa',
      hook: `¿Duda frecuente? ${objection}`,
      primary_text: `Te respondemos directo y sin vueltas: ${product?.price_text ? `${offer} (${product.price_text}). ` : ''}Escribinos hoy y empezá con respaldo de ${brand}.`,
      headline: `Pedí ${offer} hoy`,
      cta: 'Enviar mensaje',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Burbuja de pregunta con la objeción + respuesta clara y precio/beneficio destacado.${assetRefs}`,
    },
    {
      stage: 'bofu', format_hint: 'Último empujón',
      hook: `Listo para ${desire} esta misma semana.`,
      primary_text: `Reservá tu lugar o pedido con ${brand} en menos de 2 minutos. Atención directa y sin fricción.`,
      headline: `${title || offer} · Cupos / stock`,
      cta: 'Reservar ahora',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Producto protagonista + sello de garantía y botón visual claro.${assetRefs}`,
    },
  ];
  const filtered = funnel_stage === 'all' ? allAds : allAds.filter(a => a.stage === funnel_stage);
  return filtered.map((ad, i) => ({ ...ad, bg_hex: pal[i % pal.length].bg, accent_hex: pal[i % pal.length].accent, image_url: null }));
}

// ============================================================================ Fase 3: Clonador de Anuncios + Biblioteca por rubro
export const AD_INDUSTRIES = [
  { key: 'gastronomia', label: 'Gastronomía' },
  { key: 'fitness', label: 'Fitness y bienestar' },
  { key: 'turismo', label: 'Turismo y hotelería' },
  { key: 'salud', label: 'Salud y estética' },
  { key: 'ecommerce', label: 'Ecommerce / Retail' },
  { key: 'servicios', label: 'Servicios profesionales' },
  { key: 'saas', label: 'Software / SaaS' },
  { key: 'inmobiliaria', label: 'Inmobiliaria' },
  { key: 'educacion', label: 'Educación' },
  { key: 'otro', label: 'Otro rubro' },
];
export const AD_INDUSTRY_LABEL = Object.fromEntries(AD_INDUSTRIES.map(i => [i.key, i.label]));

export const AD_SOURCES = [
  { key: 'upload', label: 'Subido' },
  { key: 'meta_library', label: 'Meta Ad Library' },
  { key: 'url', label: 'URL' },
  { key: 'curated', label: 'Biblioteca curada' },
];
export const AD_SOURCE_LABEL = Object.fromEntries(AD_SOURCES.map(s => [s.key, s.label]));

export function adReferenceError(r) {
  if (!r || typeof r !== 'object') return 'Los datos del anuncio de referencia no son válidos.';
  const brand = txt(r.brand_name);
  if (!brand || brand.length > 120) return 'Escribí la marca de referencia (hasta 120 caracteres).';
  const title = txt(r.title);
  if (!title || title.length > 200) return 'Escribí un título para la referencia (hasta 200 caracteres).';
  if (!AD_INDUSTRY_LABEL[r.industry]) return 'Elegí el rubro del anuncio.';
  if (r.format && !['image', 'carousel', 'video'].includes(r.format)) return 'Formato de anuncio inválido.';
  if (r.funnel_stage && !['tofu', 'mofu', 'bofu'].includes(r.funnel_stage)) return 'Etapa de embudo inválida.';
  if (txt(r.source_url) && !isSafePublicUrl(r.source_url)) return 'El link de origen tiene que empezar con https://.';
  const img = txt(r.image_url);
  if (img && !img.startsWith('data:image/') && !isSafePublicUrl(img)) return 'La imagen tiene que ser una URL https:// válida.';
  if (String(r.ad_copy || '').length > 4000) return 'El copy de referencia es demasiado largo (máximo 4000 caracteres).';
  return '';
}

/** Construye la URL pública oficial de Meta Ad Library para buscar anuncios activos por palabra clave y país. */
export function metaAdLibraryUrl(query = '', country = 'AR') {
  const c = /^[A-Z]{2}$/.test(String(country || '').toUpperCase()) ? String(country).toUpperCase() : 'AR';
  const params = new URLSearchParams({
    active_status: 'active',
    ad_type: 'all',
    country: c,
    media_type: 'all',
  });
  if (txt(query)) params.set('q', txt(query));
  return `https://www.facebook.com/ads/library/?${params.toString()}`;
}

/** Construye la URL de búsqueda en Pinterest para referencias visuales de anuncios estáticos ganadores. */
export function pinterestAdSearchUrl(query = '') {
  const q = encodeURIComponent(`${txt(query) || 'dtc ecommerce'} static ad design`);
  return `https://www.pinterest.com/search/pins/?q=${q}`;
}

export function simulateAdAnalysis({ brand_name = '', industry = 'otro', ad_copy = '', hasImage = false } = {}) {
  const copy = txt(ad_copy);
  const ind = AD_INDUSTRY_LABEL[industry] || 'general';
  const isQuestion = copy.includes('?') || copy.includes('¿');
  const isPromo = /%|off|gratis|promo|\$|usd|us\$/i.test(copy);
  const suggested_stage = isPromo ? 'bofu' : isQuestion ? 'tofu' : 'mofu';
  return {
    suggested_stage,
    analysis: {
      hook_type: isQuestion ? 'Pregunta directa al dolor principal' : isPromo ? 'Oferta explícita con gancho de valor' : 'Declaración contrastiva + prueba visual',
      visual_structure: hasImage
        ? 'Imagen analizada con punto focal central en el producto/persona y bloque tipográfico de alto contraste en el tercio superior.'
        : `Composición limpia de alto impacto típica de anuncios ganadores en ${ind.toLowerCase()}.`,
      layout_pattern: 'Jerarquía en 3 capas: gancho corto arriba, prueba visual al centro, llamado a la acción claro abajo.',
      persuasion_angle: isPromo ? 'Reducción de fricción y urgencia clara' : 'Identificación inmediata con el problema cotidiano + solución simple',
      color_contrast: 'Contraste alto entre fondo y titular para lectura en menos de 1,5 segundos en el feed móvil.',
      why_it_works: `Frena el scroll de ${brand_name || 'la categoría'} porque evita el discurso corporativo y va directo al beneficio verificable.`,
      cta_pattern: isPromo ? 'Acción inmediata con precio o beneficio visible' : 'Llamado a la acción de baja fricción (consultar / ver cómo funciona)',
    },
  };
}

export function simulateAdClone(client, strategy, reference, { product = null, audience = null, assets = [], aspect_ratio = '4:5', break_brand_aesthetic = false, target_format = 'ad' } = {}) {
  const fmt = ['ad', 'post', 'carousel', 'story'].includes(target_format) ? target_format : 'ad';
  const brand = client?.name || 'La marca';
  const offer = product?.name || brand;
  const pain = audience?.pain_points?.[0] || 'perder tiempo con opciones que no cumplen';
  const desire = audience?.desired_outcomes?.[0] || 'resolverlo hoy con confianza';
  const objection = audience?.objections?.[0] || '«¿Realmente vale la pena probarlo?»';
  const pal = pickPalette(strategy, break_brand_aesthetic);
  const refHook = reference?.analysis?.hook_type || 'Gancho directo al dolor';
  const refLayout = reference?.analysis?.layout_pattern || 'Titular grande arriba + prueba real al centro + CTA abajo';
  const assetRefs = assets.length ? ` Integrar activos: ${assets.map(a => a.name).join(', ')}.` : '';
  const stage = ['tofu', 'mofu', 'bofu'].includes(reference?.funnel_stage) ? reference.funnel_stage : 'tofu';
  const styleTag = break_brand_aesthetic ? 'Rompe estética institucional (nativo/UGC alto contraste)' : 'Adaptado a la estética visual de la marca';
  const tags = txt(strategy?.hashtags) || `#${brand.replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ]/g, '')}`;

  if (fmt === 'carousel') {
    return simulateCarouselVisual(client, strategy, {
      title: `${offer}: ${reference?.title || 'estructura ganadora'}`,
      brief: `Inspirado en ${refHook}. Estructura: ${refLayout}.`,
      product, audience, assets, aspect_ratio, break_brand_aesthetic, slide_count: 5,
    }).map(sl => ({ ...sl, target_format: 'carousel' }));
  }

  if (fmt === 'story') {
    return simulateStoryPack(client, strategy, {
      title: `¿Todavía lidiás con ${pain.slice(0, 42)}?`,
      brief: `Adaptación a Historias basada en «${reference?.title || 'la referencia'}» (${refHook}).`,
      product, audience, assets, aspect_ratio: aspect_ratio || '9:16', break_brand_aesthetic, story_count: 4,
    }).map(fr => ({ ...fr, target_format: 'story' }));
  }

  if (fmt === 'post') {
    return [
      {
        index: 1, target_format: 'post', channel: 'instagram',
        format_hint: `Post fiel · ${refHook}`,
        headline: `${offer}: simple y real`,
        caption: `¿Todavía lidiás con ${pain}?\n\nAdaptando una estructura probada a ${brand}: con ${offer} lográs ${desire} sin vueltas.\n\nGuardá este post y contanos qué te pareció.`,
        hashtags: tags,
        cta: 'Guardalo y comentá',
        visual_prompt: `Post ${aspect_ratio}. ${styleTag}. Estructura: ${refLayout}. Escena real de ${brand} mostrando ${offer} en primer plano.${assetRefs}`,
        bg_hex: pal[0].bg, accent_hex: pal[0].accent, image_url: null,
      },
      {
        index: 2, target_format: 'post', channel: 'instagram',
        format_hint: 'Post anti-objeción',
        headline: `Sin letra chica · ${brand}`,
        caption: `${objection}\n\nTe respondemos directo: ${product?.price_text ? `Referencia ${product.price_text}. ` : ''}En ${brand} priorizamos resultados concretos y trato cercano.\n\nEscribinos por mensaje y te ayudamos.`,
        hashtags: tags,
        cta: 'Escribinos por DM',
        visual_prompt: `Post ${aspect_ratio}. ${styleTag}. Pregunta real destacada arriba + foto auténtica de ${offer} al centro.${assetRefs}`,
        bg_hex: pal[1].bg, accent_hex: pal[1].accent, image_url: null,
      },
      {
        index: 3, target_format: 'post', channel: 'instagram',
        format_hint: 'Post comparativo',
        headline: `Lo común vs. hacerlo con ${brand}`,
        caption: `Dejá atrás ${pain} y enfocá en ${desire}.\n\nMirá la diferencia real cuando trabajás con ${offer} de ${brand}.`,
        hashtags: tags,
        cta: 'Link en bio',
        visual_prompt: `Post ${aspect_ratio}. ${styleTag}. Placa dividida 50/50 comparando la opción habitual vs. la experiencia real con ${brand}.${assetRefs}`,
        bg_hex: pal[2].bg, accent_hex: pal[2].accent, image_url: null,
      },
    ];
  }

  return [
    {
      target_format: 'ad',
      stage,
      format_hint: `Clon fiel · ${refHook}`,
      hook: `¿Todavía lidiás con ${pain}? Probá ${offer} de ${brand}.`,
      primary_text: `Replicando la estructura ganadora de «${reference?.title || 'la referencia'}»: en ${brand} resolvemos ${pain} para que logres ${desire} sin vueltas.`,
      headline: `${offer}: simple y real`,
      cta: 'Consultar ahora',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Estructura: ${refLayout}. Escena real de ${brand} mostrando ${offer} en primer plano.${assetRefs}`,
      bg_hex: pal[0].bg, accent_hex: pal[0].accent, image_url: null,
    },
    {
      target_format: 'ad',
      stage: stage === 'tofu' ? 'mofu' : 'bofu',
      format_hint: 'Clon anti-objeción',
      hook: `${objection} Mirá cómo lo resolvemos en ${brand}.`,
      primary_text: `Muchos dudaban antes de probar ${offer}. ${product?.price_text ? `Referencia: ${product.price_text}. ` : ''}Te mostramos resultados concretos y atención directa.`,
      headline: `Sin letra chica · ${brand}`,
      cta: 'Enviar mensaje',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Burbuja de duda real arriba + respuesta visual clara con ${offer} al centro.${assetRefs}`,
      bg_hex: pal[1].bg, accent_hex: pal[1].accent, image_url: null,
    },
    {
      target_format: 'ad',
      stage: 'bofu',
      format_hint: 'Clon comparativo',
      hook: `Lo de siempre vs. hacerlo con ${brand}.`,
      primary_text: `Dejá atrás ${pain}. Pasate a ${offer} y empezá a disfrutar ${desire} esta misma semana.`,
      headline: `Elegí ${offer} hoy`,
      cta: 'Quiero probarlo',
      visual_prompt: `Formato ${aspect_ratio}. ${styleTag}. Pantalla dividida 50/50 comparando fricción habitual vs. experiencia real con ${brand}.${assetRefs}`,
      bg_hex: pal[2].bg, accent_hex: pal[2].accent, image_url: null,
    },
  ];
}

// ============================================================================ Fase 4: Publicación directa en redes y Meta Ads
export const PUBLISH_TARGETS = [
  { key: 'instagram_post', label: 'Instagram · Post' },
  { key: 'instagram_carousel', label: 'Instagram · Carrusel' },
  { key: 'instagram_story', label: 'Instagram · Historia' },
  { key: 'instagram_reel', label: 'Instagram · Reel' },
  { key: 'facebook_post', label: 'Facebook · Publicación' },
];
export const PUBLISH_TARGET_LABEL = Object.fromEntries([
  ...PUBLISH_TARGETS.map(t => [t.key, t.label]),
  ['meta_ad_campaign', 'Meta Ads · Campaña'],
]);

export const META_CAMPAIGN_OBJECTIVES = [
  { key: 'OUTCOME_LEADS', label: 'Clientes potenciales (Leads)' },
  { key: 'OUTCOME_TRAFFIC', label: 'Tráfico al sitio / WhatsApp' },
  { key: 'OUTCOME_SALES', label: 'Ventas / Conversiones' },
  { key: 'OUTCOME_AWARENESS', label: 'Reconocimiento de marca' },
  { key: 'OUTCOME_ENGAGEMENT', label: 'Interacción / Mensajes' },
];
export const META_OBJECTIVE_LABEL = Object.fromEntries(META_CAMPAIGN_OBJECTIVES.map(o => [o.key, o.label]));

export const META_AD_CTAS = [
  { key: 'LEARN_MORE', label: 'Más información' },
  { key: 'SEND_WHATSAPP_MESSAGE', label: 'Enviar mensaje por WhatsApp' },
  { key: 'SHOP_NOW', label: 'Comprar ahora' },
  { key: 'SIGN_UP', label: 'Registrarse' },
  { key: 'CONTACT_US', label: 'Contactarnos' },
  { key: 'BOOK_TRAVEL', label: 'Reservar' },
];

export function publishSocialError(p) {
  if (!p || typeof p !== 'object') return 'Los datos de publicación no son válidos.';
  if (!txt(p.client_id)) return 'Elegí el cliente.';
  if (!PUBLISH_TARGETS.some(t => t.key === p.target)) return 'Elegí un destino de publicación válido.';
  const cap = txt(p.caption);
  if (p.target !== 'instagram_story' && !cap) return 'Escribí el texto de la publicación (hasta 2200 caracteres).';
  if (cap.length > 2200) return 'Escribí el texto de la publicación (hasta 2200 caracteres).';
  const mediaList = Array.isArray(p.media_urls) ? p.media_urls.map(txt).filter(Boolean) : [];
  if (p.target === 'instagram_carousel' && mediaList.length > 0) {
    if (mediaList.length > 10) return 'Un carrusel de Instagram admite hasta 10 imágenes.';
    if (mediaList.some(u => !isSafePublicUrl(u))) return 'Todas las láminas del carrusel requieren una URL pública https://.';
    return '';
  }
  const media = txt(p.media_url);
  if (p.target.startsWith('instagram_') && !isSafePublicUrl(media)) return 'Instagram requiere una URL pública https:// de la imagen o video.';
  if (media && !isSafePublicUrl(media)) return 'La URL del archivo multimedia tiene que ser pública y empezar con https://.';
  return '';
}

/** Simula las Páginas de Facebook y cuentas de Instagram Business vinculadas a una conexión Meta en modo ?demo. */
export function simulateMetaTargets(client = null) {
  const name = txt(client?.name) || 'Cliente Oficial';
  const slug = name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '').slice(0, 22) || 'marcaoficial';
  const seed = [...slug].reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const pageId = `10452${String(100000 + (seed * 7919) % 899999)}`;
  const igId = `17841${String(400000 + (seed * 6151) % 599999)}`;
  return {
    pages: [{ id: pageId, name: `${name} · Página Oficial` }],
    ig_accounts: [{ id: igId, username: slug, name, page_id: pageId }],
  };
}

export function metaCampaignError(p) {
  if (!p || typeof p !== 'object') return 'Los datos de la campaña no son válidos.';
  if (!txt(p.client_id)) return 'Elegí el cliente.';
  if (!/^act_\d{1,20}$/.test(txt(p.ad_account_id))) return 'Elegí una cuenta publicitaria de Meta válida (act_…).';
  const name = txt(p.campaign_name);
  if (!name || name.length > 160) return 'Escribí el nombre de la campaña (hasta 160 caracteres).';
  if (!META_OBJECTIVE_LABEL[p.objective]) return 'Elegí el objetivo de la campaña.';
  const cents = Math.round(Number(p.daily_budget_cents) || 0);
  if (cents < 100) return 'El presupuesto diario tiene que ser al menos 1,00.';
  if (txt(p.destination_url) && !isSafePublicUrl(p.destination_url)) return 'La URL de destino tiene que empezar con https://.';
  return '';
}

export function simulateMetaPublish(kind, payload) {
  const randId = String(Math.floor(100000000000 + Math.random() * 899999999999));
  if (kind === 'campaign') {
    const actNum = txt(payload.ad_account_id).replace(/^act_/, '') || '100000001';
    const paused = payload.initial_status !== 'ACTIVE';
    return {
      target: 'meta_ad_campaign',
      status: paused ? 'paused' : 'published',
      external_id: randId,
      external_url: `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${actNum}&selected_campaign_ids=${randId}`,
      published_at: paused ? null : new Date().toISOString(),
    };
  }
  const isFb = payload.target === 'facebook_post';
  const isStory = payload.target === 'instagram_story';
  return {
    target: payload.target,
    status: 'published',
    external_id: randId,
    external_url: isFb
      ? `https://www.facebook.com/permalink.php?story_fbid=${randId}`
      : isStory
        ? `https://www.instagram.com/stories/demo/${randId.slice(-6)}/`
        : `https://www.instagram.com/p/demo_${randId.slice(-6)}/`,
    published_at: new Date().toISOString(),
  };
}

