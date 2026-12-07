// Edge Function creative-studio: motor de IA del Estudio Creativo (Fase 1).
//
// POST { action, ... } con el JWT de la persona (verify_jwt = true).
// Quién llama, su agencia y sus permisos salen de current_context con SU sesión; luego registra cada ejecución en public.creative_job
// y consulta/escribe con service_role validando siempre tenant_id y client_id.
//
// Acciones:
//   research_brand    { client_id, url }
//   research_product  { client_id, product_id }
//   suggest_headlines { client_id, product_id?, topic, count? }
//   generate_repurpose { client_id, source_kind, source_url?, title, brief?, angle?, product_id?, audience_id? }
//
// Proveedor LLM por variables de entorno (en orden de prioridad):
//   1) CREATIVE_AI_PROVIDER ('openai' | 'gemini' | 'xai' | 'anthropic') + CREATIVE_AI_API_KEY (+ opcional CREATIVE_AI_MODEL)
//   2) OPENAI_API_KEY · 3) GEMINI_API_KEY · 4) XAI_API_KEY · 5) ANTHROPIC_API_KEY
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Json = Record<string, any>;
type Provider = 'openai' | 'gemini' | 'xai' | 'anthropic';

interface LlmConfig {
  provider: Provider;
  apiKey: string;
  model: string;
}

const DEFAULT_MODELS: Record<Provider, string> = {
  openai: 'gpt-4o-mini',
  gemini: 'gemini-3.8-flash',
  xai: 'grok-3-mini',
  anthropic: 'claude-3-5-sonnet-latest',
};

const DEFAULT_IMAGE_MODELS: Partial<Record<Provider, string>> = {
  gemini: 'gemini-3.1-flash-image',
  openai: 'gpt-image-1',
};

function resolveLlmConfig(): LlmConfig | null {
  const envProvider = (Deno.env.get('CREATIVE_AI_PROVIDER') || '').trim().toLowerCase() as Provider;
  const envKey = (Deno.env.get('CREATIVE_AI_API_KEY') || '').trim();
  const envModel = (Deno.env.get('CREATIVE_AI_MODEL') || '').trim();
  if (envKey && (['openai', 'gemini', 'xai', 'anthropic'] as string[]).includes(envProvider)) {
    return { provider: envProvider, apiKey: envKey, model: envModel || DEFAULT_MODELS[envProvider] };
  }
  const openaiKey = (Deno.env.get('OPENAI_API_KEY') || '').trim();
  if (openaiKey) return { provider: 'openai', apiKey: openaiKey, model: envModel || DEFAULT_MODELS.openai };
  const geminiKey = (Deno.env.get('GEMINI_API_KEY') || '').trim();
  if (geminiKey) return { provider: 'gemini', apiKey: geminiKey, model: envModel || DEFAULT_MODELS.gemini };
  const xaiKey = (Deno.env.get('XAI_API_KEY') || '').trim();
  if (xaiKey) return { provider: 'xai', apiKey: xaiKey, model: envModel || DEFAULT_MODELS.xai };
  const anthropicKey = (Deno.env.get('ANTHROPIC_API_KEY') || '').trim();
  if (anthropicKey) return { provider: 'anthropic', apiKey: anthropicKey, model: envModel || DEFAULT_MODELS.anthropic };
  return null;
}

// ---------------------------------------------------------------- Anti-SSRF y extracción HTML
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark 198.18.0.0/15
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!s || s === '::1' || s === '::') return true;
  if (s.startsWith('fc') || s.startsWith('fd') || /^fe[89ab][0-9a-f]?:/i.test(s) || s.startsWith('ff')) return true;
  if (s.startsWith('100:') || s.startsWith('2001:db8:')) return true;
  // Block all IPv6-mapped IPv4 forms (dotted ::ffff:127.0.0.1 and WHATWG-normalized hex ::ffff:7f00:1 or expanded 0:0:0:0:0:ffff:...)
  if (s.startsWith('::ffff:') || /^(?:0{1,4}:){5}ffff:/i.test(s)) return true;
  return false;
}

function isPrivateIp(ip: string): boolean {
  return ip.includes(':') ? isPrivateIpv6(ip) : isPrivateIpv4(ip);
}

function isBlockedHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.arpa')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return isPrivateIpv4(h);
  if (h.startsWith('[') || h.includes(':')) return isPrivateIpv6(h);
  if (/^\d+$/.test(h.replace(/\./g, ''))) return true;
  return !h.includes('.');
}

async function assertSafePublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw new Error('La URL no es válida. Pegá una dirección completa con https://.');
  }
  if (u.protocol !== 'https:') throw new Error('La URL tiene que empezar con https://.');
  if (u.username || u.password) throw new Error('La URL no puede incluir usuario ni contraseña.');
  if (isBlockedHostname(u.hostname)) throw new Error('No se permite consultar direcciones locales o privadas.');
  if (u.port && u.port !== '443') throw new Error('Solo se permiten URLs públicas por HTTPS (puerto 443).');

  // Resolver DNS A + AAAA en paralelo para evitar SSRF sin sumar latencia en serie
  const dnsChecks = await Promise.all((['A', 'AAAA'] as const).map(async (type) => {
    try {
      const ips = await Deno.resolveDns(u.hostname, type);
      for (const ip of ips) {
        if (isPrivateIp(ip)) {
          throw new Error('La URL resuelve a una dirección privada y fue bloqueada por seguridad.');
        }
      }
      return ips.length > 0;
    } catch (e) {
      if ((e as Error).message.includes('bloqueada por seguridad')) throw e;
      return false;
    }
  }));
  if (!dnsChecks.some(Boolean)) throw new Error('No se pudo resolver el dominio de esa URL.');
  return u;
}

async function fetchSafePublicImage(rawUrl: string, maxBytes = 4 * 1024 * 1024): Promise<{ mime: string; bytes: Uint8Array } | null> {
  let current = await assertSafePublicUrl(rawUrl);
  let res: Response | null = null;
  for (let hop = 0; hop <= 3; hop++) {
    res = await fetch(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'GrowthfyCreativeBot/1.0 (+https://growthfy.app)',
        'Accept': 'image/png,image/jpeg,image/webp;q=0.9',
      },
      signal: AbortSignal.timeout(10000),
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel().catch(() => {});
      if (hop === 3) return null;
      const loc = res.headers.get('location');
      if (!loc) return null;
      current = await assertSafePublicUrl(new URL(loc, current).toString());
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    await res?.body?.cancel().catch(() => {});
    return null;
  }
  const ctype = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!/^image\/(png|jpeg|jpg|webp)$/.test(ctype)) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
  if (total <= 0) return null;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { mime: ctype === 'image/jpg' ? 'image/jpeg' : ctype, bytes: out };
}

async function fetchPublicHtml(rawUrl: string): Promise<{ finalUrl: string; title: string; description: string; colors: string[]; logoUrl: string | null; text: string }> {
  let current = await assertSafePublicUrl(rawUrl);
  let res: Response | null = null;
  for (let hop = 0; hop < 4; hop++) {
    res = await fetch(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'GrowthfyCreativeBot/1.0 (+https://growthfy.app)',
        'Accept': 'text/html,application/xhtml+xml,text/plain;q=0.9',
      },
      signal: AbortSignal.timeout(12000),
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) break;
      const next = new URL(loc, current).toString();
      current = await assertSafePublicUrl(next);
      continue;
    }
    break;
  }
  if (!res || !res.ok) throw new Error(`No se pudo leer la página (HTTP ${res?.status ?? 'error'}).`);
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct && !ct.includes('text/') && !ct.includes('xml') && !ct.includes('json')) {
    throw new Error('La URL no devuelve texto ni HTML legible.');
  }
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const MAX_BYTES = 512 * 1024;
  if (reader) {
    while (total < MAX_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    try { await reader.cancel(); } catch { /* noop */ }
  }
  const buf = new Uint8Array(Math.min(total, MAX_BYTES));
  let offset = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, buf.byteLength - offset);
    buf.set(c.subarray(0, take), offset);
    offset += take;
    if (offset >= buf.byteLength) break;
  }
  const html = new TextDecoder('utf-8', { fatal: false }).decode(buf);

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const descMatch = html.match(/<meta[^>]+(?:name=["']description["']|property=["']og:description["'])[^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:name=["']description["']|property=["']og:description["'])/i);
  const description = (descMatch?.[1] || '').replace(/\s+/g, ' ').trim().slice(0, 500);

  // Colores hex frecuentes en estilos inline / variables CSS
  const hexCounts = new Map<string, number>();
  for (const m of html.matchAll(/#([0-9a-f]{6})\b/gi)) {
    const hex = '#' + m[1].toUpperCase();
    if (['#FFFFFF', '#000000', '#F5F5F5', '#EEEEEE', '#CCCCCC', '#333333'].includes(hex)) continue;
    hexCounts.set(hex, (hexCounts.get(hex) || 0) + 1);
  }
  const colors = [...hexCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([h]) => h);

  // Detectar logotipo oficial del sitio (prioridad: img con "logo", og:image, apple-touch-icon)
  let logoUrl: string | null = null;
  const imgLogoMatch = html.match(/<img[^>]+(?:alt|class|id|src)=["'][^"']*logo[^"']*["'][^>]*>/i);
  const imgLogoSrc = imgLogoMatch?.[0]?.match(/\bsrc=["']([^"']+)["']/i)?.[1] || '';
  const ogImgMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  const touchIconMatch = html.match(/<link[^>]+rel=["'][^"']*apple-touch-icon[^"']*["'][^>]+href=["']([^"']+)["']/i);
  for (const rawCand of [imgLogoSrc, ogImgMatch?.[1] || '', touchIconMatch?.[1] || '']) {
    if (!rawCand || rawCand.startsWith('data:') || /\.svg(?:\?|$)/i.test(rawCand)) continue;
    try {
      const resolved = new URL(rawCand, current).toString();
      await assertSafePublicUrl(resolved);
      logoUrl = resolved;
      break;
    } catch { /* probar siguiente candidato */ }
  }

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 12000);

  return { finalUrl: current.toString(), title, description, colors, logoUrl, text };
}

// ---------------------------------------------------------------- Llamada LLM (JSON estricto)
function parseJsonResponse(raw: string): Json {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{'), end = candidate.lastIndexOf('}');
  const slice = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate;
  return JSON.parse(slice);
}

function parseDataImage(input?: string): { mime: string; b64: string } | null {
  if (!input) return null;
  const m = input.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i);
  if (!m) return null;
  return { mime: m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase(), b64: m[2] };
}

async function callLlmJson(cfg: LlmConfig, systemPrompt: string, userPrompt: string, imageInput?: string | string[]): Promise<{ data: Json; tokensIn: number; tokensOut: number }> {
  const rawList = Array.isArray(imageInput) ? imageInput : (imageInput ? [imageInput] : []);
  const parsedImages = rawList.slice(0, 4).map((raw) => {
    const inline = parseDataImage(raw);
    if (inline) return { kind: 'inline' as const, raw, mime: inline.mime, b64: inline.b64 };
    if (raw && /^https:\/\//i.test(raw)) return { kind: 'https' as const, raw };
    return null;
  }).filter(Boolean) as ({ kind: 'inline'; raw: string; mime: string; b64: string } | { kind: 'https'; raw: string })[];

  if (cfg.provider === 'openai' || cfg.provider === 'xai') {
    const endpoint = cfg.provider === 'xai'
      ? 'https://api.x.ai/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
    const userContent: unknown = parsedImages.length
      ? [{ type: 'text', text: userPrompt }, ...parsedImages.map(im => ({ type: 'image_url', image_url: { url: im.raw } }))]
      : userPrompt;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.5,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(45000),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out?.error?.message || `Error del proveedor ${cfg.provider} (HTTP ${res.status}).`);
    const content = out?.choices?.[0]?.message?.content || '{}';
    return {
      data: parseJsonResponse(content),
      tokensIn: Number(out?.usage?.prompt_tokens) || 0,
      tokensOut: Number(out?.usage?.completion_tokens) || 0,
    };
  }

  if (cfg.provider === 'gemini') {
    const vertexKey = (Deno.env.get('VERTEX_API_KEY') || '').trim();
    const endpoint = vertexKey
      ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(vertexKey)}`
      : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
    const parts: Json[] = [{ text: userPrompt }];
    for (const im of parsedImages) {
      if (im.kind === 'inline') parts.push({ inlineData: { mimeType: im.mime, data: im.b64 } });
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0.5, responseMimeType: 'application/json' },
      }),
      signal: AbortSignal.timeout(45000),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out?.error?.message || `Error de Gemini (HTTP ${res.status}).`);
    const content = out?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    return {
      data: parseJsonResponse(content),
      tokensIn: Number(out?.usageMetadata?.promptTokenCount) || 0,
      tokensOut: Number(out?.usageMetadata?.candidatesTokenCount) || 0,
    };
  }

  // anthropic
  const anthropicContent: unknown = parsedImages.length
    ? [
        ...parsedImages.map(im => im.kind === 'inline'
          ? { type: 'image', source: { type: 'base64', media_type: im.mime, data: im.b64 } }
          : { type: 'image', source: { type: 'url', url: im.raw } }),
        { type: 'text', text: userPrompt },
      ]
    : userPrompt;
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 4096,
      system: systemPrompt + '\nRespondé únicamente con un objeto JSON válido sin texto adicional.',
      messages: [{ role: 'user', content: anthropicContent }],
    }),
    signal: AbortSignal.timeout(45000),
  });
  const out = await res.json();
  if (!res.ok) throw new Error(out?.error?.message || `Error de Anthropic (HTTP ${res.status}).`);
  const content = out?.content?.[0]?.text || '{}';
  return {
    data: parseJsonResponse(content),
    tokensIn: Number(out?.usage?.input_tokens) || 0,
    tokensOut: Number(out?.usage?.output_tokens) || 0,
  };
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function generateImageBytesOnce(
  cfg: LlmConfig,
  prompt: string,
  aspectRatio: string,
  refImages: { mime: string; b64: string }[] = [],
): Promise<{ bytes: Uint8Array; mime: string; model: string }> {
  const imgModel = (Deno.env.get('CREATIVE_IMAGE_MODEL') || '').trim() || DEFAULT_IMAGE_MODELS[cfg.provider];
  if (cfg.provider === 'gemini') {
    const model = imgModel || 'gemini-3.1-flash-image';
    const vertexKey = (Deno.env.get('VERTEX_API_KEY') || '').trim();
    const endpoint = vertexKey
      ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(vertexKey)}`
      : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
    const parts: Json[] = [{ text: prompt }];
    for (const r of refImages.slice(0, 3)) parts.push({ inlineData: { mimeType: r.mime, data: r.b64 } });
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          imageConfig: { aspectRatio: ['1:1', '4:5', '9:16', '16:9'].includes(aspectRatio) ? aspectRatio : '4:5' },
        },
      }),
      signal: AbortSignal.timeout(60000),
    });
    const out = await res.json();
    if (!res.ok) {
      const msg = String(out?.error?.message || `Error de Gemini Imagen (HTTP ${res.status}).`);
      if (res.status === 429 && /free.?tier|quota/i.test(msg)) {
        const fatal = new Error('Tu GEMINI_API_KEY está en el plan gratuito sin cuota de generación de imágenes. Entrá a Google AI Studio (aistudio.google.com) → «Claim your monthly API credits» o vinculá facturación a ese proyecto.');
        (fatal as any).noRetry = true;
        throw fatal;
      }
      const err = new Error(msg);
      if ([429, 500, 502, 503, 504].includes(res.status)) (err as any).retryable = true;
      throw err;
    }
    const respParts: Json[] = out?.candidates?.[0]?.content?.parts || [];
    const imgPart = respParts.find(p => p?.inlineData?.data);
    if (!imgPart) throw new Error('Gemini no devolvió una imagen para ese prompt. Probá ajustando la descripción visual.');
    return {
      bytes: decodeBase64(String(imgPart.inlineData.data)),
      mime: String(imgPart.inlineData.mimeType || 'image/png'),
      model,
    };
  }

  if (cfg.provider === 'openai') {
    const model = imgModel || 'gpt-image-1';
    const size = aspectRatio === '1:1' ? '1024x1024' : aspectRatio === '16:9' ? '1536x1024' : '1024x1536';
    const res = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model, prompt, size, n: 1 }),
      signal: AbortSignal.timeout(60000),
    });
    const out = await res.json();
    if (!res.ok) {
      const err = new Error(out?.error?.message || `Error de OpenAI Imágenes (HTTP ${res.status}).`);
      if ([429, 500, 502, 503, 504].includes(res.status)) (err as any).retryable = true;
      throw err;
    }
    const b64 = out?.data?.[0]?.b64_json;
    if (!b64) throw new Error('OpenAI no devolvió los bytes de la imagen.');
    return { bytes: decodeBase64(b64), mime: 'image/png', model };
  }

  throw new Error(`El proveedor ${cfg.provider} no soporta generación de imágenes. Usá GEMINI_API_KEY o OPENAI_API_KEY.`);
}

async function generateImageBytes(
  cfg: LlmConfig,
  prompt: string,
  aspectRatio: string,
  refImages: { mime: string; b64: string }[] = [],
): Promise<{ bytes: Uint8Array; mime: string; model: string }> {
  try {
    return await generateImageBytesOnce(cfg, prompt, aspectRatio, refImages);
  } catch (e) {
    if ((e as any)?.retryable && !(e as any)?.noRetry) {
      await new Promise(r => setTimeout(r, 900 + Math.floor(Math.random() * 500)));
      return await generateImageBytesOnce(cfg, prompt, aspectRatio, refImages);
    }
    throw e;
  }
}

function brandContextText(client: Json, strategy: Json | null, product: Json | null, audience: Json | null): string {
  const parts = [`Marca/Cliente: ${client.name}${client.industry ? ` (${client.industry})` : ''}`];
  if (strategy) {
    parts.push(`Variante regional: ${strategy.locale_variant || 'es-AR'}`);
    if (strategy.summary) parts.push(`Resumen: ${strategy.summary}`);
    if (strategy.value_proposition) parts.push(`Propuesta de valor: ${strategy.value_proposition}`);
    if (strategy.tone_of_voice) parts.push(`Tono de voz: ${strategy.tone_of_voice}`);
    if (strategy.visual_style) parts.push(`Estilo visual: ${strategy.visual_style}`);
    if (strategy.dos) parts.push(`Qué sí:\n${strategy.dos}`);
    if (strategy.donts) parts.push(`Qué no:\n${strategy.donts}`);
    if (strategy.hashtags) parts.push(`Hashtags: ${strategy.hashtags}`);
    if (Array.isArray(strategy.content_pillars) && strategy.content_pillars.length) {
      parts.push(`Pilares: ${strategy.content_pillars.map((p: Json) => `${p.name} (${p.share_pct || 0}%)`).join(', ')}`);
    }
  }
  if (product) {
    parts.push(`Producto/Servicio: ${product.name}${product.price_text ? ` · ${product.price_text}` : ''}`);
    if (product.summary) parts.push(`Descripción producto: ${product.summary}`);
    if (Array.isArray(product.highlights) && product.highlights.length) {
      parts.push(`Beneficios clave: ${product.highlights.join(' | ')}`);
    }
  }
  if (audience) {
    parts.push(`Público objetivo: ${audience.name}${audience.description ? ` — ${audience.description}` : ''}`);
    if (Array.isArray(audience.pain_points) && audience.pain_points.length) {
      parts.push(`Dolores: ${audience.pain_points.join(' | ')}`);
    }
    if (Array.isArray(audience.desired_outcomes) && audience.desired_outcomes.length) {
      parts.push(`Escenarios deseados: ${audience.desired_outcomes.join(' | ')}`);
    }
    if (Array.isArray(audience.objections) && audience.objections.length) {
      parts.push(`Objeciones frecuentes: ${audience.objections.join(' | ')}`);
    }
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------- Handler principal
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  const url = Deno.env.get('SUPABASE_URL');
  const anon = Deno.env.get('SUPABASE_ANON_KEY');
  const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !anon || !service) return json({ error: 'El servidor no está configurado.' }, 500);

  const authH = req.headers.get('Authorization');
  if (!authH) return json({ error: 'No autorizado.' }, 401);

  const caller = createClient(url, anon, { global: { headers: { Authorization: authH } }, auth: { persistSession: false } });
  const { data: ctx, error: ctxError } = await caller.rpc('current_context');
  if (ctxError) return json({ error: ctxError.message }, 403);
  const tenant: string | undefined = ctx?.member?.tenant_id;
  const memberId: string | undefined = ctx?.member?.id;
  const perms: string[] = ctx?.permissions ?? [];
  if (!tenant || !memberId) return json({ error: 'No autorizado.' }, 401);

  let body: Json;
  try { body = await req.json(); } catch { return json({ error: 'El cuerpo no es un JSON válido.' }, 400); }

  const action = String(body.action || '');
  const clientId = String(body.client_id || '');
  if (!['research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose', 'generate_carousel_visual', 'generate_ad_pack', 'generate_post_pack', 'generate_story_pack', 'analyze_ad', 'clone_ad', 'generate_visual_image'].includes(action)) {
    return json({ error: 'Acción desconocida.' }, 400);
  }
  if (!UUID.test(clientId)) return json({ error: 'Falta elegir el cliente.' }, 400);

  const canStrategy = perms.includes('clientes:manage') || perms.includes('contenidos:manage');
  const canContent = perms.includes('contenidos:manage');
  if ((action === 'research_brand' || action === 'research_product') && !canStrategy) {
    return json({ error: 'No tenés permiso para editar la estrategia ni usar la investigación IA.' }, 403);
  }
  if (['suggest_headlines', 'generate_repurpose', 'generate_carousel_visual', 'generate_ad_pack', 'generate_post_pack', 'generate_story_pack', 'analyze_ad', 'clone_ad', 'generate_visual_image'].includes(action) && !canContent) {
    return json({ error: 'No tenés permiso para generar contenidos con IA.' }, 403);
  }

  const llm = resolveLlmConfig();
  if (!llm) {
    return json({
      error: 'El Estudio Creativo IA todavía no está configurado en este servidor: falta cargar CREATIVE_AI_API_KEY (+ CREATIVE_AI_PROVIDER) o OPENAI_API_KEY / GEMINI_API_KEY / XAI_API_KEY en los secretos de Supabase.',
    }, 503);
  }

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });

  // Validar que el cliente pertenece al tenant
  const { data: client, error: clErr } = await admin
    .from('client')
    .select('id, name, industry, website, is_internal')
    .eq('tenant_id', tenant)
    .eq('id', clientId)
    .maybeSingle();
  if (clErr || !client) return json({ error: 'El cliente no existe o no tenés acceso.' }, 404);
  if (client.is_internal) return json({ error: 'El cliente interno no usa el Estudio Creativo.' }, 400);

  // GF-08: Cuota IA por agencia antes de invocar proveedores pagos
  const maxJobsPerHour = Math.max(1, Number(Deno.env.get('CREATIVE_MAX_JOBS_PER_HOUR')) || 120);
  const { error: rateErr } = await admin.rpc('check_creative_rate_limit', {
    p_tenant_id: tenant,
    p_max_per_hour: maxJobsPerHour,
  });
  if (rateErr) {
    return json({ error: rateErr.message || 'Alcanzaste el límite de generaciones de IA por hora en tu agencia.' }, 429);
  }

  const logJob = async (status: 'done' | 'error', tokensIn = 0, tokensOut = 0, errMsg: string | null = null) => {
    await admin.from('creative_job').insert({
      tenant_id: tenant,
      member_id: memberId,
      client_id: clientId,
      kind: action,
      status,
      provider: llm.provider,
      model: llm.model,
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      error: errMsg ? errMsg.slice(0, 500) : null,
    });
  };

  try {
    const { data: strategy } = await admin
      .from('client_strategy')
      .select('*')
      .eq('tenant_id', tenant)
      .eq('client_id', clientId)
      .maybeSingle();

    if (action === 'research_brand') {
      const targetUrl = String(body.url || '').trim();
      const rawShots = Array.isArray(body.screenshots)
        ? body.screenshots.map((s: unknown) => String(s || '').trim()).filter((s: string) => /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(s)).slice(0, 3)
        : [];
      if (!targetUrl && !rawShots.length) {
        return json({ error: 'Pegá una URL pública https:// o subí hasta 3 capturas del perfil/feed de la marca.' }, 400);
      }

      let page: { finalUrl: string; title: string; description: string; colors: string[]; logoUrl: string | null; text: string } = {
        finalUrl: '', title: '', description: '', colors: [], logoUrl: null, text: '',
      };
      if (targetUrl) {
        try {
          page = await fetchPublicHtml(targetUrl);
        } catch (fetchErr) {
          if (!rawShots.length) throw fetchErr;
          page.finalUrl = targetUrl;
        }
      }
      const isSocialWall = /(?:^|\.)instagram\.com$|tiktok\.com$|facebook\.com$/i.test((() => { try { return new URL(page.finalUrl || targetUrl).hostname; } catch { return ''; } })());
      if (isSocialWall && page.text.length < 180 && !page.description && !rawShots.length) {
        return json({
          error: 'Instagram/Meta bloquea la lectura pública sin sesión. Adjuntá 1 a 3 capturas del perfil o feed abajo para que la IA analice paleta, estética, tono y servicios con visión.',
        }, 400);
      }

      const sys = `Sos un estratega senior de marketing y dirección de arte para agencias digitales.
Analizá el contenido web y/o las capturas visuales provistas (ej. perfil y grilla de Instagram o sitio oficial) y devolvé ÚNICAMENTE un JSON válido en español (adaptado a la variante regional detectada o es-AR por defecto) con esta estructura exacta:
{
  "summary": "string (resumen del negocio)",
  "value_proposition": "string",
  "tone_of_voice": "string (personalidad, registro y ejemplo)",
  "visual_style": "string (descripción detallada de estética, iluminación, composición y estilo fotográfico/gráfico)",
  "locale_variant": "es-AR | es-MX | es-CO | es-ES | es-419 | en-US | pt-BR",
  "brand_colors": [{ "name": "string", "hex": "#RRGGBB", "usage": "string" }],
  "typography": [{ "name": "string", "usage": "string", "url": "" }],
  "dos": "string (una idea por línea empezando con - )",
  "donts": "string (una idea por línea empezando con - )",
  "hashtags": "string",
  "content_pillars": [{ "name": "string", "description": "string", "share_pct": 25 }],
  "audiences": [{ "name": "string", "description": "string", "pain_points": ["string"], "desired_outcomes": ["string"], "objections": ["string"] }],
  "products": [{ "name": "string", "summary": "string", "price_text": "string", "highlights": ["string"] }]
}
Reglas: hasta 6 colores con hex válido #RRGGBB (extraídos fielmente del logo/feed si hay capturas), hasta 4 pilares sumando <= 100, hasta 6 públicos, hasta 6 productos o servicios detectados.`;
      const usr = [
        `Cliente: ${client.name}${client.industry ? ` (${client.industry})` : ''}`,
        page.finalUrl ? `URL: ${page.finalUrl}` : '',
        page.title ? `Título: ${page.title}` : '',
        page.description ? `Meta descripción: ${page.description}` : '',
        page.colors.length ? `Colores hex detectados en CSS: ${page.colors.join(', ')}` : '',
        rawShots.length ? `Se adjuntan ${rawShots.length} captura(s) visuales de la marca/redes: extraé paleta exacta, identidad visual, tono, servicios/productos y audiencia.` : '',
        page.text ? `\nTexto extraído:\n${page.text}` : '',
      ].filter(Boolean).join('\n');
      const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr, rawShots.length ? rawShots : undefined);
      // Sanitizar colores hex válidos
      if (Array.isArray(data.brand_colors)) {
        data.brand_colors = data.brand_colors
          .filter((c: Json) => c && /^#[0-9a-f]{6}$/i.test(String(c.hex || '')))
          .slice(0, 8)
          .map((c: Json) => ({ name: String(c.name || 'Color').slice(0, 60), hex: String(c.hex).toUpperCase(), usage: String(c.usage || '').slice(0, 120) }));
      }
      if (page.logoUrl && !isSocialWall) data.logo_url = page.logoUrl;
      await logJob('done', tokensIn, tokensOut);
      return json({ research: data, source_url: page.finalUrl || targetUrl || null, provider: llm.provider, model: llm.model });
    }

    if (action === 'research_product') {
      const productId = String(body.product_id || '');
      if (!UUID.test(productId)) return json({ error: 'Falta elegir el producto.' }, 400);
      const { data: product } = await admin
        .from('client_product')
        .select('*')
        .eq('tenant_id', tenant)
        .eq('client_id', clientId)
        .eq('id', productId)
        .maybeSingle();
      if (!product) return json({ error: 'El producto no existe.' }, 404);

      let extraWeb = '';
      if (product.url) {
        try {
          const p = await fetchPublicHtml(product.url);
          extraWeb = `\nContenido de la página del producto (${p.finalUrl}):\n${p.text.slice(0, 5000)}`;
        } catch { /* opcional: seguimos con la ficha cargada */ }
      }
      const sys = `Sos un estratega de crecimiento y research de audiencias.
Devolvé ÚNICAMENTE un JSON válido: { "audiences": [{ "name": "string", "description": "string", "pain_points": ["string"], "desired_outcomes": ["string"], "objections": ["string"] }] }
Generá entre 3 y 5 públicos específicos y accionables para el producto, con 3 dolores, 3 escenarios deseados y 3 objeciones cada uno, en la variante regional de la marca.`;
      const usr = brandContextText(client, strategy, product, null) + extraWeb;
      const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr);
      const audiences = Array.isArray(data.audiences) ? data.audiences.slice(0, 5) : [];
      await logJob('done', tokensIn, tokensOut);
      return json({ audiences, product_id: productId, provider: llm.provider, model: llm.model });
    }

    if (action === 'suggest_headlines') {
      const topic = String(body.topic || '').trim();
      if (!topic) return json({ error: 'Escribí un tema u objetivo para proponer titulares.' }, 400);
      const count = Math.max(5, Math.min(25, Number(body.count) || 25));
      let product: Json | null = null;
      if (body.product_id && UUID.test(String(body.product_id))) {
        const { data } = await admin.from('client_product').select('*').eq('tenant_id', tenant).eq('client_id', clientId).eq('id', body.product_id).maybeSingle();
        product = data;
      }
      const { data: auds } = await admin.from('client_audience').select('name, pain_points, desired_outcomes').eq('tenant_id', tenant).eq('client_id', clientId).eq('approved', true).limit(6);
      const audSummary = (auds || []).map((a: Json) => `- ${a.name}: dolores ${(a.pain_points || []).slice(0, 2).join('; ')}`).join('\n');

      const sys = `Sos un director creativo y copywriter experto en contenidos orgánicos y de performance.
Devolvé ÚNICAMENTE un JSON válido: { "headlines": [{ "title": "string", "brief": "string", "angle": "practical_guide | contrarian | storytelling | comparison | listicle | case_study", "recommended_format": "x_thread | carousel | image_post | text_post | video_script | blog_article | newsletter" }] }
Generá exactamente ${count} titulares concretos, sin humo, variados en ángulo y formato, respetando la variante regional de la marca.`;
      const usr = `${brandContextText(client, strategy, product, null)}\n${audSummary ? `Públicos aprobados:\n${audSummary}\n` : ''}\nTema / objetivo: ${topic}`;
      const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr);
      const headlines = Array.isArray(data.headlines) ? data.headlines.slice(0, count) : [];
      await logJob('done', tokensIn, tokensOut);
      return json({ headlines, provider: llm.provider, model: llm.model });
    }

    if (action === 'generate_repurpose') {
      const sourceKind = String(body.source_kind || 'free');
      if (!['free', 'url', 'product', 'headline'].includes(sourceKind)) return json({ error: 'Tipo de origen inválido.' }, 400);
      const title = String(body.title || '').trim();
      if (!title || title.length > 240) return json({ error: 'Escribí un título o idea (hasta 240 caracteres).' }, 400);
      const brief = String(body.brief || '').trim().slice(0, 4000) || null;
      const angle = String(body.angle || 'auto').trim().slice(0, 40) || 'auto';
      const sourceUrl = body.source_url ? String(body.source_url).trim() : null;

      let articleExcerpt = '';
      let verifiedSourceUrl: string | null = null;
      if (sourceKind === 'url') {
        if (!sourceUrl) return json({ error: 'Pegá la URL de la noticia o artículo (https://).' }, 400);
        const p = await fetchPublicHtml(sourceUrl);
        verifiedSourceUrl = p.finalUrl;
        articleExcerpt = `\nArtículo fuente (${p.finalUrl})\nTítulo original: ${p.title}\nTexto:\n${p.text.slice(0, 8000)}`;
      } else if (sourceUrl) {
        await assertSafePublicUrl(sourceUrl);
        verifiedSourceUrl = sourceUrl;
      }

      let product: Json | null = null;
      if (body.product_id && UUID.test(String(body.product_id))) {
        const { data } = await admin.from('client_product').select('*').eq('tenant_id', tenant).eq('client_id', clientId).eq('id', body.product_id).maybeSingle();
        product = data;
      }
      let audience: Json | null = null;
      if (body.audience_id && UUID.test(String(body.audience_id))) {
        const { data } = await admin.from('client_audience').select('*').eq('tenant_id', tenant).eq('client_id', clientId).eq('id', body.audience_id).maybeSingle();
        audience = data;
      }

      const sys = `Sos el motor creativo de una agencia digital. A partir de UNA idea, devolvé los 7 formatos listos para publicar en JSON estricto, respetando la voz de la marca, su variante regional y los dolores/objeciones del público.
Estructura JSON exacta:
{
  "outputs": {
    "x_thread": { "channel": "x", "format": "post", "title": "string", "copy": "string", "tweets": ["tweet 1 (<=280 chars)", "tweet 2", "tweet 3", "tweet 4", "tweet 5"] },
    "carousel": { "channel": "instagram", "format": "carousel", "title": "string", "copy": "caption de Instagram", "slides": [{ "headline": "string", "body": "string", "visual_note": "string" }] },
    "image_post": { "channel": "instagram", "format": "post", "title": "string", "copy": "string", "visual_note": "string" },
    "text_post": { "channel": "linkedin", "format": "post", "title": "string", "copy": "string" },
    "video_script": { "channel": "tiktok", "format": "reel", "title": "string", "copy": "caption corto", "hook": "gancho 3s", "scenes": [{ "beat": "0-3s", "spoken": "string", "visual": "string" }] },
    "blog_article": { "channel": "blog", "format": "article", "title": "string", "copy": "artículo estructurado en markdown simple", "meta_description": "string (<=160 chars)", "keywords": ["string"] },
    "newsletter": { "channel": "email", "format": "newsletter", "title": "string", "subject": "asunto <=50 chars", "preview_text": "string", "copy": "cuerpo del email" }
  }
}`;
      const usr = `${brandContextText(client, strategy, product, audience)}\n\nIdea / título: ${title}\nÁngulo: ${angle}${brief ? `\nBrief / contexto: ${brief}` : ''}${articleExcerpt}`;
      const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr);
      const outputs = data?.outputs && typeof data.outputs === 'object' ? data.outputs : {};

      const { data: saved, error: saveErr } = await admin
        .from('content_idea')
        .insert({
          tenant_id: tenant,
          client_id: clientId,
          product_id: product?.id || null,
          audience_id: audience?.id || null,
          source_kind: sourceKind,
          source_url: verifiedSourceUrl,
          angle,
          title,
          brief,
          outputs,
          created_by: memberId,
        })
        .select('*')
        .single();
      if (saveErr) throw new Error(saveErr.message);

      await logJob('done', tokensIn, tokensOut);
      return json({ idea: saved, provider: llm.provider, model: llm.model });
    }

    if (['generate_carousel_visual', 'generate_ad_pack', 'generate_post_pack', 'generate_story_pack'].includes(action)) {
      const breakBrand = Boolean(body.break_brand_aesthetic);
      const defaultRatio = action === 'generate_story_pack' ? '9:16' : '4:5';
      const ratio = ['1:1', '4:5', '9:16', '16:9'].includes(String(body.aspect_ratio)) ? String(body.aspect_ratio) : defaultRatio;
      const rawAssets = Array.isArray(body.asset_ids) ? body.asset_ids.filter((x: unknown) => UUID.test(String(x))) : [];
      let assets: Json[] = [];
      if (rawAssets.length) {
        const { data: aRows } = await admin.from('creative_asset').select('*').eq('tenant_id', tenant).eq('client_id', clientId).in('id', rawAssets);
        assets = aRows || [];
      }
      let product: Json | null = null;
      if (body.product_id && UUID.test(String(body.product_id))) {
        const { data } = await admin.from('client_product').select('*').eq('tenant_id', tenant).eq('client_id', clientId).eq('id', body.product_id).maybeSingle();
        product = data;
      }
      let audience: Json | null = null;
      if (body.audience_id && UUID.test(String(body.audience_id))) {
        const { data } = await admin.from('client_audience').select('*').eq('tenant_id', tenant).eq('client_id', clientId).eq('id', body.audience_id).maybeSingle();
        audience = data;
      }
      const assetBlock = assets.length
        ? `\nActivos creativos seleccionados como referencia visual:\n${assets.map((a: Json) => `- [${a.kind}] ${a.name}: ${a.description || ''} ${(a.tags || []).join(', ')}`).join('\n')}`
        : '';
      const styleDirective = breakBrand
        ? 'IMPORTANTE: ROMPER ESTÉTICA INSTITUCIONAL. Usar estilo nativo/UGC, alto contraste, estética disruptiva (notas adhesivas, captura nativa, luz cruda real, colores llamativos fuera de la paleta corporativa) para frenar el scroll.'
        : 'Respetar estrictamente la estética institucional, tipografía, estilo visual y colores de marca de la estrategia.';

      if (action === 'generate_carousel_visual') {
        const title = String(body.title || '').trim();
        if (!title || title.length > 240) return json({ error: 'Escribí un título para el carrusel visual.' }, 400);
        const slideCount = Math.max(3, Math.min(8, Number(body.slide_count) || 5));
        const sys = `Sos director de arte senior especializado en carruseles de alto guardado.
${styleDirective}
Devolvé ÚNICAMENTE un JSON válido:
{
  "items": [
    { "index": 1, "headline": "string corto", "body": "string conciso", "visual_prompt": "prompt detallado para generar o producir la lámina", "style_note": "composición y tipografía", "bg_hex": "#RRGGBB", "accent_hex": "#RRGGBB" }
  ]
}
Generá exactamente ${slideCount} láminas para relación de aspecto ${ratio}.`;
        const usr = `${brandContextText(client, strategy, product, audience)}${assetBlock}\n\nTema del carrusel: ${title}${body.brief ? `\nContexto: ${String(body.brief).slice(0, 2000)}` : ''}`;
        const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr);
        const items = Array.isArray(data.items) ? data.items.slice(0, 10) : [];
        const { data: saved, error: saveErr } = await admin.from('creative_pack').insert({
          tenant_id: tenant, client_id: clientId, product_id: product?.id || null, audience_id: audience?.id || null,
          idea_id: body.idea_id && UUID.test(String(body.idea_id)) ? body.idea_id : null,
          kind: 'carousel_visual', title, funnel_stage: 'all', break_brand_aesthetic: breakBrand,
          aspect_ratio: ratio, asset_ids: assets.map((a: Json) => a.id), items, created_by: memberId,
        }).select('*').single();
        if (saveErr) throw new Error(saveErr.message);
        await logJob('done', tokensIn, tokensOut);
        return json({ pack: saved, provider: llm.provider, model: llm.model });
      }

      if (action === 'generate_post_pack') {
        const title = String(body.title || '').trim();
        if (!title || title.length > 240) return json({ error: 'Escribí un título o tema para el post.' }, 400);
        const channel = ['instagram', 'facebook', 'linkedin'].includes(String(body.channel)) ? String(body.channel) : 'instagram';
        const postCount = Math.max(1, Math.min(6, Number(body.post_count) || 3));
        const sys = `Sos director creativo y social media strategist senior especializado en posts orgánicos visuales para ${channel}.
${styleDirective}
Devolvé ÚNICAMENTE un JSON válido:
{
  "items": [
    { "index": 1, "channel": "${channel}", "format_hint": "Post editorial | Post producto | Post prueba social | Tip rápido", "headline": "titular corto para la pieza visual <= 60 chars", "caption": "caption completo listo para publicar con saltos de línea, valor real y cierre conversacional", "hashtags": "#Hashtag1 #Hashtag2 #Hashtag3", "cta": "llamado a la acción orgánico breve (opcional)", "visual_prompt": "escena/composición fotográfica o gráfica detallada para generar la imagen con IA", "style_note": "composición y tipografía", "bg_hex": "#RRGGBB", "accent_hex": "#RRGGBB" }
  ]
}
Generá exactamente ${postCount} ${postCount === 1 ? 'post visual distinto' : 'variantes de posts visuales distintos'} para formato ${ratio} en ${channel}, en la variante regional de la marca.`;
        const usr = `${brandContextText(client, strategy, product, audience)}${assetBlock}\n\nTema del post: ${title}${body.brief ? `\nIndicaciones: ${String(body.brief).slice(0, 2000)}` : ''}`;
        const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr);
        const items = (Array.isArray(data.items) ? data.items.slice(0, 6) : []).map((it: Json, i: number) => ({
          ...it,
          index: i + 1,
          channel: ['instagram', 'facebook', 'linkedin'].includes(String(it?.channel)) ? String(it.channel) : channel,
        }));
        const { data: saved, error: saveErr } = await admin.from('creative_pack').insert({
          tenant_id: tenant, client_id: clientId, product_id: product?.id || null, audience_id: audience?.id || null,
          idea_id: body.idea_id && UUID.test(String(body.idea_id)) ? body.idea_id : null,
          kind: 'post_pack', title, funnel_stage: 'all', break_brand_aesthetic: breakBrand,
          aspect_ratio: ratio, asset_ids: assets.map((a: Json) => a.id), items, created_by: memberId,
        }).select('*').single();
        if (saveErr) throw new Error(saveErr.message);
        await logJob('done', tokensIn, tokensOut);
        return json({ pack: saved, provider: llm.provider, model: llm.model });
      }

      if (action === 'generate_story_pack') {
        const title = String(body.title || '').trim();
        if (!title || title.length > 240) return json({ error: 'Escribí un título o tema para la secuencia de historias.' }, 400);
        const storyCount = Math.max(3, Math.min(8, Number(body.story_count) || 4));
        const sys = `Sos estratega creativo especializado en secuencias de Historias (Instagram / Facebook Stories) con alta retención e interacción.
${styleDirective}
Regla de originalidad: las Historias NO son posts de feed reciclados ni placas corporativas repetitivas. Cada historia tiene que proponer un ángulo fresco, cotidiano y nativo de Stories (POV en primera persona, detalle macro, mito vs. realidad, checklist exprés, detrás de escena real, contexto local/estacional) con composiciones visuales variadas entre sí.
Devolvé ÚNICAMENTE un JSON válido:
{
  "items": [
    { "index": 1, "frame_role": "Gancho | Desarrollo | Prueba social | Interacción | Cierre / CTA", "headline": "texto principal muy corto en pantalla <= 50 chars", "body": "bajada corta legible en 1-2 líneas <= 110 chars", "sticker": "sticker interactivo sugerido (Encuesta, Quiz, Caja de preguntas, Slider, Link, etc.)", "cta": "acción corta (ej. Respondé INFO, Tocá el link)", "visual_prompt": "escena vertical ${ratio} original y distinta a un post tradicional, dejando aire limpio arriba (15%) y abajo (20%) para respetar zonas seguras de Stories", "style_note": "jerarquía visual vertical y ubicación del sticker", "bg_hex": "#RRGGBB", "accent_hex": "#RRGGBB" }
  ]
}
Generá una secuencia coherente de exactamente ${storyCount} historias verticales (${ratio}) con ritmo narrativo y variedad visual real entre cada placa, en la variante regional de la marca.`;
        const usr = `${brandContextText(client, strategy, product, audience)}${assetBlock}\n\nTema de las historias: ${title}${body.brief ? `\nIndicaciones: ${String(body.brief).slice(0, 2000)}` : ''}`;
        const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr);
        const items = (Array.isArray(data.items) ? data.items.slice(0, 8) : []).map((it: Json, i: number) => ({ ...it, index: i + 1 }));
        const { data: saved, error: saveErr } = await admin.from('creative_pack').insert({
          tenant_id: tenant, client_id: clientId, product_id: product?.id || null, audience_id: audience?.id || null,
          idea_id: body.idea_id && UUID.test(String(body.idea_id)) ? body.idea_id : null,
          kind: 'story_pack', title, funnel_stage: 'all', break_brand_aesthetic: breakBrand,
          aspect_ratio: ratio, asset_ids: assets.map((a: Json) => a.id), items, created_by: memberId,
        }).select('*').single();
        if (saveErr) throw new Error(saveErr.message);
        await logJob('done', tokensIn, tokensOut);
        return json({ pack: saved, provider: llm.provider, model: llm.model });
      }

      // generate_ad_pack (TOFU / MOFU / BOFU)
      const stage = ['all', 'tofu', 'mofu', 'bofu'].includes(String(body.funnel_stage)) ? String(body.funnel_stage) : 'all';
      const title = String(body.title || '').trim() || `Pack de Ads ${stage === 'all' ? 'TOFU / MOFU / BOFU' : stage.toUpperCase()} · ${product?.name || client.name}`;
      const stagesTxt = stage === 'all' ? '2 anuncios TOFU (descubrimiento/dolor), 2 anuncios MOFU (prueba/comparativa) y 2 anuncios BOFU (oferta/objeción/cierre)' : `4 anuncios enfocados en ${stage.toUpperCase()}`;
      const sys = `Sos estratega creativo de performance Ads (Meta / TikTok).
${styleDirective}
Devolvé ÚNICAMENTE un JSON válido:
{
  "items": [
    { "stage": "tofu | mofu | bofu", "hook": "gancho visual/texto 3s", "primary_text": "texto principal <= 220 chars", "headline": "titular <= 55 chars", "cta": "llamado a la acción", "visual_prompt": "escena/foto detallada incluyendo activos seleccionados", "format_hint": "Imagen estática | Reel UGC | Carrusel comparativo", "bg_hex": "#RRGGBB", "accent_hex": "#RRGGBB" }
  ]
}
Generá ${stagesTxt} para formato ${ratio}, en la variante regional de la marca.`;
      const usr = `${brandContextText(client, strategy, product, audience)}${assetBlock}\n\nObjetivo / campaña: ${title}${body.brief ? `\nNotas: ${String(body.brief).slice(0, 2000)}` : ''}`;
      const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr);
      const items = Array.isArray(data.items) ? data.items.slice(0, 12) : [];
      const { data: saved, error: saveErr } = await admin.from('creative_pack').insert({
        tenant_id: tenant, client_id: clientId, product_id: product?.id || null, audience_id: audience?.id || null,
        kind: 'ad_pack', title: title.slice(0, 240), funnel_stage: stage, break_brand_aesthetic: breakBrand,
        aspect_ratio: ratio, asset_ids: assets.map((a: Json) => a.id), items, created_by: memberId,
      }).select('*').single();
      if (saveErr) throw new Error(saveErr.message);
      await logJob('done', tokensIn, tokensOut);
      return json({ pack: saved, provider: llm.provider, model: llm.model });
    }

    if (action === 'analyze_ad') {
      const imgInput = String(body.image_data_url || body.image_url || '').trim() || undefined;
      if (imgInput && !imgInput.startsWith('data:image/')) await assertSafePublicUrl(imgInput);
      const adCopy = String(body.ad_copy || '').trim();
      if (!imgInput && !adCopy) return json({ error: 'Subí una imagen del anuncio o pegá su copy para analizarlo.' }, 400);
      const sys = `Sos un director creativo de performance ads experto en deconstruir anuncios ganadores (Meta / TikTok).
Analizá la imagen y/o el copy del anuncio y devolvé ÚNICAMENTE un JSON válido en español:
{
  "analysis": {
    "hook_type": "string (ej. Pregunta de dolor, Comparativa antes/después, UGC directo, Oferta con urgencia)",
    "visual_structure": "string (composición, plano, foco visual)",
    "layout_pattern": "string (jerarquía de texto e imagen)",
    "persuasion_angle": "string (qué sesgo o motivación activa)",
    "color_contrast": "string (contraste y lectura rápida)",
    "why_it_works": "string (por qué frena el scroll y convierte)",
    "cta_pattern": "string (cómo cierra la acción)"
  },
  "suggested_stage": "tofu | mofu | bofu"
}`;
      const usr = `Marca de referencia: ${body.brand_name || 'No indicada'}\nRubro: ${body.industry || 'General'}\nCopy original:\n${adCopy || '(solo imagen)'}`;
      const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr, imgInput);
      await logJob('done', tokensIn, tokensOut);
      return json({ analysis: data.analysis || data, suggested_stage: data.suggested_stage || 'tofu', provider: llm.provider, model: llm.model });
    }

    if (action === 'clone_ad') {
      let refRow: Json | null = null;
      if (body.reference_id && UUID.test(String(body.reference_id))) {
        const { data } = await admin.from('ad_reference').select('*').eq('tenant_id', tenant).eq('id', body.reference_id).maybeSingle();
        refRow = data;
      }
      const imgInput = String(body.image_data_url || body.image_url || refRow?.image_url || '').trim() || undefined;
      if (imgInput && !imgInput.startsWith('data:image/')) await assertSafePublicUrl(imgInput);
      const adCopy = String(body.ad_copy || refRow?.ad_copy || '').trim();
      const analysis = body.analysis || refRow?.analysis || null;
      if (!imgInput && !adCopy && !analysis) return json({ error: 'Elegí un anuncio de la biblioteca o subí uno para clonar.' }, 400);

      const targetFormat = ['ad', 'post', 'carousel', 'story'].includes(String(body.target_format)) ? String(body.target_format) : 'ad';
      const breakBrand = Boolean(body.break_brand_aesthetic);
      const defaultCloneRatio = targetFormat === 'story' ? '9:16' : '4:5';
      const ratio = ['1:1', '4:5', '9:16', '16:9'].includes(String(body.aspect_ratio)) ? String(body.aspect_ratio) : defaultCloneRatio;
      const rawAssets = Array.isArray(body.asset_ids) ? body.asset_ids.filter((x: unknown) => UUID.test(String(x))) : [];
      let assets: Json[] = [];
      if (rawAssets.length) {
        const { data: aRows } = await admin.from('creative_asset').select('*').eq('tenant_id', tenant).eq('client_id', clientId).in('id', rawAssets);
        assets = aRows || [];
      }
      let product: Json | null = null;
      if (body.product_id && UUID.test(String(body.product_id))) {
        const { data } = await admin.from('client_product').select('*').eq('tenant_id', tenant).eq('client_id', clientId).eq('id', body.product_id).maybeSingle();
        product = data;
      }
      let audience: Json | null = null;
      if (body.audience_id && UUID.test(String(body.audience_id))) {
        const { data } = await admin.from('client_audience').select('*').eq('tenant_id', tenant).eq('client_id', clientId).eq('id', body.audience_id).maybeSingle();
        audience = data;
      }
      const assetBlock = assets.length
        ? `\nActivos creativos del cliente:\n${assets.map((a: Json) => `- [${a.kind}] ${a.name}: ${a.description || ''}`).join('\n')}`
        : '';
      const styleDirective = breakBrand
        ? 'Romper estética institucional: mantener el estilo nativo/disruptivo de alto contraste de la pieza ganadora.'
        : 'Adaptar la estructura ganadora a la paleta y estilo visual del cliente sin perder claridad ni gancho.';

      const cloneSysByFormat: Record<string, string> = {
        ad: `Sos estratega creativo experto en recrear anuncios ganadores adaptándolos 100 % a otra marca (nunca copiar textos literales de la competencia: replicar la estructura, ritmo y psicología).
${styleDirective}
Devolvé ÚNICAMENTE un JSON válido:
{
  "items": [
    { "stage": "tofu | mofu | bofu", "hook": "string", "primary_text": "string <= 240 chars", "headline": "string <= 55 chars", "cta": "string", "visual_prompt": "descripción exacta de la nueva pieza adaptada", "format_hint": "string", "bg_hex": "#RRGGBB", "accent_hex": "#RRGGBB" }
  ]
}
Generá 3 variantes adaptadas (1 fiel a la estructura ganadora, 1 más directa a objeciones, 1 con giro creativo) en formato ${ratio}.`,
        post: `Sos director creativo de redes sociales experto en adaptar la estructura y gancho de piezas ganadoras en posts orgánicos de alto alcance para Instagram (nunca copiar textos literales).
${styleDirective}
Devolvé ÚNICAMENTE un JSON válido:
{
  "items": [
    { "index": 1, "channel": "instagram", "format_hint": "string", "headline": "titular visual <= 60 chars", "caption": "caption completo listo para publicar", "hashtags": "#Hashtag1 #Hashtag2", "cta": "llamado a la acción breve", "visual_prompt": "descripción exacta de la nueva imagen adaptada", "bg_hex": "#RRGGBB", "accent_hex": "#RRGGBB" }
  ]
}
Generá 3 posts orgánicos adaptados en formato ${ratio}.`,
        carousel: `Sos director de arte experto en adaptar el ángulo y estructura de una pieza ganadora en un carrusel visual de 5 láminas de alto guardado (nunca copiar textos literales).
${styleDirective}
Devolvé ÚNICAMENTE un JSON válido:
{
  "items": [
    { "index": 1, "headline": "titular corto de la lámina", "body": "texto conciso", "visual_prompt": "descripción visual detallada para generar la lámina", "style_note": "composición", "bg_hex": "#RRGGBB", "accent_hex": "#RRGGBB" }
  ]
}
Generá exactamente 5 láminas adaptadas en formato ${ratio}.`,
        story: `Sos estratega de Instagram Stories experto en adaptar el gancho y psicología de una pieza ganadora en una secuencia vertical de 4 Historias (nunca copiar textos literales).
${styleDirective}
Devolvé ÚNICAMENTE un JSON válido:
{
  "items": [
    { "index": 1, "frame_role": "Gancho | Desarrollo | Interacción | Cierre / CTA", "headline": "texto principal corto <= 50 chars", "body": "bajada corta <= 110 chars", "sticker": "sticker interactivo sugerido", "cta": "acción breve", "visual_prompt": "escena vertical ${ratio} respetando zonas seguras superior e inferior de Stories", "style_note": "composición vertical", "bg_hex": "#RRGGBB", "accent_hex": "#RRGGBB" }
  ]
}
Generá exactamente 4 historias adaptadas en formato ${ratio}.`,
      };
      const sys = cloneSysByFormat[targetFormat];
      const usr = `${brandContextText(client, strategy, product, audience)}${assetBlock}\n\nPieza ganadora de referencia:\nMarca ref: ${refRow?.brand_name || body.brand_name || 'Referencia'}\nCopy ref: ${adCopy || '(visual)'}\nAnálisis estructural: ${JSON.stringify(analysis || {})}`;
      const { data, tokensIn, tokensOut } = await callLlmJson(llm, sys, usr, imgInput);
      const items = (Array.isArray(data.items) ? data.items.slice(0, 8) : []).map((it: Json, i: number) => ({
        ...it,
        index: it?.index ?? (i + 1),
        target_format: targetFormat,
      }));
      const title = String(body.title || '').trim() || `Clon adaptado · ${refRow?.title || body.brand_name || client.name}`;
      const { data: saved, error: saveErr } = await admin.from('creative_pack').insert({
        tenant_id: tenant, client_id: clientId, product_id: product?.id || null, audience_id: audience?.id || null,
        reference_id: refRow?.id || null, kind: 'ad_clone', title: title.slice(0, 240),
        funnel_stage: refRow?.funnel_stage || 'tofu', break_brand_aesthetic: breakBrand,
        aspect_ratio: ratio, asset_ids: assets.map((a: Json) => a.id), items, created_by: memberId,
      }).select('*').single();
      if (saveErr) throw new Error(saveErr.message);
      await logJob('done', tokensIn, tokensOut);
      return json({ pack: saved, provider: llm.provider, model: llm.model });
    }

    if (action === 'generate_visual_image') {
      const packId = String(body.pack_id || '');
      const itemIndex = Number(body.item_index);
      if (!UUID.test(packId)) return json({ error: 'Falta el pack visual.' }, 400);
      if (!Number.isInteger(itemIndex) || itemIndex < 0) return json({ error: 'Índice de lámina/anuncio inválido.' }, 400);

      const { data: pack } = await admin
        .from('creative_pack')
        .select('*')
        .eq('tenant_id', tenant)
        .eq('client_id', clientId)
        .eq('id', packId)
        .maybeSingle();
      if (!pack) return json({ error: 'El pack visual no existe.' }, 404);
      const items: Json[] = Array.isArray(pack.items) ? [...pack.items] : [];
      const rawItem = items[itemIndex];
      if (!rawItem) return json({ error: 'No se encontró esa lámina o anuncio en el pack.' }, 404);

      // Aplicar parches locales editados antes de generar para no perder ni pisar textos sin guardar
      const rawPatch = body.item_patch && typeof body.item_patch === 'object' ? body.item_patch as Json : {};
      const editableKeys = ['headline', 'body', 'primary_text', 'caption', 'hashtags', 'hook', 'cta', 'sticker', 'visual_prompt'] as const;
      const mergedItem: Json = { ...rawItem };
      for (const k of editableKeys) {
        if (typeof rawPatch[k] === 'string') mergedItem[k] = rawPatch[k].slice(0, 2200);
      }
      if (typeof body.prompt === 'string' && body.prompt.trim()) mergedItem.visual_prompt = body.prompt.trim().slice(0, 2000);
      const item = mergedItem;
      const refinement = String(body.refinement || '').trim().slice(0, 500);

      // Cargar imágenes de referencia en paralelo (Storage o URL pública https:// como logo auto-detectado)
      const assetIds = Array.isArray(pack.asset_ids) ? pack.asset_ids.filter((x: unknown) => UUID.test(String(x))) : [];
      let refImages: { mime: string; b64: string }[] = [];
      if (assetIds.length) {
        const { data: aRows } = await admin.from('creative_asset').select('storage_path, image_url').eq('tenant_id', tenant).eq('client_id', clientId).in('id', assetIds);
        const bytesToB64 = (arr: Uint8Array) => {
          let bin = '';
          const CHUNK = 0x8000;
          for (let i = 0; i < arr.length; i += CHUNK) {
            bin += String.fromCharCode(...arr.subarray(i, i + CHUNK));
          }
          return btoa(bin);
        };
        const expectedPrefix = `${tenant}/${clientId}/`;
        const fetched = await Promise.all((aRows || []).slice(0, 3).map(async (a: Json) => {
          try {
            if (a.storage_path) {
              const sp = String(a.storage_path).trim();
              if (!sp.startsWith(expectedPrefix) || /(^|\/)\.\.(\/|$)/.test(sp) || sp.includes('\\')) {
                return null;
              }
              const { data: blob } = await caller.storage.from('creative-assets').download(sp);
              if (blob) {
                const mime = (blob.type || 'image/png').split(';')[0].trim().toLowerCase();
                if (!/^image\/(png|jpeg|jpg|webp)$/.test(mime)) return null;
                const arr = new Uint8Array(await blob.arrayBuffer());
                if (arr.byteLength > 0 && arr.byteLength <= 4 * 1024 * 1024) {
                  return { mime: mime === 'image/jpg' ? 'image/jpeg' : mime, b64: bytesToB64(arr) };
                }
              }
            } else if (a.image_url && /^https:\/\//i.test(String(a.image_url))) {
              const safeImg = await fetchSafePublicImage(String(a.image_url), 4 * 1024 * 1024);
              if (safeImg) {
                return { mime: safeImg.mime, b64: bytesToB64(safeImg.bytes) };
              }
            }
          } catch { /* seguir sin esa referencia */ }
          return null;
        }));
        refImages = fetched.filter(Boolean) as { mime: string; b64: string }[];
      }

      const logicalFmt = pack.kind === 'carousel_visual' ? 'carousel'
        : pack.kind === 'post_pack' ? 'post'
        : pack.kind === 'story_pack' ? 'story'
        : (pack.kind === 'ad_clone' && ['ad', 'post', 'carousel', 'story'].includes(String(item.target_format || '')) ? String(item.target_format) : 'ad');
      const styleLine = pack.break_brand_aesthetic
        ? 'Estilo nativo/UGC de alto contraste, auténtico, hecho para frenar el scroll (sin estética corporativa rígida).'
        : `Respetar la identidad visual de ${client.name}${strategy?.visual_style ? `: ${strategy.visual_style}` : ''}.`;
      const headline = String(item.headline || item.hook || pack.title || '').trim();
      const subtext = String(
        logicalFmt === 'carousel' || logicalFmt === 'story' ? (item.body || '')
          : logicalFmt === 'post' ? (item.style_note || '')
          : (item.primary_text || ''),
      ).trim();
      const visualPrompt = String(body.prompt || item.visual_prompt || '').trim();
      const openingLine = logicalFmt === 'story'
        ? `Creá una placa vertical original de Historia para Instagram/Facebook Stories (${pack.aspect_ratio || '9:16'}) para la marca ${client.name}. Usá las imágenes de referencia solo para identidad/logo y proponé una composición fotográfica fresca y nativa de Stories (sin copiar layouts de posts de feed). Dejá margen limpio en el 15 % superior y el 20 % inferior para respetar las zonas seguras de Stories (sin dibujar stickers falsos ni interfaz del teléfono).`
        : logicalFmt === 'carousel'
          ? `Creá la lámina ${itemIndex + 1} de ${items.length} de un carrusel visual editorial para redes sociales (${pack.aspect_ratio || '4:5'}) para la marca ${client.name}.`
          : logicalFmt === 'post'
            ? `Creá un post visual orgánico listo para publicar en el feed de ${item.channel || 'Instagram'} (${pack.aspect_ratio || '4:5'}) para la marca ${client.name}.`
            : `Creá una pieza gráfica publicitaria lista para redes sociales (${pack.aspect_ratio || '4:5'}) para la marca ${client.name}.`;
      const fullPrompt = [
        openingLine,
        styleLine,
        visualPrompt ? `Escena y dirección de arte: ${visualPrompt}` : '',
        headline ? `Titular principal visible y legible en español: «${headline}»` : '',
        subtext ? `Subtexto breve de apoyo: «${subtext.slice(0, 140)}»` : '',
        (logicalFmt === 'ad' || logicalFmt === 'story') && item.cta ? `Llamado a la acción sutil: «${item.cta}»` : '',
        item.bg_hex ? `Paleta sugerida: fondo ${item.bg_hex}, acento ${item.accent_hex || '#111111'}.` : '',
        refinement ? `AJUSTE PUNTUAL SOLICITADO POR EL USUARIO (prioridad alta): ${refinement}` : '',
        'Composición limpia con aire visual y jerarquía tipográfica clara. Reglas estrictas de texto: escribir cada titular, subtítulo y CTA UNA sola vez (nunca repetir palabras ni duplicar líneas), ortografía perfecta en español con tildes correctas, sin caracteres raros ni texto ilegible.',
      ].filter(Boolean).join('\n');

      const generated = await generateImageBytes(llm, fullPrompt, pack.aspect_ratio || '4:5', refImages);
      const ext = generated.mime.includes('webp') ? 'webp' : generated.mime.includes('jpeg') || generated.mime.includes('jpg') ? 'jpg' : 'png';
      const storagePath = `${tenant}/${clientId}/packs/${packId}-${itemIndex}-${Date.now()}.${ext}`;
      const { error: upErr } = await admin.storage.from('creative-assets').upload(storagePath, generated.bytes, {
        contentType: generated.mime,
        upsert: true,
      });
      if (upErr) throw new Error(`No se pudo guardar la imagen en Storage: ${upErr.message}`);

      const { data: signed, error: signErr } = await admin.storage.from('creative-assets').createSignedUrl(storagePath, 60 * 60 * 24 * 365);
      if (signErr || !signed?.signedUrl) throw new Error('Se generó la imagen pero no se pudo crear su URL firmada.');

      const patchedItem = { ...item, image_url: signed.signedUrl, storage_path: storagePath };
      let updated: Json | null = null;
      const { data: rpcUpdated, error: rpcErr } = await admin.rpc('patch_creative_pack_item', {
        p_pack_id: packId,
        p_index: itemIndex,
        p_patch: patchedItem,
      });
      if (!rpcErr && rpcUpdated) {
        updated = rpcUpdated;
      } else {
        items[itemIndex] = patchedItem;
        const { data: fallbackUpdated, error: updErr } = await admin
          .from('creative_pack')
          .update({ items })
          .eq('tenant_id', tenant)
          .eq('id', packId)
          .select('*')
          .single();
        if (updErr) throw new Error(updErr.message);
        updated = fallbackUpdated;
      }

      await admin.from('creative_job').insert({
        tenant_id: tenant, member_id: memberId, client_id: clientId, kind: 'generate_visual_image',
        status: 'done', provider: llm.provider, model: generated.model, tokens_in: 0, tokens_out: 0, error: null,
      });
      return json({ pack: updated, item_index: itemIndex, image_url: signed.signedUrl, storage_path: storagePath, provider: llm.provider, model: generated.model });
    }

    return json({ error: 'Acción desconocida.' }, 400);
  } catch (e) {
    const msg = (e as Error).message || 'No se pudo completar la generación con IA.';
    try { await logJob('error', 0, 0, msg); } catch { /* noop */ }
    return json({ error: msg }, 400);
  }
});
