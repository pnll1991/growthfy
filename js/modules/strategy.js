// Módulo Estrategia: la estrategia y la identidad de marca de cada cliente en texto estructurado (negocio, objetivos, público, mensajes,
// tono, estilo visual, colores, tipografías, archivos de marca, pilares, canales, qué sí / qué no, referentes). Es el brief vivo del que
// trabaja el equipo de contenidos: Contenidos la muestra como «Guía de marca» (brandGuide) y el cliente la ve y la aprueba en su portal.
//
// Permisos (docs/DATA-MODEL.md → «Estrategia de cliente»; la base los vuelve a validar y la demo aplica las mismas reglas y mensajes):
//  * ver con clientes:view o contenidos:view; editar con clientes:manage o contenidos:manage.
//  * save_strategy guarda (y versiona: la versión anterior queda en strategy_revision); si estaba aprobada y cambia el contenido, vuelve a borrador.
//  * set_strategy_status: borrador → enviada al cliente → aprobada (approved_by_name = quien la marca). restore_strategy vuelve a una versión.
import { app, emitChange, demo, db, check, functionError, helpers, register, instanceOf, LABELS, registerPageGuard, shortcutBlocked } from '../core.js';
import { table, delay, fail, deny, demoHas, demoMeId, nowIso, clone } from '../demo/db.js';
import { newToken } from '../data/share.js';
import { docAgency, pageFooterCss, preloadImage } from '../data/proposals.js';
import { brandMark, contactLines } from '../data/brand.js';
import { fmtCuit } from '../data/agency.js';
import { saveDemoLinks } from '../portal/demo-links.js';
import {
  SECTIONS, EXTRA_SECTIONS, SECTION_FIELDS, STRATEGY_TEXT_FIELDS, STRATEGY_LIST_FIELDS, LIMITS, emptyStrategy, strategyCompleteness, missingSections,
  strategyError, validHex, httpsUrl, lines, changedSections, contrastRatio, inkOn, wcagLevel, brandGuide,
} from '../data/strategy.js';
import {
  LOCALE_VARIANTS, LOCALE_LABEL, ASSET_KINDS, ASSET_KIND_LABEL, isLogoAsset, compressImageFile,
  productError, audienceError, assetError, isSafePublicUrl,
  simulateBrandResearch, simulateProductAudiences,
} from '../data/creative.js';
import { esc } from '../data/text.js';

export { brandGuide };

const VIEW = ['clientes:view', 'contenidos:view'], EDIT = ['clientes:manage', 'contenidos:manage'];
export const NO_EDIT = 'No tenés permiso para editar la estrategia.';
export const NO_VIEW = 'No tenés permiso para ver la estrategia.';
export const STATUS_LABEL = { none: 'Sin estrategia', draft: 'Borrador', in_review: 'Enviada al cliente', approved: 'Aprobada' };
export const STATUSES = ['draft', 'in_review', 'approved'];
const CONTENT_FIELDS = [...STRATEGY_TEXT_FIELDS, ...STRATEGY_LIST_FIELDS, 'source_url', 'locale_variant'];
const CHANNELS = Object.keys(LABELS.contentChannel), FORMATS = Object.keys(LABELS.contentFormat);
const ALL_SECTIONS = [...SECTIONS, ...EXTRA_SECTIONS];
const isList = k => STRATEGY_LIST_FIELDS.includes(k);

// ---------------------------------------------------------------- funciones puras (tests/strategy.test.mjs)
/** Markdown simple (párrafos y listas con «- »), igual que el de Propuestas. Devuelve bloques para pintar con x-text: nunca HTML. */
export function textBlocks(text) {
  const out = []; let para = [], list = null;
  const flush = () => { if (para.length) out.push({ type: 'p', text: para.join(' ') }); para = []; };
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim(), m = line.match(/^[-*•]\s+(.*)$/);
    if (m) { flush(); if (!list) out.push(list = { type: 'ul', items: [] }); list.items.push(m[1]); continue; }
    list = null;
    if (!line) { flush(); continue; }
    para.push(line);
  }
  flush();
  return out;
}
const blocksHtml = t => textBlocks(t).map(b => (b.type === 'p' ? '<p>' + esc(b.text) + '</p>' : '<ul>' + b.items.map(i => '<li>' + esc(i) + '</li>').join('') + '</ul>')).join('');

/** Elementos de las listas que no son objetos (la base: «Hay elementos inválidos en …»). */
export function elementsError(f) {
  for (const k of STRATEGY_LIST_FIELDS) if (Array.isArray(f[k]) && f[k].some(x => !x || typeof x !== 'object' || Array.isArray(x))) return `Hay elementos inválidos en «${k}».`;
  return '';
}
/** Lo que la base valida además de strategyError en los canales: canales y formatos de content_item, frecuencia de 0 a 100. */
export function channelsError(f) {
  for (const ch of f.channels || []) {
    if (!ch.channel) continue;
    if (!CHANNELS.includes(ch.channel)) return `El canal «${ch.channel}» no es válido.`;
    if (ch.formats != null && !Array.isArray(ch.formats)) return `Los formatos de «${ch.channel}» tienen que ser una lista.`;
    for (const x of ch.formats || []) if (!FORMATS.includes(x)) return `El formato «${x}» no es válido.`;
    const fr = ch.frequency_per_week;
    if (fr != null && !(typeof fr === 'number' && fr >= 0 && fr <= 100)) return `La frecuencia de «${ch.channel}» tiene que ser un número de 0 a 100 por semana.`;
  }
  return '';
}
/** Validación completa de save_strategy (los mismos textos que la base). */
export const fullError = f => elementsError(f) || strategyError(f) || channelsError(f);
/** Error de cada sección del editor ({ summary: '…', brand_colors: '…' }), para mostrarlo al lado de la sección. */
export function sectionErrors(f) {
  const out = {};
  for (const { key } of ALL_SECTIONS) {
    const sub = Object.fromEntries(SECTION_FIELDS[key].map(k => [k, f[k]]));
    const e = fullError(sub); if (e) out[key] = e;
  }
  return out;
}
const txt = v => String(v ?? '').trim();
const numOrNull = v => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
/** Formulario del editor → campos para save_strategy: textos recortados (vacío = null), filas vacías afuera, hex en mayúsculas. */
export function cleanForm(form) {
  const out = {};
  for (const k of STRATEGY_TEXT_FIELDS) out[k] = txt(form[k]) || null;
  const rows = (k, map, blank) => (form[k] || []).map(map).filter(r => !blank(r));
  out.brand_colors = rows('brand_colors', c => ({ name: txt(c.name), hex: txt(c.hex).toUpperCase(), usage: txt(c.usage) }), c => !c.name && !c.hex && !c.usage);
  out.typography = rows('typography', t => ({ name: txt(t.name), usage: txt(t.usage), url: txt(t.url) }), t => !t.name && !t.usage && !t.url);
  out.assets = rows('assets', a => ({ label: txt(a.label), url: txt(a.url) }), a => !a.label && !a.url);
  out.content_pillars = rows('content_pillars', p => ({ name: txt(p.name), description: txt(p.description), share_pct: Number(p.share_pct) || 0 }),
    p => !p.name && !p.description && !p.share_pct);
  out.channels = rows('channels', ch => ({ channel: ch.channel || '', frequency_per_week: numOrNull(ch.frequency_per_week), formats: [...(ch.formats || [])], notes: txt(ch.notes) }),
    ch => !ch.channel && ch.frequency_per_week == null && !ch.formats.length && !ch.notes);
  out.competitors = rows('competitors', c => ({ name: txt(c.name), url: txt(c.url), notes: txt(c.notes) }), c => !c.name && !c.url && !c.notes);
  out.source_url = txt(form.source_url) || null;
  out.locale_variant = txt(form.locale_variant) || 'es-AR';
  out.share_in_portal = form.share_in_portal !== false;
  return out;
}
let rk = 0;
const rowKey = () => 'r' + (++rk);
/** Fila de la base → formulario del editor (textos '' y una clave estable por fila para las listas). */
export function toForm(s) {
  const f = { share_in_portal: s?.share_in_portal !== false, source_url: s?.source_url ?? '', locale_variant: s?.locale_variant || 'es-AR' };
  for (const k of STRATEGY_TEXT_FIELDS) f[k] = s?.[k] ?? '';
  for (const k of STRATEGY_LIST_FIELDS) f[k] = (Array.isArray(s?.[k]) ? s[k] : []).map(x => ({ ...clone(x), _k: rowKey() }));
  for (const ch of f.channels) { ch.formats = Array.isArray(ch.formats) ? ch.formats : []; ch.frequency_per_week = ch.frequency_per_week ?? ''; }
  for (const c of f.brand_colors) c.hex = c.hex || '';
  return f;
}
/** JSON con las claves ordenadas: para comparar contenido sin depender del orden de las claves (como jsonb). */
export const canon = v => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));
/** Contenido versionable de una fila (textos + listas + variante regional). */
export const contentOf = row => Object.fromEntries(CONTENT_FIELDS.map(k => [k, row?.[k] ?? (isList(k) ? [] : k === 'locale_variant' ? 'es-AR' : null)]));
export const pillarSum = list => (list || []).reduce((a, p) => a + (Number(p.share_pct) || 0), 0);
export const hexToRgb = hex => (validHex(hex) ? [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) : null);
/** Contraste de texto blanco y negro sobre el color. */
export function contrastInfo(hex) {
  if (!validHex(hex)) return null;
  const white = contrastRatio(hex, '#FFFFFF'), black = contrastRatio(hex, '#111111');
  return { white, black, whiteLevel: wcagLevel(white), blackLevel: wcagLevel(black), ink: inkOn(hex) };
}
/** Nombre de una tipografía como font-family seguro (sin comillas ni signos que rompan el estilo). */
export const fontStack = name => { const n = String(name || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60); return (n ? `"${n}", ` : '') + 'var(--font-sans, system-ui), sans-serif'; };
export const statusOf = s => s?.status || 'none';

/** Un tono por pilar, el mismo que usa el portal (ui/portal.css → .pt-pillars). */
export const PILLAR_HUES = [155, 262, 40, 300, 200, 85, 10, 230];
/**
 * Documento de solo lectura (para una versión del historial y para el PDF) como HTML con todo escapado: los textos van por esc() y los colores
 * solo si son un hex válido. `internal` incluye las notas internas; `skipEmpty` saltea las secciones vacías.
 */
export function docHtml(d, { internal = true, skipEmpty = false, fmtNum = n => String(Math.round(n * 10) / 10) } = {}) {
  if (!d) return '';
  const out = [], ch = c => LABELS.contentChannel[c] || c, fm = x => LABELS.contentFormat[x] || x;
  const link = (u, label) => (httpsUrl(u) ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(label || u)}</a>` : esc(label || ''));
  const sec = (key, label, body) => { if (!body && skipEmpty) return; out.push(`<section class="sd-sec" data-sec="${key}"><h3>${esc(label)}</h3>${body || '<p class="sd-empty">Sin completar.</p>'}</section>`); };
  for (const { key, label } of ALL_SECTIONS) {
    if (key === 'notes' && !internal) continue;
    if (['summary', 'objectives', 'audience', 'value_proposition', 'tone_of_voice', 'visual_style', 'hashtags', 'notes'].includes(key)) { sec(key, label, blocksHtml(d[key])); continue; }
    if (key === 'brand_colors') {
      const list = (d.brand_colors || []).filter(c => validHex(c.hex));
      sec(key, label, list.length ? '<div class="sd-colors">' + list.map(c => {
        const ci = contrastInfo(c.hex), rgb = hexToRgb(c.hex).join(' ');
        return `<div class="sd-color"><span class="sd-sw" style="background:${c.hex};color:${ci.ink}">Aa</span><div><b>${esc(c.name)}</b><code>${esc(c.hex.toUpperCase())}</code>`
          + `<small>RGB ${rgb}</small>${c.usage ? `<small>${esc(c.usage)}</small>` : ''}<small>Texto ${ci.ink === '#FFFFFF' ? 'blanco' : 'negro'} · ${fmtNum(ci.ink === '#FFFFFF' ? ci.white : ci.black)}:1</small></div></div>`;
      }).join('') + '</div>' : '');
      continue;
    }
    if (key === 'brand_assets') {
      const t = (d.typography || []).map(x => `<li><b>${esc(x.name)}</b>${x.usage ? ' · ' + esc(x.usage) : ''}${x.url && httpsUrl(x.url) ? ' · ' + link(x.url, 'ver') : ''}</li>`).join('');
      const a = (d.assets || []).map(x => `<li>${link(x.url, x.label)}${httpsUrl(x.url) ? `<small class="sd-url">${esc(x.url)}</small>` : ''}</li>`).join('');
      sec(key, label, (t ? '<h4>Tipografías</h4><ul class="sd-list">' + t + '</ul>' : '') + (a ? '<h4>Archivos de marca</h4><ul class="sd-list">' + a + '</ul>' : ''));
      continue;
    }
    if (key === 'content_pillars') {
      const list = d.content_pillars || [];
      sec(key, label, list.length ? '<ul class="sd-pillars">' + list.map((p, i) => `<li style="--h:${PILLAR_HUES[i % PILLAR_HUES.length]}"><div><b>${esc(p.name)}</b>${p.description ? `<span>${esc(p.description)}</span>` : ''}</div>`
        + `<span class="sd-pct">${Number(p.share_pct) || 0} %</span><i style="width:${Math.max(0, Math.min(100, Number(p.share_pct) || 0))}%"></i></li>`).join('') + '</ul>' : '');
      continue;
    }
    if (key === 'channels') {
      const list = d.channels || [];
      sec(key, label, list.length ? '<table class="sd-table"><thead><tr><th>Canal</th><th>Por semana</th><th>Formatos</th><th>Notas</th></tr></thead><tbody>'
        + list.map(c => `<tr><td>${esc(ch(c.channel))}</td><td>${c.frequency_per_week ?? '—'}</td><td>${esc((c.formats || []).map(fm).join(', ') || '—')}</td><td>${esc(c.notes || '')}</td></tr>`).join('')
        + '</tbody></table>' : '');
      continue;
    }
    if (key === 'dos_donts') {
      const dos = lines(d.dos), donts = lines(d.donts);
      sec(key, label, dos.length || donts.length ? '<div class="sd-dd">' + (dos.length ? '<div><h4>Qué sí</h4><ul class="sd-do">' + dos.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul></div>' : '')
        + (donts.length ? '<div><h4>Qué no</h4><ul class="sd-dont">' + donts.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul></div>' : '') + '</div>' : '');
      continue;
    }
    if (key === 'competitors') {
      const list = d.competitors || [];
      sec(key, label, list.length ? '<ul class="sd-list">' + list.map(c => `<li><b>${link(c.url, c.name)}</b>${c.notes ? ' · ' + esc(c.notes) : ''}</li>`).join('') + '</ul>' : '');
    }
  }
  return out.join('');
}

// ---------------------------------------------------------------- datos: Supabase real o demo en memoria (misma interfaz y mismos errores)
const MIGRATION = '20261106000100_strategy';

const realApi = {
  async list(tid) {
    const none = Promise.resolve({ data: [] });
    const [clients, strategies, members, projects, items] = await Promise.all([
      db.from('client').select('id, name, status, owner_id, industry, website, archived_at, is_internal').eq('tenant_id', tid).eq('is_internal', false).order('name'),
      db.from('client_strategy').select('*').eq('tenant_id', tid),
      db.from(app().memberTable).select('id, name, active').eq('tenant_id', tid).eq('kind', 'human').order('name'),   // sin los agentes de IA
      app().has('proyectos:view') ? db.from('project').select('id, client_id, kind, status, archived_at').eq('tenant_id', tid).eq('kind', 'retainer') : none,
      app().has('contenidos:view') ? db.from('content_item').select('client_id').eq('tenant_id', tid).limit(5000) : none,
    ]).then(r => r.map(check));
    return { clients, strategies, members, projects, contentClients: [...new Set(items.map(i => i.client_id))] };
  },
  /** ¿El cliente tiene un link de portal activo (no revocado ni vencido)? Sin él no puede ver ni aprobar la estrategia. */
  async portalLink(tid, cid) {
    const rows = check(await db.from('share_link').select('id, expires_at').eq('tenant_id', tid).eq('client_id', cid).eq('kind', 'portal').is('revoked_at', null));
    return rows.some(l => !l.expires_at || l.expires_at > new Date().toISOString());
  },
  async createPortalLink(tid, cid, label) { return check(await db.rpc('create_share_link', { p_kind: 'portal', p_client_id: cid, p_proposal_id: null, p_label: label, p_expires_at: null })); },
  async revisions(tid, cid) { return check(await db.from('strategy_revision').select('*').eq('tenant_id', tid).eq('client_id', cid).order('version', { ascending: false })); },
  async save(_, cid, fields, note) { return check(await db.rpc('save_strategy', { p_client_id: cid, p_fields: fields, p_note: note || null })); },
  async setStatus(_, cid, status) { return check(await db.rpc('set_strategy_status', { p_client_id: cid, p_status: status })); },
  async restore(_, cid, version) { return check(await db.rpc('restore_strategy', { p_client_id: cid, p_version: version })); },
  // Estudio Creativo IA: catálogo de productos, públicos estructurados e investigación IA
  async products(tid, cid) { return check(await db.from('client_product').select('*').eq('tenant_id', tid).eq('client_id', cid).order('created_at')); },
  async saveProduct(tid, id, values) {
    const q = id ? db.from('client_product').update(values).eq('tenant_id', tid).eq('id', id)
                 : db.from('client_product').insert({ ...values, tenant_id: tid });
    return check(await q.select().single());
  },
  async saveProductsBulk(tid, rows) {
    if (!rows.length) return [];
    return check(await db.from('client_product').insert(rows.map(r => ({ ...r, tenant_id: tid }))).select());
  },
  async deleteProduct(tid, id) { check(await db.from('client_product').delete().eq('tenant_id', tid).eq('id', id).select('id').single()); },
  async audiences(tid, cid) { return check(await db.from('client_audience').select('*').eq('tenant_id', tid).eq('client_id', cid).order('created_at')); },
  async saveAudience(tid, id, values) {
    const q = id ? db.from('client_audience').update(values).eq('tenant_id', tid).eq('id', id)
                 : db.from('client_audience').insert({ ...values, tenant_id: tid });
    return check(await q.select().single());
  },
  async saveAudiencesBulk(tid, rows) {
    if (!rows.length) return [];
    return check(await db.from('client_audience').insert(rows.map(r => ({ ...r, tenant_id: tid }))).select());
  },
  async deleteAudience(tid, id) { check(await db.from('client_audience').delete().eq('tenant_id', tid).eq('id', id).select('id').single()); },
  async researchBrand(_, cid, url, screenshots = []) {
    const { data, error } = await db.functions.invoke('creative-studio', {
      body: { action: 'research_brand', client_id: cid, ...(url ? { url } : {}), ...(screenshots.length ? { screenshots } : {}) },
    });
    if (error) {
      const e = await functionError(error, 'creative-studio');
      throw new Error(e.message || 'No se pudo investigar la marca.');
    }
    return data;
  },
  async researchProduct(_, cid, productId) {
    const { data, error } = await db.functions.invoke('creative-studio', { body: { action: 'research_product', client_id: cid, product_id: productId } });
    if (error) {
      const e = await functionError(error, 'creative-studio');
      throw new Error(e.message || 'No se pudieron investigar públicos para el producto.');
    }
    return data;
  },
  // Estudio Visual (Fase 2): biblioteca de activos creativos + Supabase Storage
  async creativeAssets(tid, cid) {
    const rows = check(await db.from('creative_asset').select('*').eq('tenant_id', tid).eq('client_id', cid).order('created_at', { ascending: false }));
    const withPath = rows.filter(r => r.storage_path);
    if (withPath.length) {
      try {
        const { data: signedList } = await db.storage.from('creative-assets').createSignedUrls(withPath.map(r => r.storage_path), 60 * 60 * 24 * 365);
        const byPath = new Map((signedList || []).filter(s => s?.path && s?.signedUrl).map(s => [s.path, s.signedUrl]));
        for (const r of rows) if (r.storage_path && byPath.has(r.storage_path)) r.image_url = byPath.get(r.storage_path);
      } catch { /* conservar image_url previo */ }
    }
    return rows;
  },
  async saveCreativeAsset(tid, id, values) {
    const q = id ? db.from('creative_asset').update(values).eq('tenant_id', tid).eq('id', id)
                 : db.from('creative_asset').insert({ ...values, tenant_id: tid });
    return check(await q.select().single());
  },
  async deleteCreativeAsset(tid, id) { check(await db.from('creative_asset').delete().eq('tenant_id', tid).eq('id', id).select('id').single()); },
  async uploadAssetImage(tid, cid, file) {
    const mimeToExt = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
    const ext = mimeToExt[String(file?.type || '').toLowerCase()];
    if (!ext) throw new Error('Subí una imagen PNG, JPG o WebP (no se permiten archivos SVG).');
    const path = `${tid}/${cid}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { error } = await db.storage.from('creative-assets').upload(path, file, { contentType: file.type, upsert: false });
    if (error) throw new Error(error.message);
    const { data: signed } = await db.storage.from('creative-assets').createSignedUrl(path, 60 * 60 * 24 * 365);
    return { storage_path: path, image_url: signed?.signedUrl || null };
  },
};

const canViewDemo = () => VIEW.some(demoHas), canEditDemo = () => EDIT.some(demoHas);
const ST = () => table('client_strategy'), REV = () => table('strategy_revision');
const normalizeFields = f => {
  const o = {};
  for (const k of Object.keys(f)) o[k] = STRATEGY_TEXT_FIELDS.includes(k) ? (txt(f[k]) || null) : isList(k) ? (f[k] == null ? [] : clone(f[k])) : f[k];
  return o;
};
/** Exportado para los tests: misma interfaz que realApi. */
export const demoApi = {
  async list() {
    await delay();
    if (!canViewDemo()) deny(NO_VIEW);
    return {
      clients: table('client').list(c => !c.is_internal).map(({ id, name, status, owner_id, industry, website, archived_at, is_internal }) => ({ id, name, status, owner_id, industry, website, archived_at, is_internal })),
      strategies: ST().list(),
      members: table('member').list(m => m.kind !== 'ai').map(({ id, name, active }) => ({ id, name, active })),
      projects: demoHas('proyectos:view') ? table('project').list(p => p.kind === 'retainer').map(({ id, client_id, kind, status, archived_at }) => ({ id, client_id, kind, status, archived_at })) : [],
      contentClients: demoHas('contenidos:view') ? [...new Set(table('content_item').list().map(i => i.client_id))] : [],
    };
  },
  async portalLink(_, cid) {
    await delay(80);
    return table('share_link').list().some(l => l.client_id === cid && l.kind === 'portal' && !l.revoked_at && (!l.expires_at || l.expires_at > nowIso()));
  },
  async createPortalLink(_, cid, label) {
    await delay(150);
    if (!demoHas('clientes:manage') && !demoHas('clientes:portal')) deny('No tenés permiso para crear el link del portal.');
    const l = table('share_link').insert({ kind: 'portal', client_id: cid, proposal_id: null, token: newToken(), label, expires_at: null, revoked_at: null, last_viewed_at: null, view_count: 0, created_by: demoMeId() });
    saveDemoLinks(table('share_link').rows()); return l;
  },
  async revisions(_, cid) {
    await delay(150);
    if (!canViewDemo()) deny(NO_VIEW);
    return REV().list(r => r.client_id === cid).sort((a, b) => b.version - a.version);
  },
  async save(_, cid, fields, note = null) {
    await delay();
    if (!canEditDemo()) deny(NO_EDIT);
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) fail('Los datos de la estrategia no son válidos.', '22023');
    if (note != null && String(note).length > 500) fail('La nota puede tener hasta 500 caracteres.', '22023');
    const cl = table('client').get(cid); if (!cl) fail('El cliente no existe o no tenés acceso.', 'P0002');
    const f = Object.fromEntries([...CONTENT_FIELDS, 'share_in_portal'].filter(k => k in fields).map(k => [k, fields[k]]));
    if ('share_in_portal' in f && typeof f.share_in_portal !== 'boolean') delete f.share_in_portal;
    const err = fullError(f); if (err) fail(err, '22023');
    const v = normalizeFields(f), me = demoMeId(), prev = ST().find(s => s.client_id === cid);
    if (!prev) {
      if (cl.is_internal) fail('El cliente interno no tiene estrategia.');
      const { client_id: _c, ...blank } = emptyStrategy(cid);
      return ST().insert({ client_id: cid, ...blank, ...v, status: 'draft', approved_at: null, approved_by_name: null, version: 1, updated_by: me, updated_at: nowIso(), share_in_portal: v.share_in_portal ?? true });
    }
    const patch = { ...v };
    if (canon(contentOf({ ...prev, ...v })) !== canon(contentOf(prev))) {
      const rows = REV().rows();
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].client_id === cid && rows[i].version === prev.version) rows.splice(i, 1);
      REV().insert({ client_id: cid, version: prev.version, snapshot: clone(prev), member_id: me, note: txt(note).slice(0, 500) || null });
      const mine = rows.filter(r => r.client_id === cid).sort((a, b) => b.version - a.version).slice(50);   // se conservan las últimas 50
      for (const r of mine) rows.splice(rows.indexOf(r), 1);
      Object.assign(patch, { version: prev.version + 1, updated_at: nowIso(), updated_by: me });
      if (prev.status === 'approved') Object.assign(patch, { status: 'draft', approved_at: null, approved_by_name: null });
    } else if ('share_in_portal' in v && v.share_in_portal !== prev.share_in_portal) patch.updated_at = nowIso();
    return ST().update(prev.id, patch);
  },
  async setStatus(_, cid, status) {
    await delay(180);
    if (!canEditDemo()) deny(NO_EDIT);
    if (!STATUSES.includes(status)) fail('Estado de estrategia inválido.', '22023');
    const s = ST().find(x => x.client_id === cid); if (!s) fail('El cliente todavía no tiene estrategia.', 'P0002');
    if (s.status === status) return s;
    const me = table('member').get(demoMeId());
    return ST().update(s.id, { status, approved_at: status === 'approved' ? nowIso() : null, approved_by_name: status === 'approved' ? me?.name || null : null });
  },
  async restore(_, cid, version) {
    if (!canEditDemo()) { await delay(); deny(NO_EDIT); }
    const r = REV().find(x => x.client_id === cid && x.version === Number(version));
    if (!r) { await delay(); fail('Esa versión no está en el historial.', 'P0002'); }
    return demoApi.save(_, cid, contentOf(r.snapshot), 'Restaurada la versión ' + version);
  },
  // Estudio Creativo IA en modo demo (100 % funcional sin backend)
  async products(_, cid) {
    await delay(100);
    if (!canViewDemo()) deny(NO_VIEW);
    return table('client_product').list(p => p.client_id === cid);
  },
  async saveProduct(_, id, values) {
    await delay(140);
    if (!canEditDemo()) deny(NO_EDIT);
    const err = productError(values); if (err) fail(err, '22023');
    const row = {
      client_id: values.client_id, name: txt(values.name), url: txt(values.url) || null,
      summary: txt(values.summary) || null, price_text: txt(values.price_text) || null,
      image_url: txt(values.image_url) || null, highlights: (values.highlights || []).map(txt).filter(Boolean),
      active: values.active !== false, updated_at: nowIso(),
    };
    return id ? table('client_product').update(id, row) : table('client_product').insert(row);
  },
  async deleteProduct(_, id) {
    await delay(120);
    if (!canEditDemo()) deny(NO_EDIT);
    table('client_product').remove(id);
    for (const a of table('client_audience').rows()) if (a.product_id === id) a.product_id = null;
  },
  async audiences(_, cid) {
    await delay(100);
    if (!canViewDemo()) deny(NO_VIEW);
    return table('client_audience').list(a => a.client_id === cid);
  },
  async saveAudience(_, id, values) {
    await delay(140);
    if (!canEditDemo()) deny(NO_EDIT);
    const err = audienceError(values); if (err) fail(err, '22023');
    const row = {
      client_id: values.client_id, product_id: values.product_id || null, name: txt(values.name),
      description: txt(values.description) || null,
      pain_points: (values.pain_points || []).map(txt).filter(Boolean),
      desired_outcomes: (values.desired_outcomes || []).map(txt).filter(Boolean),
      objections: (values.objections || []).map(txt).filter(Boolean),
      approved: values.approved !== false, updated_at: nowIso(),
    };
    return id ? table('client_audience').update(id, row) : table('client_audience').insert(row);
  },
  async deleteAudience(_, id) {
    await delay(120);
    if (!canEditDemo()) deny(NO_EDIT);
    table('client_audience').remove(id);
  },
  async saveProductsBulk(tid, rows) {
    const out = [];
    for (const r of rows) out.push(await this.saveProduct(tid, null, r));
    return out;
  },
  async saveAudiencesBulk(tid, rows) {
    const out = [];
    for (const r of rows) out.push(await this.saveAudience(tid, null, r));
    return out;
  },
  async researchBrand(_, cid, url, screenshots = []) {
    await delay(420);
    if (!canEditDemo()) deny(NO_EDIT);
    const hasShots = Array.isArray(screenshots) && screenshots.length > 0;
    if (!url && !hasShots) fail('Pegá una URL pública https:// o subí hasta 3 capturas del perfil/feed.', '22023');
    if (url && !isSafePublicUrl(url)) fail('Pegá una URL pública válida con https://.', '22023');
    const cl = table('client').get(cid); if (!cl) fail('El cliente no existe o no tenés acceso.', 'P0002');
    const research = simulateBrandResearch(cl, url || 'https://instagram.com');
    table('creative_job').insert({ member_id: demoMeId(), client_id: cid, kind: 'research_brand', status: 'done', provider: 'demo', model: 'demo-sim', tokens_in: 820, tokens_out: 1140, error: null });
    return { research, source_url: url || null, provider: 'demo', model: 'demo-sim' };
  },
  async researchProduct(_, cid, productId) {
    await delay(380);
    if (!canEditDemo()) deny(NO_EDIT);
    const cl = table('client').get(cid); if (!cl) fail('El cliente no existe o no tenés acceso.', 'P0002');
    const pr = table('client_product').get(productId); if (!pr) fail('El producto no existe.', 'P0002');
    const audiences = simulateProductAudiences(cl, pr);
    table('creative_job').insert({ member_id: demoMeId(), client_id: cid, kind: 'research_product', status: 'done', provider: 'demo', model: 'demo-sim', tokens_in: 540, tokens_out: 780, error: null });
    return { audiences, product_id: productId, provider: 'demo', model: 'demo-sim' };
  },
  // Estudio Visual (Fase 2) en modo demo
  async creativeAssets(_, cid) {
    await delay(100);
    if (!canViewDemo()) deny(NO_VIEW);
    return table('creative_asset').list(a => a.client_id === cid);
  },
  async saveCreativeAsset(_, id, values) {
    await delay(140);
    if (!canEditDemo()) deny(NO_EDIT);
    const err = assetError(values); if (err) fail(err, '22023');
    const row = {
      client_id: values.client_id, kind: values.kind, name: txt(values.name),
      description: txt(values.description) || null, storage_path: txt(values.storage_path) || null,
      image_url: txt(values.image_url) || null, tags: (values.tags || []).map(txt).filter(Boolean),
      active: values.active !== false, updated_at: nowIso(),
    };
    return id ? table('creative_asset').update(id, row) : table('creative_asset').insert(row);
  },
  async deleteCreativeAsset(_, id) {
    await delay(120);
    if (!canEditDemo()) deny(NO_EDIT);
    table('creative_asset').remove(id);
  },
  async uploadAssetImage(_, cid, file) {
    await delay(150);
    if (!canEditDemo()) deny(NO_EDIT);
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('No se pudo leer la imagen.'));
      fr.readAsDataURL(file);
    });
    return { storage_path: `demo/${cid}/${file.name}`, image_url: dataUrl };
  },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------- textos del editor
const TEXTS = [
  { key: 'summary', rows: 4, hint: 'Qué vende, a quién y cuál es su diferencial, en pocas líneas.', ph: 'Escribí qué hace la empresa, a quién le vende y en qué se diferencia…' },
  { key: 'objectives', rows: 4, hint: 'Objetivos del período y los KPIs con los que se mide.', ph: 'Escribí los objetivos del período y cómo se miden…' },
  { key: 'audience', rows: 4, hint: 'A quién le habla la marca: segmentos, buyer personas, qué les importa.', ph: 'Escribí a quién le habla la marca…' },
  { key: 'value_proposition', rows: 3, hint: 'Por qué elegirla y los mensajes que se repiten en todas las piezas.', ph: 'Escribí por qué eligen a esta marca y qué mensajes se repiten…' },
  { key: 'tone_of_voice', rows: 4, hint: 'Cómo habla: personalidad, registro, emojis, palabras que sí y que no. Sumá un ejemplo.', ph: 'Escribí cómo habla la marca y sumá un ejemplo…' },
  { key: 'visual_style', rows: 3, hint: 'Fotografía, ilustración, composición, filtros y lo que hay que evitar.', ph: 'Escribí cómo se ven las piezas: fotos, colores, composición…' },
].map(t => ({ ...t, label: SECTIONS.find(s => s.key === t.key).label }));
const NEW_ROW = {
  brand_colors: () => ({ name: '', hex: '#15803D', usage: '' }), typography: () => ({ name: '', usage: '', url: '' }), assets: () => ({ label: '', url: '' }),
  content_pillars: () => ({ name: '', description: '', share_pct: '' }), channels: () => ({ channel: 'instagram', frequency_per_week: '', formats: [], notes: '' }),
  competitors: () => ({ name: '', url: '', notes: '' }),
};
const STATUS_CLASS = { none: 'muted', draft: 'muted', in_review: 'warn', approved: 'ok' };
const STATUS_ICON = { none: 'minus', draft: 'pencil', in_review: 'send', approved: 'check' };
const EMPTY_FILTERS = () => ({ q: '', status: '', owner: '', content: false, churned: false });

// ---------------------------------------------------------------- componente
function strategyPage() {
  return {
    ...helpers, LABELS, SECTIONS, EXTRA_SECTIONS, TEXTS, CHANNELS, FORMATS, LIMITS, STATUS_LABEL, LOCALE_VARIANTS, LOCALE_LABEL, ASSET_KINDS, ASSET_KIND_LABEL,
    loaded: false, loading: false, error: '', gen: 0, loadPromise: null,
    clients: [], strategies: [], members: [], projects: [], contentClients: [],
    f: EMPTY_FILTERS(),
    // editor
    cid: null, form: null, original: '', base: null, note: '', preview: {}, tried: false, saveError: '', busy: false, active: 'summary', after: null,
    copied: '', observer: null,
    // Estudio Creativo IA: catálogo de productos, públicos estructurados, activos creativos e investigación IA
    products: [], audiences: [], creativeAssets: [], creativeLoading: false, creativeGen: 0,
    aiModal: { url: '', busy: false, error: '', preview: null, applyProducts: true, applyAudiences: true },
    prodForm: null, prodErr: '', prodBusy: false, researchingProdId: null,
    audForm: null, audErr: '', audBusy: false,
    assetFilter: '', assetForm: null, assetErr: '', assetBusy: false, assetUploading: false,
    // historial
    revs: [], revsFor: null, revsLoading: false, revsError: '', revView: null,
    ask: { title: '', desc: '', ok: '', run: null, destructive: false },
    print: null, fromClient: null,

    init() {
      const maybeLoad = () => { if (this.active_() && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.gen++; this.revsFor = null;
        for (const r of ['hist', 'ask', 'aiResearch']) if (this.$refs[r]?.open) this.$refs[r].close();
        if (!app().hasAny(...VIEW)) { this.cid = null; this.form = null; return; }
        maybeLoad();
      });
      let t = null;
      window.addEventListener('gf:data-changed', e => {
        const tb = e.detail?.table; if (e.detail?.source === 'strategy' || !this.loaded) return;
        if (['client', 'client_strategy', 'project', 'content_item', 'member'].includes(tb)) { clearTimeout(t); t = setTimeout(() => this.load(true), 150); }
        if (['client_product', 'client_audience', 'creative_asset'].includes(tb) && this.cid) this.loadCreative(this.cid);
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'strategy' && this.loaded) this.load(true); });   // refresco automático del shell
      window.addEventListener('beforeunload', e => { if (this.cid && this.dirty && this.canEdit) { e.preventDefault(); e.returnValue = ''; } });
      registerPageGuard('strategy', () => !!this.cid && this.dirty && this.canEdit);   // app.go() pregunta antes de irse con cambios sin guardar
      window.addEventListener('afterprint', () => document.body.classList.remove('gf-printing-strat'));
      // «#/estrategia/<cliente>» con la pantalla ya abierta (link pegado en la misma pestaña, «adelante» del navegador): abre ese editor.
      // Al cargar lo hace load(); openStrategy pregunta antes de descartar cambios de otra estrategia.
      window.addEventListener('hashchange', () => {
        const m = location.hash.match(/^#\/estrategia\/([^/?#]+)/);
        if (m && this.loaded && this.cid !== decodeURIComponent(m[1])) this.openStrategy(decodeURIComponent(m[1]));
      });
      this.$watch('$store.app.page', p => { if (p !== 'strategy') { this.disconnect(); if (this.form) this.original = this.formKey; /* ya se confirmó el descarte en app.go() */ } else if (this.cid) this.$nextTick(() => this.observe()); });
      maybeLoad();
    },
    active_() { return app().view === 'app' && app().page === 'strategy'; },

    // ---- permisos (solo para mostrar u ocultar: la base valida de nuevo)
    get canEdit() { return app().hasAny(...EDIT); },
    get canView() { return app().hasAny(...VIEW); },
    get isMac() { return app().isMac; },

    // ---- carga
    async load(quiet = false) {
      if (!app().tenant || !this.canView) return;
      this.loaded = true;
      const gen = ++this.gen;
      if (!quiet) { this.loading = true; this.error = ''; }
      this.loadPromise = (async () => {
        try {
          const d = await api().list(app().tenant.id);
          if (gen !== this.gen) return;
          Object.assign(this, d); this.error = '';
          this.syncBase();
          if (!this.cid) this.openFromHash();
        } catch (e) {
          if (gen !== this.gen) return;
          this.error = this.missingFeature(e, MIGRATION) || (/fetch|network/i.test(this.msg(e)) ? 'No hay conexión con el servidor. Revisá internet y volvé a intentar.' : this.msg(e));
        }
        if (gen === this.gen) this.loading = false;
      })();
      return this.loadPromise;
    },
    /** Si la estrategia abierta cambió en otro lado y no hay cambios sin guardar, se muestra la nueva. */
    syncBase() {
      if (!this.cid) return;
      const s = this.strategyOf(this.cid);
      if ((s?.version !== this.base?.version || s?.status !== this.base?.status || s?.share_in_portal !== this.base?.share_in_portal) && !this.dirty) this.setBase(s);
      else if (s) this.base = s;
    },
    openFromHash() {
      const m = location.hash.match(/^#\/estrategia\/([^/?#]+)/);
      if (m && this.clients.some(c => c.id === decodeURIComponent(m[1]))) this.openStrategy(decodeURIComponent(m[1]));
    },

    // ---- lista
    strategyOf(cid) { return this.strategies.find(s => s.client_id === cid) || null; },
    clientName(cid) { return this.clients.find(c => c.id === cid)?.name || ''; },
    memberName(id) { return this.members.find(m => m.id === id)?.name || ''; },
    hasContentRetainer(cid) {
      return this.projects.some(p => p.client_id === cid && p.kind === 'retainer' && p.status === 'active' && !p.archived_at) && this.contentClients.includes(cid);
    },
    get rows() {
      return this.clients.filter(c => !c.archived_at && !c.is_internal).map(c => {
        const s = this.strategyOf(c.id), st = statusOf(s);
        return { ...c, s, st, pct: s ? strategyCompleteness(s) : 0, missing: missingSections(s), colors: (s?.brand_colors || []).filter(x => validHex(x.hex)).slice(0, 6),
          contentRetainer: this.hasContentRetainer(c.id) };
      });
    },
    get base_rows() { return this.rows.filter(r => r.status !== 'churned'); },
    get kpis() {
      const b = this.base_rows, n = st => b.filter(r => r.st === st).length, with_ = b.filter(r => r.s);
      return { total: b.length, approved: n('approved'), in_review: n('in_review'), none: n('none'), draft: n('draft'),
        avg: with_.length ? Math.round(with_.reduce((a, r) => a + r.pct, 0) / with_.length) : 0, withCount: with_.length };
    },
    get owners() { const ids = new Set(this.clients.map(c => c.owner_id).filter(Boolean)); return this.members.filter(m => ids.has(m.id)); },
    get shown() {
      const f = this.f, q = f.q.trim().toLowerCase(), meId = app().me?.id;
      return this.rows.filter(r => (f.churned || r.status !== 'churned')
        && (!f.status || r.st === f.status)
        && (!f.owner || (f.owner === 'me' ? r.owner_id === meId : r.owner_id === f.owner))
        && (!f.content || r.contentRetainer)
        && (!q || [r.name, r.industry, r.s?.summary, r.s?.tone_of_voice, ...(r.s?.brand_colors || []).map(c => c.name + ' ' + c.hex)].join(' ').toLowerCase().includes(q)))
        .sort((a, b) => STATUSES.indexOf(a.st) - STATUSES.indexOf(b.st) || a.name.localeCompare(b.name, 'es'));
    },
    // Clientes que entran en la lista según «Incluir clientes perdidos»: es el total de «Todas» y el denominador del contador
    get pool() { return this.rows.filter(r => this.f.churned || r.status !== 'churned'); },
    statusCount(st) { return this.pool.filter(r => r.st === st).length; },
    get ownerLabel() { const o = this.f.owner; return !o ? 'Responsable' : o === 'me' ? 'Mis clientes' : (this.memberName(o) || 'Responsable'); },
    get filtered() { const f = this.f; return !!(f.q || f.status || f.owner || f.content || f.churned); },
    clearFilters() { this.f = EMPTY_FILTERS(); },
    toggleStatus(st) { this.f.status = this.f.status === st ? '' : st; },
    statusClass(st) { return STATUS_CLASS[st] || ''; },
    statusIcon(st) { return STATUS_ICON[st] || 'minus'; },
    updatedText(s) { if (!s?.updated_at) return ''; const who = this.memberName(s.updated_by); return this.relTime(s.updated_at) + (who ? ' · ' + who.split(' ')[0] : ''); },
    missingText(r) { return r.s ? (r.missing.length ? 'Falta: ' + r.missing.join(', ') : 'Todas las secciones completas') : 'Todavía no tiene estrategia'; },

    // ---- editor
    get client() { return this.clients.find(c => c.id === this.cid) || null; },
    setBase(s) {
      this.base = s; this.form = toForm(s || emptyStrategy(this.cid)); this.original = this.formKey; this.tried = false; this.saveError = '';
    },
    /** Abre la estrategia del cliente (o el editor vacío si todavía no tiene). Desde otros módulos: app().go('strategy'); instanceOf('strategy').openStrategy(id). */
    async openStrategy(client_id, { from } = {}) {
      this.fromClient = from === 'clients' ? client_id : null;   // vino de la ficha del cliente: «volver» lleva ahí
      if (app().page !== 'strategy') app().go('strategy');
      if (!this.loaded || !this.clients.length) { if (!this.loaded || !this.loadPromise) this.load(); await this.loadPromise; }
      if (!this.clients.some(c => c.id === client_id)) return app().toast('error', 'No se encontró el cliente', 'Puede que no exista o que no tengas acceso.');
      if (this.cid && this.cid !== client_id && this.dirty && this.canEdit) {
        return this.confirm('¿Descartar los cambios?', 'Tenés cambios sin guardar en la estrategia de ' + this.clientName(this.cid) + '.', 'Descartar y abrir', () => { this.original = this.formKey; this.openStrategy(client_id); }, true);
      }
      this.disconnect();
      this.cid = client_id; this.setBase(this.strategyOf(client_id)); this.note = ''; this.preview = {}; this.active = 'summary';
      this.revs = []; this.revsFor = null; this.revView = null;
      this.prodForm = null; this.audForm = null; this.assetForm = null; this.products = []; this.audiences = []; this.creativeAssets = [];
      this.loadCreative(client_id);
      history.replaceState(null, '', '#/estrategia/' + encodeURIComponent(client_id));
      app().crumbDetail = this.clientName(client_id) || '';   // el shell lo muestra en la ruta de migas si lo soporta
      window.scrollTo({ top: 0 });
      this.$nextTick(() => { document.getElementById('st-ed-title')?.focus({ preventScroll: true }); this.observe(); });
    },
    /** Volver desde el editor: a la ficha del cliente si se entró por ahí; si no, a la lista de estrategias. */
    async back(force = false) {
      const id = this.fromClient;
      if (!id) return this.closeEditor(force);
      if (!force && this.dirty && this.canEdit) return this.confirm('¿Descartar los cambios?', 'Los cambios que no guardaste se pierden.', 'Descartar cambios', () => this.back(true), true);
      this.fromClient = null; this.closeEditor(true);
      if (await app().go('clients')) setTimeout(() => instanceOf('clients')?.openClient(id, { tab: 'estrategia' }), 50);
    },
    closeEditor(force = false) {
      if (!force && this.dirty && this.canEdit) return this.confirm('¿Descartar los cambios?', 'Los cambios que no guardaste se pierden.', 'Descartar cambios', () => this.closeEditor(true), true);
      const was = this.cid;
      this.disconnect(); this.cid = null; this.form = null; this.base = null;
      history.replaceState(null, '', '#/estrategia'); app().crumbDetail = '';
      this.$nextTick(() => document.querySelector(`[data-module="strategy"] tr[data-cid="${was}"]`)?.focus());
    },
    get formKey() { return this.form ? canon(cleanForm(this.form)) : ''; },
    get dirty() { return !!this.form && this.formKey !== this.original; },
    get fields() { return this.form ? cleanForm(this.form) : {}; },
    get errs() { return this.tried && this.form ? sectionErrors(this.fields) : {}; },
    get pct() { return this.form ? strategyCompleteness(this.fields) : 0; },
    get missing() { return this.form ? missingSections(this.fields) : []; },
    get contentChanged() { return !!this.base && changedSections(this.base, this.fields).length > 0; },
    get resetsApproval() { return this.base?.status === 'approved' && this.contentChanged; },
    get st() { return statusOf(this.base); },
    get index() {
      const f = this.fields, has = key => SECTION_FIELDS[key].some(k => (isList(k) ? (f[k] || []).length > 0 : !!f[k]));
      return [
        ...SECTIONS.map((s, i) => ({ ...s, n: i + 1, done: has(s.key), counts: true })),
        ...EXTRA_SECTIONS.map((s, i) => ({ ...s, n: SECTIONS.length + i + 1, done: has(s.key), counts: false })),
        { key: 'products', label: 'Catálogo de productos', n: ALL_SECTIONS.length + 1, done: this.products.length > 0, counts: false },
        { key: 'audiences', label: 'Públicos detallados', n: ALL_SECTIONS.length + 2, done: this.audiences.length > 0, counts: false },
        { key: 'creative_assets', label: 'Activos creativos', n: ALL_SECTIONS.length + 3, done: this.creativeAssets.length > 0, counts: false },
      ];
    },
    secNum(key) { return ALL_SECTIONS.findIndex(s => s.key === key) + 1; },
    secLabel(key) { return ALL_SECTIONS.find(s => s.key === key)?.label || key; },
    firstErrorSection() { return ALL_SECTIONS.find(s => this.errs[s.key])?.key || null; },
    goSection(key) {
      const el = document.getElementById('st-sec-' + key); if (!el) return;
      this.active = key;
      el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
      el.querySelector('textarea, input, select, button.st-add')?.focus({ preventScroll: true });
    },
    observe() {
      this.disconnect();
      if (!('IntersectionObserver' in window)) return;
      this.observer = new IntersectionObserver(es => {
        const vis = es.filter(e => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (vis && vis.target.dataset.sec !== this.active) {
          this.active = vis.target.dataset.sec;
          if (matchMedia('(max-width: 64rem)').matches) this.$nextTick(() => { const b = document.querySelector('[data-module="strategy"] .st-toc button.on'); b?.parentElement?.parentElement?.scrollTo({ left: b.offsetLeft - 16, behavior: 'smooth' }); });
        }
      }, { rootMargin: '-80px 0px -65% 0px' });
      document.querySelectorAll('[data-module="strategy"] .st-sec').forEach(el => this.observer.observe(el));
    },
    disconnect() { this.observer?.disconnect(); this.observer = null; },
    blocks: textBlocks, lines, validHex, httpsUrl, contrastInfo, fontStack, pillarSum, hexToRgb,
    ratioText(r) { return r == null ? '' : this.num(r, 1) + ':1'; },
    addRow(k) {
      if (this.form[k].length >= LIMITS[k]) return app().toast('error', 'Llegaste al máximo', `Hasta ${LIMITS[k]} elementos en esta sección.`);
      this.form[k].push({ ...NEW_ROW[k](), _k: rowKey() });
      this.$nextTick(() => { const list = document.querySelectorAll(`[data-list="${k}"] [data-row]`); list[list.length - 1]?.querySelector('input:not([type=color]), select')?.focus(); });
    },
    removeRow(k, i) { this.form[k].splice(i, 1); },
    moveRow(k, i, d) { const a = this.form[k], j = i + d; if (j < 0 || j >= a.length) return; [a[i], a[j]] = [a[j], a[i]]; },
    toggleFormat(ch, x) { const i = ch.formats.indexOf(x); i < 0 ? ch.formats.push(x) : ch.formats.splice(i, 1); },
    setHex(c, v) { c.hex = String(v || '').toUpperCase(); },
    hexInput(c, v) { let s = String(v || '').trim(); if (s && !s.startsWith('#')) s = '#' + s; c.hex = s.toUpperCase(); },
    get pillarTotal() { return pillarSum(this.form?.content_pillars); },
    get postsPerWeek() { return (this.form?.channels || []).reduce((a, c) => a + (Number(c.frequency_per_week) || 0), 0); },
    pillarHue(i) { return PILLAR_HUES[i % PILLAR_HUES.length]; },
    get approvedText() {
      const b = this.base; if (!b?.approved_at) return '';
      const n = b.approved_by_name, inside = !!n && (this.members || []).some(m => m.name === n);
      return (inside ? 'Aprobada internamente por ' + n : 'Aprobada por ' + (n ? n + ' (cliente, desde el portal)' : 'el cliente')) + ' el ' + this.fmtLong(this.dayIn(b.approved_at));
    },
    get metaText() {
      const b = this.base; if (!b) return 'Todavía no tiene estrategia: completá lo que sepas y guardá. Queda como borrador.';
      const who = this.memberName(b.updated_by);
      return 'Versión ' + b.version + ' · actualizada ' + this.relTime(b.updated_at) + (who ? ' por ' + who : '');
    },
    async copyHex(hex) {
      if (!validHex(hex)) return;
      const h = hex.toUpperCase();
      try { await navigator.clipboard.writeText(h); this.copied = h; app().toast('success', 'Color copiado', h); setTimeout(() => { if (this.copied === h) this.copied = ''; }, 1600); }
      catch { app().toast('info', 'Copialo a mano', h); }
    },

    // ---- guardar y estados
    save() {
      if (!this.canEdit) return app().toast('error', 'Sin permiso', NO_EDIT);
      if (this.busy) return;
      this.tried = true;
      const err = fullError(this.fields);
      if (err) {
        const bad = ALL_SECTIONS.filter(s => this.errs[s.key]);
        this.saveError = bad.length ? (bad.length === 1 ? 'Hay un error en «' + bad[0].label + '».' : 'Hay ' + bad.length + ' errores: ' + bad.map(s => '«' + s.label + '»').join(', ') + '.') : err;
        const first = bad[0];
        if (first) this.$nextTick(() => this.goSection(first.key));
        return false;
      }
      this.saveError = '';
      if (this.resetsApproval) {
        return this.confirm('La estrategia está aprobada', 'Si guardás estos cambios vuelve a «Borrador» y hay que aprobarla de nuevo (desde acá o desde el portal del cliente).', 'Guardar y volver a borrador', () => this.doSave());
      }
      return this.doSave();
    },
    async doSave() {
      this.busy = true; this.saveError = '';
      const isNew = !this.base, reset = this.resetsApproval, cid = this.cid;
      try {
        const row = await api().save(app().tenant.id, cid, this.fields, this.note.trim() || null);
        if (cid !== this.cid) return;
        const i = this.strategies.findIndex(s => s.client_id === cid); i < 0 ? this.strategies.push(row) : (this.strategies[i] = row);
        this.setBase(row); this.note = ''; this.revsFor = null;
        app().toast(reset ? 'info' : 'success', isNew ? 'Estrategia creada' : reset ? 'Volvió a borrador' : 'Estrategia guardada',
          reset ? 'Cambiaste una estrategia aprobada: hay que volver a aprobarla.' : 'Versión ' + row.version + ' · ' + this.clientName(cid));
        emitChange('client_strategy', 'strategy');
        if (this.$refs.hist?.open) this.loadRevs(true);
        const next = this.after; this.after = null;
        if (next) await next();
      } catch (e) { this.saveError = this.missingFeature(e, MIGRATION) || this.msg(e); this.after = null; }
      this.busy = false;
    },
    discard() { this.setBase(this.base); this.note = ''; },
    get statusActions() {
      if (!this.base || !this.canEdit) return [];
      return { draft: ['in_review', 'approved'], in_review: ['approved', 'draft'], approved: ['draft'] }[this.base.status] || [];
    },
    actionLabel(to) { return { in_review: 'Enviar al cliente', approved: 'Marcar aprobada', draft: 'Volver a borrador' }[to]; },
    actionIcon(to) { return { in_review: 'send', approved: 'check', draft: 'pencil' }[to]; },
    async requestStatus(to) {
      if (this.busy) return;
      if (this.dirty) {
        // primero se guardan los cambios; después se cambia el estado
        this.after = () => this.requestStatus(to);
        if (this.save() === false) this.after = null;
        return;
      }
      const go = () => (to === 'in_review' ? this.checkPortal() : this.applyStatus(to));
      // Incompleta: no se manda ni se aprueba sin avisar qué falta
      if (to !== 'draft' && this.missing.length) {
        const list = this.missing.join(', ');
        return this.confirm('La estrategia está incompleta', 'Faltan ' + this.plural(this.missing.length, 'sección', 'secciones') + ': ' + list + '. '
          + (to === 'in_review' ? '¿La enviás al cliente igual?' : '¿La marcás como aprobada igual? Queda registrado que la aprobó el equipo, no el cliente.'),
          to === 'in_review' ? 'Enviar igual' : 'Aprobar igual', go);
      }
      return go();
    },
    /** Antes de enviar: el cliente solo la ve y la aprueba con un link de portal activo. Si no hay, se ofrece crearlo. */
    async checkPortal() {
      const cid = this.cid; let has = true;
      try { has = await api().portalLink(app().tenant.id, cid); } catch (_) { /* si no se puede saber, se envía como antes */ }
      if (has) return this.applyStatus('in_review');
      const name = this.clientName(cid), can = app().hasAny('clientes:portal', 'clientes:manage');   // clientes:portal crea el link si no hay (20261223000300)
      this.confirm(name + ' todavía no tiene portal', 'Sin un link de portal, el cliente no puede ver la estrategia ni aprobarla.' + (can ? ' Podés crear el link y enviarla ahora.' : ' Pedile a quien administra los clientes que cree el link (Clientes → Resumen → Portal del cliente).'),
        can ? 'Crear link y enviar' : 'Enviar igual', async () => {
          if (can) { try { await api().createPortalLink(app().tenant.id, cid, 'Portal de ' + name); emitChange('share_link', 'strategy'); }
            catch (e) { return app().toast('error', 'No se pudo crear el link del portal', this.missingFeature(e, MIGRATION) || this.msg(e)); } }
          return this.applyStatus('in_review', can ? 'portal' : 'noportal');
        });
    },
    async applyStatus(to, via = '') {
      const cid = this.cid; this.busy = true;
      try {
        const row = await api().setStatus(app().tenant.id, cid, to);
        const i = this.strategies.findIndex(s => s.client_id === cid); if (i >= 0) this.strategies[i] = row;
        if (cid === this.cid) { this.base = row; this.form.share_in_portal = row.share_in_portal !== false; this.original = this.formKey; }
        const detail = to === 'in_review' ? (via === 'noportal' ? 'Ojo: el cliente no tiene link de portal, así que todavía no la puede ver.' : row.share_in_portal ? 'El cliente la ve y la aprueba desde su portal.' : 'Ojo: no se muestra en el portal. Activá «Mostrar en el portal» para que la vea.')
          : to === 'approved' ? 'Aprobada por ' + (row.approved_by_name || app().me?.name || '') : 'Podés seguir editándola.';
        app().toast(to === 'in_review' && (!row.share_in_portal || via === 'noportal') ? 'info' : 'success', STATUS_LABEL[to], detail);
        emitChange('client_strategy', 'strategy');
      } catch (e) { app().toast('error', 'No se pudo cambiar el estado', this.missingFeature(e, MIGRATION) || this.msg(e)); }
      this.busy = false;
    },

    // ---- historial
    openHistory() {
      if (!this.cid) return;
      this.revView = null; this.$refs.hist.showModal(); this.loadRevs();
    },
    async loadRevs(force = false) {
      const cid = this.cid; if (!cid || (!force && this.revsFor === cid)) return;
      this.revsLoading = true; this.revsError = '';
      try { const r = await api().revisions(app().tenant.id, cid); if (cid === this.cid) { this.revs = r; this.revsFor = cid; } }
      catch (e) { if (cid === this.cid) this.revsError = this.missingFeature(e, MIGRATION) || this.msg(e); }
      this.revsLoading = false;
    },
    revDiff(r) { return changedSections(r.snapshot, this.base); },
    /** Quién, cuándo y con qué nota se creó la versión `k`: lo registra la revisión de la versión anterior (la nota describe el cambio que la generó). */
    verMeta(k, snap = null) {
      const prev = this.revs.find(x => x.version === k - 1), cur = k === this.base?.version ? this.base : null;
      const note = prev?.note || '';
      if (cur) return { who: this.memberName(cur.updated_by) || (prev && this.revWho(prev)) || 'Alguien del equipo', when: cur.updated_at, note };
      if (prev) return { who: this.revWho(prev), when: prev.created_at, note };
      return { who: this.memberName(snap?.updated_by) || 'Alguien del equipo', when: (k === 1 ? snap?.created_at : snap?.updated_at) || null, note };
    },
    revWho(r) { return this.memberName(r.member_id) || 'Alguien del equipo'; },
    viewRev(r) { this.revView = r; this.$nextTick(() => document.getElementById('st-rev-title')?.focus()); },
    revHtml(r) { return docHtml(r?.snapshot, { internal: true, fmtNum: n => this.num(n, 1) }); },
    restoreRev(r) {
      const lost = this.dirty ? ' Los cambios sin guardar se pierden.' : '';
      this.confirm('¿Restaurar la versión ' + r.version + '?', 'El contenido vuelve a como estaba en esa versión y se guarda como una versión nueva (la actual queda en el historial).'
        + (this.base?.status === 'approved' ? ' Si cambia algo, la estrategia vuelve a borrador.' : '') + lost, 'Restaurar esta versión', () => this.doRestore(r));
    },
    async doRestore(r) {
      const cid = this.cid; this.busy = true;
      try {
        const row = await api().restore(app().tenant.id, cid, r.version);
        const i = this.strategies.findIndex(s => s.client_id === cid); i < 0 ? this.strategies.push(row) : (this.strategies[i] = row);
        this.setBase(row); this.revView = null;
        app().toast('success', 'Versión ' + r.version + ' restaurada', 'Quedó guardada como versión ' + row.version + '.');
        emitChange('client_strategy', 'strategy'); await this.loadRevs(true);
      } catch (e) { app().toast('error', 'No se pudo restaurar', this.missingFeature(e, MIGRATION) || this.msg(e)); }
      this.busy = false;
    },

    // ---- PDF (vista para imprimir: ui/modules/strategy.css → @media print)
    get agency() { return app().settings || {}; },
    cuitText(v) { return v ? fmtCuit(v) : ''; },
    async printDoc() {
      if (!this.form || !this.pct) return;
      const s = this.fields, c = this.client, ag = docAgency(app().tenant, this.agency);
      this.print = { s, client: c?.name || '', base: this.base, agency: ag, mark: brandMark(ag), contacts: contactLines(ag), date: app().today, dirty: this.dirty,
        colors: (s.brand_colors || []).filter(x => validHex(x.hex)), pageCss: pageFooterCss(`${ag.name} · Manual de marca y estrategia${c?.name ? ' · ' + c.name : ''}`, '16mm 16mm 20mm') };
      for (const dl of this.$root.querySelectorAll('dialog[open]')) dl.close();
      document.body.classList.add('gf-printing-strat');
      if (this.print.mark.kind === 'logo') await preloadImage(this.print.mark.url);
      await this.$nextTick(() => {});
      window.print();
      setTimeout(() => document.body.classList.remove('gf-printing-strat'), 0);
    },
    printHtml() { return docHtml(this.print?.s, { internal: false, skipEmpty: true, fmtNum: n => this.num(n, 1) }); },

    // ---- Estudio Creativo IA: investigación de marca, productos y públicos detallados
    async loadCreative(cid) {
      if (!app().tenant || !cid) return;
      const g = ++this.creativeGen;
      this.creativeLoading = true;
      try {
        const [prods, auds, assets] = await Promise.all([
          api().products(app().tenant.id, cid),
          api().audiences(app().tenant.id, cid),
          api().creativeAssets(app().tenant.id, cid).catch(() => []),
        ]);
        if (g !== this.creativeGen || cid !== this.cid) return;
        this.products = prods || [];
        this.audiences = auds || [];
        this.creativeAssets = assets || [];
      } catch (_) {
        if (g === this.creativeGen) { this.products = []; this.audiences = []; this.creativeAssets = []; }
      }
      if (g === this.creativeGen) this.creativeLoading = false;
    },
    productName(pid) { return this.products.find(p => p.id === pid)?.name || ''; },
    openAiResearch() {
      if (!this.canEdit || !this.cid) return;
      const defaultUrl = this.form?.source_url || (httpsUrl(this.client?.website) ? this.client.website : '') || '';
      this.aiModal = { url: defaultUrl, screenshots: [], busy: false, error: '', preview: null, applyProducts: true, applyAudiences: true };
      this.$refs.aiResearch?.showModal();
    },
    async onResearchShotPick(ev) {
      const files = [...(ev?.target?.files || [])].slice(0, 3);
      if (ev?.target) ev.target.value = '';
      if (!files.length) return;
      this.aiModal.error = '';
      for (const file of files) {
        if ((this.aiModal.screenshots || []).length >= 3) break;
        if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) {
          this.aiModal.error = 'Subí capturas en formato PNG, JPG o WebP.';
          continue;
        }
        if (file.size > 12 * 1024 * 1024) {
          this.aiModal.error = 'Cada captura puede pesar hasta 12 MB.';
          continue;
        }
        try {
          const dataUrl = await compressImageFile(file, { maxDim: 1600, quality: 0.85 });
          this.aiModal.screenshots = [...(this.aiModal.screenshots || []), { name: file.name, dataUrl }];
        } catch (e) {
          this.aiModal.error = this.msg(e);
        }
      }
    },
    removeResearchShot(idx) {
      this.aiModal.screenshots = (this.aiModal.screenshots || []).filter((_, i) => i !== idx);
    },
    async runAiResearch() {
      if (this.aiModal.busy || !this.cid) return;
      const url = txt(this.aiModal.url);
      const shots = (this.aiModal.screenshots || []).map(s => s.dataUrl).filter(Boolean);
      if (!url && !shots.length) {
        this.aiModal.error = 'Pegá una URL pública https:// o adjuntá 1 a 3 capturas del perfil/feed (ej. Instagram).';
        return;
      }
      if (url && !isSafePublicUrl(url)) {
        this.aiModal.error = 'Pegá una URL pública válida que empiece con https://.';
        return;
      }
      this.aiModal.busy = true; this.aiModal.error = ''; this.aiModal.preview = null;
      try {
        const res = await api().researchBrand(app().tenant.id, this.cid, url, shots);
        this.aiModal.preview = { ...res.research, source_url: res.source_url || url || '' };
      } catch (e) {
        this.aiModal.error = this.msg(e);
      }
      this.aiModal.busy = false;
    },
    async applyAiResearch(overwrite = false) {
      const r = this.aiModal.preview;
      if (!r || !this.form || !this.cid) return;
      const setTxt = (k, v) => { if (v && (overwrite || !txt(this.form[k]))) this.form[k] = v; };
      setTxt('summary', r.summary);
      setTxt('value_proposition', r.value_proposition);
      setTxt('tone_of_voice', r.tone_of_voice);
      setTxt('visual_style', r.visual_style);
      setTxt('dos', r.dos);
      setTxt('donts', r.donts);
      setTxt('hashtags', r.hashtags);
      if (r.source_url) this.form.source_url = r.source_url;
      if (r.locale_variant && LOCALE_LABEL[r.locale_variant]) this.form.locale_variant = r.locale_variant;
      if (Array.isArray(r.brand_colors) && r.brand_colors.length && (overwrite || !this.form.brand_colors.length)) {
        this.form.brand_colors = r.brand_colors.filter(c => validHex(c.hex)).slice(0, LIMITS.brand_colors)
          .map(c => ({ name: c.name || 'Color', hex: c.hex.toUpperCase(), usage: c.usage || '', _k: rowKey() }));
      }
      if (Array.isArray(r.typography) && r.typography.length && (overwrite || !this.form.typography.length)) {
        this.form.typography = r.typography.slice(0, LIMITS.typography)
          .map(t => ({ name: t.name || '', usage: t.usage || '', url: httpsUrl(t.url) ? t.url : '', _k: rowKey() }));
      }
      if (Array.isArray(r.content_pillars) && r.content_pillars.length && (overwrite || !this.form.content_pillars.length)) {
        this.form.content_pillars = r.content_pillars.slice(0, LIMITS.content_pillars)
          .map(p => ({ name: p.name || '', description: p.description || '', share_pct: Number(p.share_pct) || 0, _k: rowKey() }));
      }
      let addedProds = 0, addedAuds = 0;
      if (this.aiModal.applyProducts && Array.isArray(r.products)) {
        const existing = new Set(this.products.map(p => p.name.toLowerCase()));
        const toInsert = [];
        for (const p of r.products.slice(0, 6)) {
          const nm = txt(p.name);
          if (!nm || existing.has(nm.toLowerCase())) continue;
          existing.add(nm.toLowerCase());
          toInsert.push({
            client_id: this.cid, name: nm, summary: p.summary || '', price_text: p.price_text || '',
            highlights: Array.isArray(p.highlights) ? p.highlights : [], active: true,
          });
        }
        if (toInsert.length) {
          try {
            const saved = await api().saveProductsBulk(app().tenant.id, toInsert);
            this.products.push(...saved); addedProds = saved.length;
            emitChange('client_product', 'strategy');
          } catch (_) { /* seguir con el resto */ }
        }
      }
      if (this.aiModal.applyAudiences && Array.isArray(r.audiences)) {
        const existing = new Set(this.audiences.map(a => a.name.toLowerCase()));
        const toInsert = [];
        for (const a of r.audiences.slice(0, 6)) {
          const nm = txt(a.name);
          if (!nm || existing.has(nm.toLowerCase())) continue;
          existing.add(nm.toLowerCase());
          toInsert.push({
            client_id: this.cid, product_id: null, name: nm, description: a.description || '',
            pain_points: Array.isArray(a.pain_points) ? a.pain_points : [],
            desired_outcomes: Array.isArray(a.desired_outcomes) ? a.desired_outcomes : [],
            objections: Array.isArray(a.objections) ? a.objections : [], approved: true,
          });
        }
        if (toInsert.length) {
          try {
            const saved = await api().saveAudiencesBulk(app().tenant.id, toInsert);
            this.audiences.push(...saved); addedAuds = saved.length;
            emitChange('client_audience', 'strategy');
          } catch (_) { /* seguir con el resto */ }
        }
      }
      let addedLogo = 0;
      if (r.logo_url && /^https:\/\//i.test(String(r.logo_url))) {
        const hasLogo = this.creativeAssets.some(a => a.image_url === r.logo_url || isLogoAsset(a));
        if (!hasLogo) {
          try {
            const savedLogo = await api().saveCreativeAsset(app().tenant.id, null, {
              client_id: this.cid, kind: 'logo', name: 'Logo oficial',
              description: `Logotipo oficial detectado en ${r.source_url || this.aiModal.url || 'el sitio web de la marca'}.`,
              image_url: r.logo_url, tags: ['logo', 'identidad'], active: true,
            });
            this.creativeAssets.unshift(savedLogo); addedLogo = 1;
            emitChange('creative_asset', 'strategy');
          } catch (_) { /* opcional */ }
        }
      }
      this.$refs.aiResearch?.close();
      const extras = [
        addedProds ? this.plural(addedProds, 'producto', 'productos') : '',
        addedAuds ? this.plural(addedAuds, 'público', 'públicos') : '',
        addedLogo ? 'el logo oficial' : '',
      ].filter(Boolean).join(', ');
      app().toast('success', 'Investigación aplicada', extras ? `Revisá los campos y guardá la estrategia. Se sumaron ${extras}.` : 'Revisá los campos y guardá la estrategia.');
    },
    openNewProduct() {
      this.prodErr = '';
      this.prodForm = { id: null, name: '', url: '', price_text: '', summary: '', highlightsText: '' };
    },
    editProduct(p) {
      this.prodErr = '';
      this.prodForm = { id: p.id, name: p.name || '', url: p.url || '', price_text: p.price_text || '', summary: p.summary || '', highlightsText: (p.highlights || []).join('\n') };
    },
    async saveProduct() {
      if (this.prodBusy || !this.prodForm || !this.cid) return;
      const payload = {
        client_id: this.cid, name: txt(this.prodForm.name), url: txt(this.prodForm.url) || null,
        price_text: txt(this.prodForm.price_text) || null, summary: txt(this.prodForm.summary) || null,
        highlights: lines(this.prodForm.highlightsText), active: true,
      };
      const err = productError(payload);
      if (err) { this.prodErr = err; return; }
      this.prodBusy = true; this.prodErr = '';
      try {
        const saved = await api().saveProduct(app().tenant.id, this.prodForm.id, payload);
        const i = this.products.findIndex(x => x.id === saved.id);
        i < 0 ? this.products.push(saved) : (this.products[i] = saved);
        this.prodForm = null;
        emitChange('client_product', 'strategy');
        app().toast('success', i < 0 ? 'Producto agregado' : 'Producto guardado', saved.name);
      } catch (e) { this.prodErr = this.msg(e); }
      this.prodBusy = false;
    },
    removeProduct(p) {
      this.confirm('¿Eliminar producto?', `Se va a eliminar «${p.name}» del catálogo. Los públicos vinculados quedan como públicos de marca.`, 'Eliminar', async () => {
        try {
          await api().deleteProduct(app().tenant.id, p.id);
          this.products = this.products.filter(x => x.id !== p.id);
          this.audiences = this.audiences.map(a => (a.product_id === p.id ? { ...a, product_id: null } : a));
          emitChange('client_product', 'strategy');
          app().toast('success', 'Producto eliminado', p.name);
        } catch (e) { app().toast('error', 'No se pudo eliminar', this.msg(e)); }
      }, true);
    },
    async researchProductAudiences(p) {
      if (this.researchingProdId || !this.cid) return;
      this.researchingProdId = p.id;
      try {
        const res = await api().researchProduct(app().tenant.id, this.cid, p.id);
        let added = 0;
        for (const a of (res.audiences || []).slice(0, 5)) {
          if (!txt(a.name)) continue;
          const saved = await api().saveAudience(app().tenant.id, null, {
            client_id: this.cid, product_id: p.id, name: a.name, description: a.description || '',
            pain_points: Array.isArray(a.pain_points) ? a.pain_points : [],
            desired_outcomes: Array.isArray(a.desired_outcomes) ? a.desired_outcomes : [],
            objections: Array.isArray(a.objections) ? a.objections : [], approved: true,
          });
          this.audiences.push(saved); added++;
        }
        if (added) emitChange('client_audience', 'strategy');
        app().toast('success', 'Públicos investigados', `Se sumaron ${this.plural(added, 'público', 'públicos')} para «${p.name}».`);
        this.$nextTick(() => this.goSection('audiences'));
      } catch (e) { app().toast('error', 'No se pudieron investigar públicos', this.msg(e)); }
      this.researchingProdId = null;
    },
    openNewAudience() {
      this.audErr = '';
      this.audForm = { id: null, product_id: '', name: '', description: '', painsText: '', desiresText: '', objectionsText: '', approved: true };
    },
    editAudience(a) {
      this.audErr = '';
      this.audForm = {
        id: a.id, product_id: a.product_id || '', name: a.name || '', description: a.description || '',
        painsText: (a.pain_points || []).join('\n'), desiresText: (a.desired_outcomes || []).join('\n'),
        objectionsText: (a.objections || []).join('\n'), approved: a.approved !== false,
      };
    },
    async saveAudience() {
      if (this.audBusy || !this.audForm || !this.cid) return;
      const payload = {
        client_id: this.cid, product_id: this.audForm.product_id || null, name: txt(this.audForm.name),
        description: txt(this.audForm.description) || null,
        pain_points: lines(this.audForm.painsText), desired_outcomes: lines(this.audForm.desiresText),
        objections: lines(this.audForm.objectionsText), approved: this.audForm.approved !== false,
      };
      const err = audienceError(payload);
      if (err) { this.audErr = err; return; }
      this.audBusy = true; this.audErr = '';
      try {
        const saved = await api().saveAudience(app().tenant.id, this.audForm.id, payload);
        const i = this.audiences.findIndex(x => x.id === saved.id);
        i < 0 ? this.audiences.push(saved) : (this.audiences[i] = saved);
        this.audForm = null;
        emitChange('client_audience', 'strategy');
        app().toast('success', i < 0 ? 'Público agregado' : 'Público guardado', saved.name);
      } catch (e) { this.audErr = this.msg(e); }
      this.audBusy = false;
    },
    async toggleAudienceApproved(a) {
      if (!this.canEdit) return;
      try {
        const saved = await api().saveAudience(app().tenant.id, a.id, { ...a, approved: !a.approved });
        const i = this.audiences.findIndex(x => x.id === a.id);
        if (i >= 0) this.audiences[i] = saved;
        emitChange('client_audience', 'strategy');
      } catch (e) { app().toast('error', 'No se pudo actualizar', this.msg(e)); }
    },
    removeAudience(a) {
      this.confirm('¿Eliminar público?', `Se va a eliminar «${a.name}» de los públicos detallados.`, 'Eliminar', async () => {
        try {
          await api().deleteAudience(app().tenant.id, a.id);
          this.audiences = this.audiences.filter(x => x.id !== a.id);
          emitChange('client_audience', 'strategy');
          app().toast('success', 'Público eliminado', a.name);
        } catch (e) { app().toast('error', 'No se pudo eliminar', this.msg(e)); }
      }, true);
    },
    // ---- Biblioteca de activos creativos (Fase 2)
    get filteredAssets() {
      return this.assetFilter ? this.creativeAssets.filter(a => a.kind === this.assetFilter) : this.creativeAssets;
    },
    openNewAsset() {
      this.assetErr = '';
      this.assetForm = { id: null, kind: this.assetFilter || 'persona', name: '', description: '', image_url: '', storage_path: '', tagsText: '' };
    },
    editAsset(a) {
      this.assetErr = '';
      this.assetForm = { id: a.id, kind: a.kind || 'persona', name: a.name || '', description: a.description || '', image_url: a.image_url || '', storage_path: a.storage_path || '', tagsText: (a.tags || []).join(', ') };
    },
    async uploadAssetFile(ev) {
      const file = ev.target?.files?.[0];
      if (!file || !this.assetForm || !this.cid) return;
      if (file.size > 10 * 1024 * 1024) { this.assetErr = 'La imagen supera los 10 MB.'; return; }
      this.assetUploading = true; this.assetErr = '';
      try {
        const res = await api().uploadAssetImage(app().tenant.id, this.cid, file);
        this.assetForm.storage_path = res.storage_path || '';
        this.assetForm.image_url = res.image_url || '';
      } catch (e) { this.assetErr = this.msg(e); }
      this.assetUploading = false;
    },
    async saveAsset() {
      if (this.assetBusy || !this.assetForm || !this.cid) return;
      const payload = {
        client_id: this.cid, kind: this.assetForm.kind, name: txt(this.assetForm.name),
        description: txt(this.assetForm.description) || null,
        image_url: txt(this.assetForm.image_url) || null,
        storage_path: txt(this.assetForm.storage_path) || null,
        tags: String(this.assetForm.tagsText || '').split(',').map(txt).filter(Boolean),
        active: true,
      };
      const err = assetError(payload);
      if (err) { this.assetErr = err; return; }
      this.assetBusy = true; this.assetErr = '';
      try {
        const saved = await api().saveCreativeAsset(app().tenant.id, this.assetForm.id, payload);
        const i = this.creativeAssets.findIndex(x => x.id === saved.id);
        i < 0 ? this.creativeAssets.unshift(saved) : (this.creativeAssets[i] = saved);
        this.assetForm = null;
        emitChange('creative_asset', 'strategy');
        app().toast('success', i < 0 ? 'Activo agregado' : 'Activo guardado', saved.name);
      } catch (e) { this.assetErr = this.msg(e); }
      this.assetBusy = false;
    },
    removeAsset(a) {
      this.confirm('¿Eliminar activo creativo?', `Se va a quitar «${a.name}» de la biblioteca del cliente.`, 'Eliminar', async () => {
        try {
          await api().deleteCreativeAsset(app().tenant.id, a.id);
          this.creativeAssets = this.creativeAssets.filter(x => x.id !== a.id);
          emitChange('creative_asset', 'strategy');
          app().toast('success', 'Activo eliminado', a.name);
        } catch (e) { app().toast('error', 'No se pudo eliminar', this.msg(e)); }
      }, true);
    },

    // ---- confirmaciones
    confirm(title, desc, ok, run, destructive = false) { this.ask = { title, desc, ok, run, destructive }; this.$refs.ask.showModal(); },
    async askOk() { const run = this.ask.run; this.$refs.ask.close(); if (run) await run(); },

    // ---- atajos y búsqueda global
    onKey(e) {
      if (app().page !== 'strategy') return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.cid && !this.$refs.ask.open) { e.preventDefault(); if (this.dirty && this.canEdit) this.save(); return; }
      if (shortcutBlocked(e)) return;
      const k = e.key.toLowerCase();
      if (!this.cid && e.key === '/') { e.preventDefault(); this.$refs.search?.focus(); }
      else if (this.cid && k === 'h') { e.preventDefault(); this.openHistory(); }
      else if (this.cid && k === 'p') { e.preventDefault(); this.printDoc(); }
      else if (this.cid && e.key === 'Escape') { e.preventDefault(); this.back(); }
    },
    search(q) {
      if (!this.loaded && app().view === 'app' && this.canView) { this.load(true); return []; }
      if (!q) return [];
      return this.rows.filter(r => r.status !== 'churned' && (r.name + ' ' + STATUS_LABEL[r.st] + ' estrategia marca').toLowerCase().includes(q))
        .map(r => ({ label: 'Estrategia de ' + r.name, sub: STATUS_LABEL[r.st] + (r.s ? ' · ' + r.pct + ' % completa · versión ' + r.s.version : ''), icon: 'target',
          run: () => this.openStrategy(r.id) }));
    },
    commands() {
      if (!this.canView) return [];
      return [{ label: 'Abrir estrategia de…', icon: 'target', run: () => { app().go('strategy'); this.closeEditor(); this.$nextTick(() => this.$refs.search?.focus()); } },
        { label: 'Clientes sin estrategia', icon: 'target', run: () => { app().go('strategy'); this.closeEditor(); this.clearFilters(); this.f.status = 'none'; } }];
    },
  };
}

register({
  // Vive en la ficha del cliente (pestaña «Estrategia»): fuera del menú lateral; la ruta #/estrategia, ⌘K y openStrategy(client_id) siguen andando.
  id: 'strategy', path: 'estrategia', label: 'Estrategia', icon: 'target', group: 'Clientes', order: 25, menu: false, parent: 'clients',
  permission: ['clientes:view', 'contenidos:view'], template: '/views/strategy.html', component: strategyPage,
  search: q => instanceOf('strategy')?.search(q) || [],
  commands: () => instanceOf('strategy')?.commands() || [],
});
