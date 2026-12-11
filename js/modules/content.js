// Módulo Contenidos: calendario editorial por cliente (mes, semana, tablero por estado y lista), panel de la pieza con su copy,
// material y comentarios, flujo de aprobación (interna → cliente → aprobado → programado → publicado) y el link de aprobación
// que se le manda al cliente (share_link kind 'content', sin cuenta).
//
// Permisos (la base los vuelve a validar; la demo aplica las mismas reglas y mensajes):
//  * contenidos:view → ve el calendario.
//  * contenidos:manage → crea, edita, mueve de fecha, cambia cualquier estado y comparte el link de aprobación.
//  * Sin manage, la persona asignada puede pasar su pieza a «En producción» o «Revisión interna» (set_content_status).
import { app, emitChange, cfg, demo, db, check, functionError, store, dayNum, addDays, helpers, register, instanceOf, LABELS, guardDialog, closeGuarded, focusFirstError, pick, shortcutBlocked } from '../core.js';
import { table, delay, fail, deny, demoMeId, demoHas, nowIso, uid } from '../demo/db.js';
import { shareUrl, newToken } from '../data/share.js';
import * as A from '../data/agency.js';
import { mergeImage, applyGeneratedImage, acceptEdits } from '../data/creative-images.js';
import { dragCard } from '../drag.js';
import { brandGuide, inkOn } from '../data/strategy.js';
import {
  IDEA_ANGLES, ANGLE_LABEL, SOURCE_KINDS, SOURCE_LABEL, OUTPUT_FORMATS, FORMAT_BY_KEY,
  VISUAL_PACK_KINDS, VISUAL_PACK_LABEL, POST_CHANNELS, CLONE_FORMATS, CLONE_FORMAT_LABEL,
  ASSET_KIND_LABEL, isLogoAsset, normalizeAssetUrls, isImageAssetUrl, compressImageFile,
  FUNNEL_STAGES, FUNNEL_LABEL, ASPECT_RATIOS,
  AD_INDUSTRIES, AD_INDUSTRY_LABEL, AD_SOURCE_LABEL,
  PUBLISH_TARGETS, PUBLISH_TARGET_LABEL, META_CAMPAIGN_OBJECTIVES, META_OBJECTIVE_LABEL, META_AD_CTAS,
  ideaError, packError, packTargetFormat, adReferenceError, metaAdLibraryUrl, pinterestAdSearchUrl, publishSocialError, metaCampaignError,
  formatOutputToContentItem, packItemToContentItem, renderVisualCardDataUrl,
  simulateHeadlines, simulateRepurpose, simulateCarouselVisual, simulatePostPack, simulateStoryPack, simulateAdPack,
  simulateAdAnalysis, simulateAdClone, simulateMetaPublish, simulateMetaTargets,
} from '../data/creative.js';
import { cap } from '../data/text.js';

const VIEW = 'contenidos:view', MANAGE = 'contenidos:manage';
export const NO_EDIT = 'No tenés permiso para editar este contenido.';
export const STATUSES = Object.keys(LABELS.contentStatus);
export const CHANNELS = Object.keys(LABELS.contentChannel);
export const FORMATS = Object.keys(LABELS.contentFormat);
const DONE = ['approved', 'scheduled', 'published'];
const MODES = ['calendar', 'week', 'board', 'list', 'ideas'];
const MODE_LABEL = { calendar: 'calendario', week: 'semana', board: 'tablero', list: 'lista', ideas: 'ideas IA' };

/** Transiciones válidas de estado (las mismas que valida set_content_status). */
export const TRANSITIONS = {
  idea: ['in_progress'],
  in_progress: ['idea', 'internal_review'],
  internal_review: ['in_progress', 'client_review'],
  client_review: ['approved', 'changes_requested', 'internal_review'],
  changes_requested: ['in_progress', 'internal_review', 'client_review'],
  approved: ['scheduled', 'published', 'in_progress', 'client_review'],
  scheduled: ['published', 'approved'],
  published: [],
};
/** Estados a los que puede mover su pieza la persona asignada sin contenidos:manage. */
export const ASSIGNEE_TARGETS = ['in_progress', 'internal_review'];
/** Texto del botón de cada cambio de estado en el panel. */
export const ACTION_LABEL = {
  idea: 'Volver a idea', in_progress: 'Pasar a producción', internal_review: 'Enviar a revisión interna', client_review: 'Enviar al cliente',
  approved: 'Marcar aprobado', changes_requested: 'Pedir cambios', scheduled: 'Marcar programada', published: 'Marcar publicada',
};
/** Ícono de cada estado (los mismos de las acciones del panel): el estado nunca se distingue solo por color. */
export const STATUS_ICON = { idea: 'circle-dashed', in_progress: 'pencil', internal_review: 'eye', client_review: 'send', changes_requested: 'message',
  approved: 'check', scheduled: 'clock', published: 'globe' };
/** Tablero en 4 carriles (caben en 1280 px sin scroll lateral). Soltar una tarjeta en un carril:
 *  - mismo carril: pregunta a cuál de los otros estados del carril (nunca cambia sola);
 *  - otro carril con un único estado válido (según TRANSITIONS y los permisos): lo aplica;
 *  - otro carril con varios estados válidos: abre una elección corta;
 *  - ninguno válido: avisa a qué estados se puede pasar desde el actual. */
export const LANES = [
  { id: 'produccion', label: 'Producción', statuses: ['idea', 'in_progress'] },
  { id: 'revision', label: 'Revisión', statuses: ['internal_review', 'client_review', 'changes_requested'] },
  { id: 'listas', label: 'Listas', statuses: ['approved', 'scheduled'] },
  { id: 'publicadas', label: 'Publicadas', statuses: ['published'] },
];
export const laneOf = status => LANES.find(l => l.statuses.includes(status))?.id || null;
/** Estados del carril `laneId` a los que se puede pasar la pieza (excluye el actual). */
export const laneTargets = (item, laneId, who) => (LANES.find(l => l.id === laneId)?.statuses || []).filter(s => s !== item?.status && !statusError(item, s, who));
/** Largo máximo (o recomendado) del texto por canal. */
export const CHANNEL_LIMITS = {
  instagram: { max: 2200, hint: 'Instagram corta el texto a las 2200 letras y muestra ~125 antes del «más».' },
  facebook: { max: 63206, hint: 'Facebook: los primeros ~80 caracteres son los que se leen sin abrir el post.' },
  tiktok: { max: 2200, hint: 'TikTok: hasta 2200 caracteres con hashtags incluidos.' },
  linkedin: { max: 3000, hint: 'LinkedIn: hasta 3000 caracteres; se ven ~210 antes del «ver más».' },
  x: { max: 280, hint: 'X: 280 caracteres por posteo (los links cuentan como 23).' },
  youtube: { max: 5000, hint: 'YouTube: descripción de hasta 5000 caracteres; el título, hasta 100.' },
  ads: { max: 125, hint: 'Anuncios: Meta recomienda hasta 125 caracteres de texto principal.', soft: true },
  email: { max: null, hint: 'Email: asunto de menos de 50 caracteres y un solo llamado a la acción.' },
  blog: { max: null, hint: 'Blog: pensá en un título de menos de 60 caracteres para buscadores.' },
  other: { max: null, hint: '' },
};
/** Sigla del canal para los chips del calendario. */
export const CHANNEL_SHORT = { instagram: 'IG', facebook: 'FB', tiktok: 'TT', linkedin: 'IN', x: 'X', youtube: 'YT', blog: 'BL', email: 'EM', ads: 'AD', other: '··' };

// ---- funciones puras
export const isHttps = v => { if (!v) return true; try { const u = new URL(String(v).trim()); return u.protocol === 'https:' && !!u.hostname; } catch (_) { return false; } };
export const timeText = t => (t ? String(t).slice(0, 5) : '');
export const canTransition = (from, to) => !!TRANSITIONS[from]?.includes(to);
/** '' si la persona puede pasar la pieza a `to`; si no, el motivo (mismo texto que la base). */
export function statusError(item, to, { canManage = false, meId = null } = {}) {
  if (!LABELS.contentStatus[to]) return 'Estado de contenido inválido.';
  if (!canManage && !(item?.assigned_to && item.assigned_to === meId && ASSIGNEE_TARGETS.includes(to))) return NO_EDIT;
  if (!canTransition(item?.status, to)) return `No se puede pasar de «${LABELS.contentStatus[item?.status] || item?.status}» a «${LABELS.contentStatus[to]}».`;
  return '';
}
/** Estados a los que se puede pasar desde el actual con esos permisos. */
export const allowedTargets = (item, who) => (TRANSITIONS[item?.status] || []).filter(to => !statusError(item, to, who));
/** ¿Pide acción de la persona asignada? Cambios pedidos, o se publica en ≤ 2 días y no está aprobada. */
export const needsAction = (ci, today) => ci.status === 'changes_requested'
  || (!!ci.publish_on && !DONE.includes(ci.status) && dayNum(ci.publish_on) - dayNum(today) <= 2);
export const weekDays = d => { const m = A.weekStart(d); return Array.from({ length: 7 }, (_, i) => addDays(m, i)); };
/** Cuadrícula del mes (lunes a domingo): semanas completas que cubren el mes, con los días de los meses vecinos marcados. */
export function monthGrid(month, today) {
  const first = A.periodOf(month), last = A.periodEnd(first), weeks = [];
  for (let w = A.weekStart(first); w <= last; w = addDays(w, 7)) {
    weeks.push(Array.from({ length: 7 }, (_, i) => {
      const date = addDays(w, i);
      return { date, day: Number(date.slice(8)), inMonth: date.slice(0, 7) === first.slice(0, 7), isToday: date === today, weekend: i >= 5, past: date < today };
    }));
  }
  return weeks;
}
/** Agrupa piezas por fecha de publicación (ordenadas por hora y título). */
export function byDay(items) {
  const map = new Map();
  for (const ci of items) { if (!ci.publish_on) continue; const k = ci.publish_on; map.has(k) ? map.get(k).push(ci) : map.set(k, [ci]); }
  for (const list of map.values()) list.sort(cmpItems);
  return map;
}
export const cmpItems = (a, b) => (a.publish_on || '9999').localeCompare(b.publish_on || '9999') || timeText(a.publish_time || '99').localeCompare(timeText(b.publish_time || '99'))
  || String(a.title).localeCompare(String(b.title));
/** ¿Editar estos campos de una pieza aprobada la vuelve a revisión interna? (trigger de la base) */
export const clearsApproval = (prev, patch) => prev?.status === 'approved'
  && (('copy' in patch && (patch.copy || null) !== (prev.copy || null))
    || ('asset_url' in patch && (patch.asset_url || null) !== (prev.asset_url || null))
    || ('asset_urls' in patch && JSON.stringify(patch.asset_urls || []) !== JSON.stringify(prev.asset_urls || [])));
/** Valida una pieza completa. Devuelve el primer error o ''. */
export function itemErrors(ci) {
  const title = String(ci.title || '').trim(), e = {};
  if (!ci.client_id) e.client_id = 'Elegí el cliente.';
  if (!title || title.length > 200) e.title = 'Escribí un título (hasta 200 caracteres).';
  if (!LABELS.contentChannel[ci.channel]) e.channel = 'Elegí el canal.';
  if (!LABELS.contentFormat[ci.format]) e.format = 'Elegí el formato.';
  if (ci.publish_on && !/^\d{4}-\d{2}-\d{2}$/.test(ci.publish_on)) e.publish_on = 'La fecha de publicación no es válida.';
  if (ci.publish_time && !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(ci.publish_time)) e.publish_time = 'La hora tiene que tener la forma 18:30.';
  else if (ci.publish_time && !ci.publish_on) e.publish_on = 'Elegí la fecha antes de la hora.';
  if (ci.copy && ci.copy.length > 10000) e.copy = 'El texto es demasiado largo (máximo 10.000 caracteres).';
  if (!isHttps(ci.asset_url)) e.asset_url = 'El link del material tiene que empezar con https:// (Drive, Canva, Figma…).';
  if (Array.isArray(ci.asset_urls) && ci.asset_urls.some(u => !u || !isHttps(u))) e.asset_url = 'Todos los links de láminas tienen que empezar con https://.';
  if (!isHttps(ci.published_url)) e.published_url = 'El link de la publicación tiene que empezar con https://.';
  return e;
}
export function validateItem(ci) { return Object.values(itemErrors(ci))[0] || ''; }

const WRITABLE = ['client_id', 'project_id', 'title', 'channel', 'format', 'publish_on', 'publish_time', 'copy', 'asset_url', 'asset_urls', 'assigned_to', 'task_id', 'published_url'];
const EMPTY = { id: null, client_id: '', project_id: '', title: '', channel: 'instagram', format: 'post', publish_on: '', publish_time: '', status: 'idea',
  copy: '', asset_url: '', asset_urls: [], assigned_to: '', task_id: '', published_url: '' };
const EMPTY_FILTERS = () => ({ q: '', clients: [], channels: [], formats: [], statuses: [], assignees: [], quick: null, mine: false });
const fmtCache = new Map();
const fmt = (opts, d) => {
  const k = JSON.stringify(opts);
  if (!fmtCache.has(k)) { try { fmtCache.set(k, new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { ...opts, timeZone: 'UTC' })); } catch (_) { fmtCache.set(k, new Intl.DateTimeFormat('es-AR', { ...opts, timeZone: 'UTC' })); } }
  return fmtCache.get(k).format(new Date(dayNum(d) * 864e5)).replace(/\./g, '').replace(/ de /g, ' ');
};


// ---------------------------------------------------------------------------
// Datos: Supabase real o demo en memoria (misma interfaz y mismos errores)
// ---------------------------------------------------------------------------
const realApi = {
  async load(tid) {
    const none = Promise.resolve({ data: [] });
    const [items, clients, projects, members, tasks, links] = await Promise.all([
      db.from('content_item').select('*').eq('tenant_id', tid).order('publish_on', { nullsFirst: false }),
      db.from('client').select('id, name, is_internal, archived_at, owner_id').eq('tenant_id', tid).order('name'),
      db.from('project').select('id, name, client_id, kind, status, archived_at').eq('tenant_id', tid).order('name'),
      db.from(app().memberTable).select('id, name, title, active').eq('tenant_id', tid).eq('kind', 'human').order('name'),   // sin los agentes de IA
      app().hasAny('tareas:view', 'tareas:manage') ? db.from('task').select('id, title, project_id, status').eq('tenant_id', tid).order('created_at', { ascending: false }).limit(1000) : none,
      app().has(MANAGE) ? db.from('share_link').select('*').eq('tenant_id', tid).eq('kind', 'content').is('revoked_at', null).order('created_at', { ascending: false }) : none,
    ]).then(r => r.map(check));
    return { items, clients, projects, members, tasks, links };
  },
  async myActionCount(tid, meId) {
    const rows = check(await db.from('content_item').select('id, status, publish_on').eq('tenant_id', tid).eq('assigned_to', meId).not('status', 'in', '(approved,scheduled,published)'));
    return rows.filter(r => needsAction(r, app().today)).length;
  },
  async save(tid, id, values) {
    const q = id ? db.from('content_item').update(values).eq('tenant_id', tid).eq('id', id)
                 : db.from('content_item').insert({ ...values, tenant_id: tid });
    return check(await q.select().single());
  },
  async saveBulk(tid, rows) {
    if (!rows.length) return [];
    return check(await db.from('content_item').insert(rows.map(r => ({ ...r, tenant_id: tid }))).select());
  },
  async setStatus(_, id, status, comment) { return check(await db.rpc('set_content_status', { p_item_id: id, p_status: status, p_comment: comment || null })); },
  async remove(tid, id) { check(await db.from('content_item').delete().eq('tenant_id', tid).eq('id', id).select('id').single()); },
  async comments(tid, id) { return check(await db.from('content_comment').select('*').eq('tenant_id', tid).eq('content_item_id', id).order('created_at')); },
  async addComment(tid, id, body) {
    return check(await db.from('content_comment').insert({ tenant_id: tid, content_item_id: id, member_id: app().me.id, author_name: null, kind: 'comment', body }).select().single());
  },
  async createLink(_, client_id, label) {
    return check(await db.rpc('create_share_link', { p_kind: 'content', p_client_id: client_id, p_proposal_id: null, p_label: label, p_expires_at: null }));
  },
  async revokeLink(_, id) { check(await db.rpc('revoke_share_link', { p_id: id })); },
  // Guía de marca: la estrategia del cliente (docs/DATA-MODEL.md → «Estrategia de cliente»)
  async strategy(tid, cid) { return check(await db.from('client_strategy').select('*').eq('tenant_id', tid).eq('client_id', cid).maybeSingle()); },
  // Estudio Creativo IA: productos, públicos, ideas, activos, packs visuales y biblioteca de anuncios ganadores
  async creativeContext(tid, cid) {
    const [products, audiences, ideas, assets, packs, references] = await Promise.all([
      db.from('client_product').select('*').eq('tenant_id', tid).eq('client_id', cid).eq('active', true).order('name'),
      db.from('client_audience').select('*').eq('tenant_id', tid).eq('client_id', cid).order('created_at'),
      db.from('content_idea').select('*').eq('tenant_id', tid).eq('client_id', cid).order('created_at', { ascending: false }).limit(50),
      db.from('creative_asset').select('*').eq('tenant_id', tid).eq('client_id', cid).eq('active', true).order('created_at', { ascending: false }),
      db.from('creative_pack').select('*').eq('tenant_id', tid).eq('client_id', cid).order('created_at', { ascending: false }).limit(40),
      db.from('ad_reference').select('*').eq('tenant_id', tid).order('created_at', { ascending: false }).limit(80),
    ]).then(r => r.map(x => (x.error && /does not exist|42P01/i.test(x.error.message) ? [] : check(x))));
    const withPath = (assets || []).filter(a => a.storage_path);
    if (withPath.length) {
      try {
        const { data: signedList } = await db.storage.from('creative-assets').createSignedUrls(withPath.map(a => a.storage_path), 60 * 60 * 24 * 365);
        const byPath = new Map((signedList || []).filter(s => s?.path && s?.signedUrl).map(s => [s.path, s.signedUrl]));
        for (const a of assets) if (a.storage_path && byPath.has(a.storage_path)) a.image_url = byPath.get(a.storage_path);
      } catch { /* mantener URLs existentes */ }
    }
    return { products, audiences, ideas, assets, packs, references };
  },
  async suggestHeadlines(_, cid, { product_id, topic, count = 25 }) {
    const { data, error } = await db.functions.invoke('creative-studio', { body: { action: 'suggest_headlines', client_id: cid, product_id: product_id || null, topic, count } });
    if (error) {
      const e = await functionError(error, 'creative-studio');
      throw new Error(e.message || 'No se pudieron proponer titulares.');
    }
    return data;
  },
  async generateRepurpose(_, payload) {
    const { data, error } = await db.functions.invoke('creative-studio', { body: { action: 'generate_repurpose', ...payload } });
    if (error) {
      const e = await functionError(error, 'creative-studio');
      throw new Error(e.message || 'No se pudo generar la idea en 7 formatos.');
    }
    return data;
  },
  async updateIdea(tid, id, patch) {
    return check(await db.from('content_idea').update(patch).eq('tenant_id', tid).eq('id', id).select().single());
  },
  async deleteIdea(tid, id) {
    check(await db.from('content_idea').delete().eq('tenant_id', tid).eq('id', id).select('id').single());
  },
  async generateVisualPack(_, payload) {
    const actionByKind = {
      carousel_visual: 'generate_carousel_visual',
      post_pack: 'generate_post_pack',
      story_pack: 'generate_story_pack',
      ad_pack: 'generate_ad_pack',
    };
    const action = actionByKind[payload.kind] || 'generate_ad_pack';
    const { data, error } = await db.functions.invoke('creative-studio', { body: { action, ...payload } });
    if (error) {
      const e = await functionError(error, 'creative-studio');
      throw new Error(e.message || 'No se pudo generar el pack visual.');
    }
    return data;
  },
  async generateVisualImage(_, payload) {
    const { data, error } = await db.functions.invoke('creative-studio', { body: { action: 'generate_visual_image', ...payload } });
    if (error) {
      const e = await functionError(error, 'creative-studio');
      throw new Error(e.message || 'No se pudo generar la imagen con IA.');
    }
    return data;
  },
  async updatePack(tid, id, patch) {
    return check(await db.from('creative_pack').update(patch).eq('tenant_id', tid).eq('id', id).select().single());
  },
  async deletePack(tid, id) {
    check(await db.from('creative_pack').delete().eq('tenant_id', tid).eq('id', id).select('id').single());
  },
  // Fase 3: Clonador de Anuncios + Biblioteca por rubro
  async saveAdReference(tid, id, values) {
    const q = id ? db.from('ad_reference').update(values).eq('tenant_id', tid).eq('id', id)
                 : db.from('ad_reference').insert({ ...values, tenant_id: tid, created_by: app().me?.id || null });
    return check(await q.select().single());
  },
  async deleteAdReference(tid, id) {
    check(await db.from('ad_reference').delete().eq('tenant_id', tid).eq('id', id).select('id').single());
  },
  async analyzeAd(_, payload) {
    const { data, error } = await db.functions.invoke('creative-studio', { body: { action: 'analyze_ad', ...payload } });
    if (error) {
      const e = await functionError(error, 'creative-studio');
      throw new Error(e.message || 'No se pudo analizar el anuncio.');
    }
    return data;
  },
  async cloneAd(_, payload) {
    const { data, error } = await db.functions.invoke('creative-studio', { body: { action: 'clone_ad', ...payload } });
    if (error) {
      const e = await functionError(error, 'creative-studio');
      throw new Error(e.message || 'No se pudo clonar el anuncio.');
    }
    return data;
  },
  // Fase 4: Publicación directa en redes y Meta Ads
  async metaPublishContext(tid, cid) {
    const safe = r => (r.error && /does not exist|42P01|42501/i.test(r.error.message) ? [] : check(r));
    const history = () => db.from('publish_job').select('*').eq('tenant_id', tid).eq('client_id', cid).order('created_at', { ascending: false });
    const [connections, accounts, pending, recent] = await Promise.all([
      db.from('connection').select('id, name, provider').eq('tenant_id', tid).eq('provider', 'meta_ads').not('secret_set_at', 'is', null),
      db.from('connection_account').select('id, connection_id, external_id, name, client_id').eq('tenant_id', tid),
      history().in('status', ['sending', 'uncertain']),
      history().not('status', 'in', '(sending,uncertain)').limit(5),
    ]).then(r => r.map(safe));
    const connIds = new Set(connections.map(c => c.id));
    return { connections, accounts: accounts.filter(a => connIds.has(a.connection_id) && a.client_id === cid), jobs: [...pending, ...recent] };
  },
  async reconcilePublish(_, payload) {
    const { data, error } = await db.functions.invoke('meta-publish', { body: { action: 'reconcile', ...payload } });
    if (error) {
      const e = await functionError(error, 'meta-publish');
      throw new Error(e.message || 'No se pudo conciliar el envío. Actualizá el historial.');
    }
    return data;
  },
  async listMetaTargets(_, { connection_id, client_id }) {
    if (!connection_id) return { pages: [], ig_accounts: [] };
    const { data, error } = await db.functions.invoke('meta-publish', { body: { action: 'list_targets', connection_id, client_id } });
    if (error) {
      const e = await functionError(error, 'meta-publish');
      throw new Error(e.message || 'No se pudieron consultar los destinos autorizados en Meta.');
    }
    return { pages: data?.pages || [], ig_accounts: data?.ig_accounts || [], campaigns_enabled: data?.campaigns_enabled === true };
  },
  async publishSocial(_, payload) {
    const { data, error } = await db.functions.invoke('meta-publish', { body: { action: 'publish_social', ...payload } });
    if (error) {
      const e = await functionError(error, 'meta-publish');
      throw new Error(e.message || 'No se pudo publicar en Meta.');
    }
    return data;
  },
  async createMetaCampaign(_, payload) {
    const { data, error } = await db.functions.invoke('meta-publish', { body: { action: 'create_campaign', ...payload } });
    if (error) {
      const e = await functionError(error, 'meta-publish');
      throw new Error(e.message || 'No se pudo crear la campaña en Meta Ads.');
    }
    return data;
  },
};

const CI = () => table('content_item');
const demoIntent = (target, payload) => JSON.stringify([target, ...Object.keys(payload).sort().map(k => [k, payload[k]])]);
const demoGet = id => { if (!demoHas(VIEW)) fail('No existe o no tenés acceso.', 'P0002'); const r = CI().get(id); if (!r) fail('No existe o no tenés acceso.', 'P0002'); return r; };
function demoCheck(next) {
  const err = validateItem(next); if (err) fail(err);
  const cl = table('client').get(next.client_id); if (!cl) fail('El cliente no existe.', 'P0002');
  if (next.project_id) { const p = table('project').get(next.project_id); if (!p) fail('El proyecto no existe.', 'P0002'); if (p.client_id !== next.client_id) fail('El proyecto no es de ese cliente.'); }
  if (next.assigned_to && !table('member').get(next.assigned_to)) fail('La persona no existe.', 'P0002');
  if (next.task_id && !table('task').get(next.task_id)) fail('La tarea no existe.', 'P0002');
}
const clean = v => { const o = { ...v }; for (const k of ['project_id', 'publish_on', 'publish_time', 'copy', 'asset_url', 'assigned_to', 'task_id', 'published_url']) if (k in o && !o[k]) o[k] = null; return o; };
export const demoApi = {
  async load() {
    await delay(300);
    if (!demoHas(VIEW)) deny('No tenés permiso para ver los contenidos.');
    return {
      items: CI().list(),
      clients: table('client').list().map(({ id, name, is_internal, archived_at, owner_id }) => ({ id, name, is_internal, archived_at, owner_id })),
      projects: table('project').list().map(({ id, name, client_id, kind, status, archived_at }) => ({ id, name, client_id, kind, status, archived_at })),
      members: table('member').list(m => m.kind !== 'ai').map(({ id, name, title, active }) => ({ id, name, title, active })),
      tasks: demoHas('tareas:view') || demoHas('tareas:manage') ? table('task').list().map(({ id, title, project_id, status }) => ({ id, title, project_id, status })) : [],
      links: demoHas(MANAGE) ? table('share_link').list(l => l.kind === 'content' && !l.revoked_at).sort((a, b) => b.created_at.localeCompare(a.created_at)) : [],
    };
  },
  async myActionCount() { return CI().list(c => c.assigned_to === demoMeId() && needsAction(c, app().today)).length; },
  async save(_, id, values) {
    await delay();
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const v = clean(pick(values, WRITABLE));
    if ('title' in v) v.title = String(v.title).trim();
    if ('asset_urls' in v || 'asset_url' in v) {
      const prevRow = id ? CI().get(id) : null;
      const effUrl = 'asset_url' in v ? v.asset_url : prevRow?.asset_url;
      const effList = 'asset_urls' in v ? v.asset_urls : prevRow?.asset_urls;
      const normList = normalizeAssetUrls(effList, effUrl);
      v.asset_urls = normList;
      if (!effUrl && normList.length) v.asset_url = normList[0];
    }
    const prev = id ? demoGet(id) : null, next = { ...(prev || { ...EMPTY, id: undefined }), ...v };
    demoCheck(next);
    if (!prev) {
      const status = ['idea', 'in_progress'].includes(values.status) ? values.status : 'idea';
      const { id: _x, ...blank } = clean(EMPTY);
      return CI().insert({ ...blank, asset_urls: [], ...v, status, sent_to_client_at: null, approved_at: null, approved_by_name: null });
    }
    if (clearsApproval(prev, v)) Object.assign(v, { status: 'internal_review', approved_at: null, approved_by_name: null });   // trigger de la base
    return CI().update(id, v);
  },
  async saveBulk(tid, rows) {
    const out = [];
    for (const r of rows) out.push(await this.save(tid, null, r));
    return out;
  },
  async setStatus(_, id, status, comment) {
    await delay(180);
    const ci = demoGet(id), me = table('member').get(demoMeId());
    const err = statusError(ci, status, { canManage: demoHas(MANAGE), meId: demoMeId() });
    if (err) err === NO_EDIT ? deny(err) : fail(err);
    const body = String(comment || '').trim();
    if (status === 'changes_requested' && !body) fail('Escribí qué cambios hacen falta.');
    if (body.length > 2000) fail('El comentario es demasiado largo (máximo 2000 caracteres).');
    const patch = { status };
    if (status === 'client_review') patch.sent_to_client_at = nowIso();
    if (status === 'approved' && ci.status === 'client_review') Object.assign(patch, { approved_at: nowIso(), approved_by_name: me.name });
    if (['idea', 'in_progress', 'internal_review', 'client_review', 'changes_requested'].includes(status)) Object.assign(patch, { approved_at: null, approved_by_name: null });
    const row = CI().update(id, patch);
    const kind = status === 'changes_requested' ? 'changes' : status === 'approved' && ci.status === 'client_review' ? 'approval' : body ? 'comment' : null;
    if (kind) table('content_comment').insert({ content_item_id: id, member_id: me.id, author_name: null, kind, body: body || null });
    return row;
  },
  async remove(_, id) {
    await delay(); if (!demoHas(MANAGE)) deny(NO_EDIT); demoGet(id);
    const cc = table('content_comment').rows(); for (let i = cc.length - 1; i >= 0; i--) if (cc[i].content_item_id === id) cc.splice(i, 1);   // ON DELETE CASCADE
    CI().remove(id);
  },
  async comments(_, id) { await delay(120); demoGet(id); return table('content_comment').list(c => c.content_item_id === id).sort((a, b) => a.created_at.localeCompare(b.created_at)); },
  async addComment(_, id, body) {
    await delay(150);
    const ci = demoGet(id);
    if (!demoHas(MANAGE) && ci.assigned_to !== demoMeId()) deny('No tenés permiso para comentar este contenido.');
    const b = String(body || '').trim();
    if (!b) fail('Escribí el comentario.');
    if (b.length > 2000) fail('El comentario es demasiado largo (máximo 2000 caracteres).');
    return table('content_comment').insert({ content_item_id: id, member_id: demoMeId(), author_name: null, kind: 'comment', body: b });
  },
  async createLink(_, client_id, label) {
    await delay(); if (!demoHas(MANAGE)) deny('No tenés permiso para compartir contenidos.');
    const cl = table('client').get(client_id); if (!cl) fail('El cliente no existe.', 'P0002');
    if (cl.is_internal) fail('El cliente interno no tiene link de aprobación.');
    return table('share_link').insert({ id: uid('sl'), kind: 'content', client_id, proposal_id: null, token: newToken(), label: label || null, expires_at: null, revoked_at: null,
      last_viewed_at: null, view_count: 0, created_by: demoMeId() });
  },
  async revokeLink(_, id) {
    await delay(); if (!demoHas(MANAGE)) deny('No tenés permiso para compartir contenidos.');
    const l = table('share_link').get(id); if (!l || l.kind !== 'content') fail('No existe o no tenés acceso.', 'P0002');
    table('share_link').update(id, { revoked_at: nowIso() });
  },
  async strategy(_, cid) { await delay(120); if (!demoHas(VIEW)) deny('No tenés permiso para ver la estrategia.'); return table('client_strategy').find(s => s.client_id === cid); },
  // Estudio Creativo IA en modo demo (100 % funcional sin backend)
  async creativeContext(_, cid) {
    await delay(120);
    if (!demoHas(VIEW)) deny('No tenés permiso para ver los contenidos.');
    return {
      products: table('client_product').list(p => p.client_id === cid && p.active !== false),
      audiences: table('client_audience').list(a => a.client_id === cid),
      ideas: table('content_idea').list(i => i.client_id === cid).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
      assets: table('creative_asset').list(a => a.client_id === cid && a.active !== false),
      packs: table('creative_pack').list(p => p.client_id === cid).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
      references: table('ad_reference').list().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
    };
  },
  async suggestHeadlines(_, cid, { product_id = null, topic = '', count = 25 } = {}) {
    await delay(360);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    if (!String(topic || '').trim()) fail('Escribí un tema u objetivo para proponer titulares.', '22023');
    const cl = table('client').get(cid); if (!cl) fail('El cliente no existe.', 'P0002');
    const product = product_id ? table('client_product').get(product_id) : null;
    const headlines = simulateHeadlines(cl, { topic, product, count });
    table('creative_job').insert({ member_id: demoMeId(), client_id: cid, kind: 'suggest_headlines', status: 'done', provider: 'demo', model: 'demo-sim', tokens_in: 420, tokens_out: 960, error: null });
    return { headlines, provider: 'demo', model: 'demo-sim' };
  },
  async generateRepurpose(_, payload) {
    await delay(460);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const err = ideaError(payload); if (err) fail(err, '22023');
    const cl = table('client').get(payload.client_id); if (!cl) fail('El cliente no existe.', 'P0002');
    const strategy = table('client_strategy').find(s => s.client_id === cl.id);
    const product = payload.product_id ? table('client_product').get(payload.product_id) : null;
    const audience = payload.audience_id ? table('client_audience').get(payload.audience_id) : null;
    const outputs = simulateRepurpose(cl, strategy, {
      title: String(payload.title).trim(),
      brief: String(payload.brief || '').trim(),
      angle: payload.angle || 'auto',
      product,
      audience,
      source_url: payload.source_url || null,
    });
    const idea = table('content_idea').insert({
      client_id: cl.id,
      product_id: product?.id || null,
      audience_id: audience?.id || null,
      source_kind: payload.source_kind || 'free',
      source_url: payload.source_url || null,
      angle: payload.angle || 'auto',
      title: String(payload.title).trim(),
      brief: String(payload.brief || '').trim() || null,
      outputs,
      created_by: demoMeId(),
      updated_at: nowIso(),
    });
    table('creative_job').insert({ member_id: demoMeId(), client_id: cl.id, kind: 'generate_repurpose', status: 'done', provider: 'demo', model: 'demo-sim', tokens_in: 980, tokens_out: 2150, error: null });
    return { idea, provider: 'demo', model: 'demo-sim' };
  },
  async updateIdea(_, id, patch) {
    await delay(140);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    return table('content_idea').update(id, { ...patch, updated_at: nowIso() });
  },
  async deleteIdea(_, id) {
    await delay(120);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    table('content_idea').remove(id);
  },
  // Estudio Visual (Fase 2 + Posts e Historias) en modo demo
  async generateVisualPack(_, payload) {
    await delay(420);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const err = packError(payload); if (err) fail(err, '22023');
    const cl = table('client').get(payload.client_id); if (!cl) fail('El cliente no existe.', 'P0002');
    const strategy = table('client_strategy').find(s => s.client_id === cl.id);
    const product = payload.product_id ? table('client_product').get(payload.product_id) : null;
    const audience = payload.audience_id ? table('client_audience').get(payload.audience_id) : null;
    const assetIds = Array.isArray(payload.asset_ids) ? payload.asset_ids : [];
    const assets = assetIds.map(id => table('creative_asset').get(id)).filter(Boolean);
    const ratio = payload.aspect_ratio || (payload.kind === 'story_pack' ? '9:16' : '4:5');
    const ctx = { ...payload, aspect_ratio: ratio, product, audience, assets };
    const items = payload.kind === 'carousel_visual'
      ? simulateCarouselVisual(cl, strategy, ctx)
      : payload.kind === 'post_pack'
        ? simulatePostPack(cl, strategy, ctx)
        : payload.kind === 'story_pack'
          ? simulateStoryPack(cl, strategy, ctx)
          : simulateAdPack(cl, strategy, ctx);
    const jobKind = {
      carousel_visual: 'generate_carousel_visual',
      post_pack: 'generate_post_pack',
      story_pack: 'generate_story_pack',
      ad_pack: 'generate_ad_pack',
    }[payload.kind] || 'generate_ad_pack';
    const pack = table('creative_pack').insert({
      client_id: cl.id, product_id: product?.id || null, audience_id: audience?.id || null, idea_id: payload.idea_id || null,
      kind: payload.kind, title: String(payload.title).trim(),
      funnel_stage: payload.kind === 'ad_pack' ? (payload.funnel_stage || 'all') : 'all',
      break_brand_aesthetic: Boolean(payload.break_brand_aesthetic),
      aspect_ratio: ratio,
      asset_ids: assets.map(a => a.id),
      items, created_by: demoMeId(), updated_at: nowIso(),
    });
    table('creative_job').insert({
      member_id: demoMeId(), client_id: cl.id,
      kind: jobKind,
      status: 'done', provider: 'demo', model: 'demo-sim', tokens_in: 760, tokens_out: 1420, error: null,
    });
    return { pack, provider: 'demo', model: 'demo-sim' };
  },
  async generateVisualImage(_, payload) {
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const pack = table('creative_pack').get(payload.pack_id);
    if (!pack || pack.client_id !== payload.client_id) fail('No se encontró ese pack visual.', 'P0002');
    const idx = pack.items.findIndex(it => it.item_id === payload.item_id);
    const it = pack.items[idx];
    if (!it || it.edit_version !== payload.edit_version) fail('La lámina cambió. Volvé a cargar el pack antes de generar.');
    it.image_generation++;
    table('creative_pack').update(pack.id, { items: pack.items });
    await delay(280);
    const cl = table('client').get(pack.client_id);
    const fmt = packTargetFormat(pack);
    const badge = fmt === 'carousel'
      ? `Lámina ${idx + 1}`
      : fmt === 'story'
        ? `Historia ${idx + 1}${it.frame_role ? ' · ' + it.frame_role : ''}`
        : fmt === 'post'
          ? (it.format_hint || `Post ${idx + 1}`)
          : String(it.stage || 'tofu').toUpperCase();
    const baseSub = fmt === 'carousel' || fmt === 'story'
      ? (it.body || '')
      : fmt === 'post'
        ? String(it.caption || '').slice(0, 120)
        : (it.primary_text || '');
    const subtext = payload.refinement ? `${baseSub}${baseSub ? ' · ' : ''}[${payload.refinement}]` : baseSub;
    const image_url = renderVisualCardDataUrl({
      headline: it.headline || it.hook || pack.title,
      subtext,
      badge,
      cta: it.cta || '',
      brand: cl?.name || '',
      bgHex: it.bg_hex || '#18181B',
      accentHex: it.accent_hex || '#15803D',
      aspectRatio: pack.aspect_ratio || (fmt === 'story' ? '9:16' : '4:5'),
    });
    // Volver a leer el pack actual para no pisar generaciones concurrentes en memoria
    const latest = table('creative_pack').get(pack.id);
    const target = latest?.items.find(row => row.item_id === it.item_id);
    if (!target || target.image_generation !== it.image_generation) fail('Hay una solicitud más reciente.');
    target.image_url = image_url;
    target.image_committed = it.image_generation;
    const updated = table('creative_pack').update(pack.id, { items: latest.items, updated_at: nowIso() });
    table('creative_job').insert({ member_id: demoMeId(), client_id: pack.client_id, kind: 'generate_visual_image', status: 'done', provider: 'demo', model: 'demo-svg', tokens_in: 320, tokens_out: 1, error: null });
    return { pack: updated, item_id: it.item_id, item_index: idx, image_url, storage_path: null, provider: 'demo', model: 'demo-svg' };
  },
  async updatePack(_, id, patch) {
    await delay(140);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const pack = table('creative_pack').get(id);
    if (!pack || patch.items.length !== pack.items.length) fail('Cambió la composición del pack.');
    const items = patch.items.map(it => {
      const current = pack.items.find(row => row.item_id === it.item_id);
      if (!current || current.edit_version !== it.edit_version) fail('La lámina cambió. Conservá tu texto y volvé a abrir el pack.');
      const merged = mergeImage(it, current);
      if (JSON.stringify(merged) !== JSON.stringify(current)) merged.edit_version++;
      return merged;
    });
    return table('creative_pack').update(id, { ...patch, items, updated_at: nowIso() });
  },
  async deletePack(_, id) {
    await delay(120);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    table('creative_pack').remove(id);
  },
  // Fase 3: Clonador de Anuncios + Biblioteca por rubro en modo demo
  async saveAdReference(_, id, values) {
    await delay(140);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const err = adReferenceError(values); if (err) fail(err, '22023');
    const row = {
      client_id: values.client_id || null, industry: values.industry || 'otro', source: values.source || 'upload',
      source_url: String(values.source_url || '').trim() || null, brand_name: String(values.brand_name).trim(),
      title: String(values.title).trim(), format: values.format || 'image', funnel_stage: values.funnel_stage || 'tofu',
      image_url: String(values.image_url || '').trim() || null, storage_path: String(values.storage_path || '').trim() || null,
      ad_copy: String(values.ad_copy || '').trim() || null, analysis: values.analysis || {},
      tags: Array.isArray(values.tags) ? values.tags : [], created_by: demoMeId(), updated_at: nowIso(),
    };
    return id ? table('ad_reference').update(id, row) : table('ad_reference').insert(row);
  },
  async deleteAdReference(_, id) {
    await delay(120);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    table('ad_reference').remove(id);
  },
  async analyzeAd(_, payload) {
    await delay(360);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const hasImage = !!(payload.image_data_url || payload.image_url);
    if (!hasImage && !String(payload.ad_copy || '').trim()) fail('Subí una imagen del anuncio o pegá su copy para analizarlo.', '22023');
    const res = simulateAdAnalysis({ brand_name: payload.brand_name, industry: payload.industry, ad_copy: payload.ad_copy, hasImage });
    table('creative_job').insert({ member_id: demoMeId(), client_id: payload.client_id || null, kind: 'analyze_ad', status: 'done', provider: 'demo', model: 'demo-vision', tokens_in: 610, tokens_out: 480, error: null });
    return { ...res, provider: 'demo', model: 'demo-vision' };
  },
  async cloneAd(_, payload) {
    await delay(460);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const cl = table('client').get(payload.client_id); if (!cl) fail('El cliente no existe.', 'P0002');
    const ref = payload.reference_id ? table('ad_reference').get(payload.reference_id) : null;
    const strategy = table('client_strategy').find(s => s.client_id === cl.id);
    const product = payload.product_id ? table('client_product').get(payload.product_id) : null;
    const audience = payload.audience_id ? table('client_audience').get(payload.audience_id) : null;
    const assets = (payload.asset_ids || []).map(id => table('creative_asset').get(id)).filter(Boolean);
    const refObj = ref || {
      title: payload.title || payload.brand_name || 'Anuncio subido',
      brand_name: payload.brand_name || 'Referencia',
      funnel_stage: payload.funnel_stage || 'tofu',
      analysis: payload.analysis || simulateAdAnalysis({ brand_name: payload.brand_name, industry: payload.industry, ad_copy: payload.ad_copy }).analysis,
    };
    const targetFormat = ['ad', 'post', 'carousel', 'story'].includes(payload.target_format) ? payload.target_format : 'ad';
    const ratio = payload.aspect_ratio || (targetFormat === 'story' ? '9:16' : '4:5');
    const items = simulateAdClone(cl, strategy, refObj, {
      product, audience, assets, aspect_ratio: ratio, break_brand_aesthetic: Boolean(payload.break_brand_aesthetic), target_format: targetFormat,
    });
    const pack = table('creative_pack').insert({
      client_id: cl.id, product_id: product?.id || null, audience_id: audience?.id || null, idea_id: null,
      reference_id: ref?.id || null, kind: 'ad_clone',
      title: String(payload.title || '').trim() || `Clon adaptado · ${refObj.title}`,
      funnel_stage: refObj.funnel_stage || 'tofu',
      break_brand_aesthetic: Boolean(payload.break_brand_aesthetic),
      aspect_ratio: ratio,
      asset_ids: assets.map(a => a.id),
      items, created_by: demoMeId(), updated_at: nowIso(),
    });
    table('creative_job').insert({ member_id: demoMeId(), client_id: cl.id, kind: 'clone_ad', status: 'done', provider: 'demo', model: 'demo-vision', tokens_in: 940, tokens_out: 1580, error: null });
    return { pack, provider: 'demo', model: 'demo-vision' };
  },
  // Fase 4: Publicación directa en redes y Meta Ads en modo demo
  async metaPublishContext(_, cid) {
    await delay(100);
    if (!demoHas(VIEW)) deny('No tenés permiso para ver los contenidos.');
    let connections = table('connection').list(c => c.provider === 'meta_ads' && c.active !== false);
    if (!connections.length) {
      connections = [{ id: 'demo-meta-conn', name: 'Meta Business Demo', provider: 'meta_ads', active: true }];
    }
    const connIds = new Set(connections.map(c => c.id));
    let accounts = table('connection_account').list(a => connIds.has(a.connection_id) && (!a.client_id || a.client_id === cid));
    if (!accounts.length) {
      accounts = [{ id: 'demo-act', connection_id: connections[0]?.id || null, external_id: 'act_9876543210', name: 'Cuenta Meta Ads Demo · 9876543210', client_id: cid }];
    }
    const jobs = table('publish_job').list(j => j.client_id === cid).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return { connections, accounts, jobs };
  },
  async listMetaTargets(_, { client_id }) {
    await delay(80);
    const cl = client_id ? table('client').get(client_id) : null;
    return simulateMetaTargets(cl);
  },
  async publishSocial(_, payload) {
    await delay(360);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const err = publishSocialError(payload); if (err) fail(err, '22023');
    const intent = demoIntent('social', payload);
    const existing = table('publish_job').find(j => j.intent_hash === intent);
    if (existing) return { job: existing, item: existing.content_item_id ? CI().get(existing.content_item_id) : null, repeated: true };
    const sim = simulateMetaPublish('social', payload);
    const job = table('publish_job').insert({
      intent_hash: intent,
      client_id: payload.client_id, content_item_id: payload.content_item_id || null, connection_id: payload.connection_id || null,
      target: sim.target, status: sim.status, external_id: sim.external_id, external_url: sim.external_url,
      payload: { caption: String(payload.caption || '').slice(0, 500), media_url: payload.media_url || null },
      error: null, created_by: demoMeId(), published_at: sim.published_at, updated_at: nowIso(),
    });
    let updatedItem = null;
    if (payload.content_item_id && CI().get(payload.content_item_id)) {
      updatedItem = CI().update(payload.content_item_id, { status: 'published', published_url: sim.external_url, published_at: sim.published_at });
    }
    return { job, item: updatedItem };
  },
  async createMetaCampaign(_, payload) {
    await delay(400);
    if (!demoHas(MANAGE)) deny(NO_EDIT);
    const err = metaCampaignError(payload); if (err) fail(err, '22023');
    const intent = demoIntent('campaign', payload);
    const existing = table('publish_job').find(j => j.intent_hash === intent);
    if (existing) return { job: existing, repeated: true };
    const sim = simulateMetaPublish('campaign', payload);
    const job = table('publish_job').insert({
      intent_hash: intent,
      client_id: payload.client_id, content_item_id: payload.content_item_id || null, connection_id: payload.connection_id || null,
      target: sim.target, status: sim.status, external_id: sim.external_id, external_url: sim.external_url,
      payload: {
        ad_account_id: payload.ad_account_id, campaign_name: String(payload.campaign_name).trim(),
        objective: payload.objective, daily_budget_cents: Math.round(Number(payload.daily_budget_cents) || 0),
        currency: payload.currency || 'USD', destination_url: payload.destination_url || null,
        cta: payload.cta || 'LEARN_MORE', initial_status: payload.initial_status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED',
      },
      error: null, created_by: demoMeId(), published_at: sim.published_at, updated_at: nowIso(),
    });
    return { job };
  },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------------------
// Componente
// ---------------------------------------------------------------------------
function contentPage() {
  return {
    ...helpers, cfg, LABELS, STATUSES, CHANNELS, FORMATS, CHANNEL_SHORT,
    IDEA_ANGLES, ANGLE_LABEL, SOURCE_KINDS, SOURCE_LABEL, OUTPUT_FORMATS, FORMAT_BY_KEY,
    VISUAL_PACK_KINDS, VISUAL_PACK_LABEL, POST_CHANNELS, CLONE_FORMATS, CLONE_FORMAT_LABEL, packTargetFormat,
    ASSET_KIND_LABEL, isLogoAsset, isImageAssetUrl, FUNNEL_STAGES, FUNNEL_LABEL, ASPECT_RATIOS, AD_INDUSTRIES, AD_INDUSTRY_LABEL, AD_SOURCE_LABEL,
    PUBLISH_TARGETS, PUBLISH_TARGET_LABEL, META_CAMPAIGN_OBJECTIVES, META_OBJECTIVE_LABEL, META_AD_CTAS, inkOn,
    loaded: false, loading: false, busy: false, gen: 0, error: '',
    mode: MODES.includes(store.get('gf:contentView')) ? store.get('gf:contentView') : 'calendar',
    items: [], clients: [], projects: [], members: [], tasks: [], links: [],
    filters: EMPTY_FILTERS(), sort: { key: 'date', dir: 1 }, listVisible: 60,
    month: null, week: null,
    draft: { ...EMPTY }, original: { ...EMPTY }, draftError: '', tried: false, openId: null,
    comments: [], commentsFor: null, commentText: '', commentBusy: false, commentsError: '',
    ask: null, pick: null, share: { client_id: '', busy: false, error: '', copied: false }, revokeMode: 'revoke',
    dragId: null, dropKey: null, dragJustEnded: false,
    brand: null, brandFor: null, brandLoading: false, brandError: '', brandOpen: store.get('gf:brandOpen') !== '0', brandCopied: '',
    // Estudio Creativo IA (modo 'ideas': texto 1→7 + Estudio Visual Fase 2)
    ideaTab: 'text',
    ideaCid: '', ideaProducts: [], ideaAudiences: [], ideas: [], ideaAssets: [], packs: [], ideaLoading: false, ideaGen: 0,
    hl: { product_id: '', topic: '', busy: false, error: '', list: [] },
    genForm: { source_kind: 'free', source_url: '', product_id: '', audience_id: '', angle: 'auto', title: '', brief: '', busy: false, error: '' },
    activeIdeaId: null, activeFmt: 'carousel', selectedFmts: ['carousel', 'image_post', 'video_script'],
    sendDate: '', sendStatus: 'idea', sendBusy: false, ideaSaveBusy: false,
    visForm: {
      kind: 'ad_pack', title: '', brief: '', product_id: '', audience_id: '', idea_id: null,
      funnel_stage: 'all', channel: 'instagram', aspect_ratio: '4:5',
      slide_count: 5, post_count: 3, story_count: 4,
      break_brand_aesthetic: false, asset_ids: [], busy: false, error: '',
    },
    activePackId: null, packSaveBusy: false, imgBusyKey: '', imgBusyMap: {}, imgBatchBusy: false, imgBatchProgress: { done: 0, total: 0 },
    dirtyPacks: {}, refineInputs: {}, refineOpenKey: '',
    lightbox: { open: false, title: '', badge: '', aspectRatio: '4:5', safeZone: false, slides: [], idx: 0, packId: null, itemIdx: null },
    _lastAutoAssetCid: '',
    // Fase 3: Clonador creativo + Biblioteca por rubro
    adRefs: [], refFilter: { industry: '', q: '' }, selectedRefId: null, activeClonePackId: null,
    cloneForm: {
      brand_name: '', title: '', industry: 'gastronomia', funnel_stage: 'tofu', target_format: 'ad', source_url: '', image_url: '', image_data_url: '',
      ad_copy: '', analysis: null, product_id: '', audience_id: '', aspect_ratio: '4:5', break_brand_aesthetic: true, asset_ids: [],
      analyzing: false, savingRef: false, cloning: false, error: '',
    },
    // Fase 4: Publicación directa en redes y Meta Ads
    pub: {
      tab: 'social', client_id: '', content_item_id: null, item_status: '', connection_id: '', target: 'instagram_post',
      caption: '', media_url: '', media_urls: [], page_id: '', ig_user_id: '',
      pages: [], igAccounts: [], targetsLoading: false, targetsError: '', campaignsEnabled: demo,
      ad_account_id: '', campaign_name: '', objective: 'OUTCOME_LEADS',
      daily_budget: '15', currency: 'USD', destination_url: '', cta: 'LEARN_MORE', initial_status: 'PAUSED',
      busy: false, loading: false, error: '', connections: [], accounts: [], jobs: [],
    },

    init() {
      const active = () => app().view === 'app' && app().page === 'content';
      const maybeLoad = () => { if (active() && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.items = []; this.links = []; this.gen++; this.ideaGen++; this.packs = []; this.dirtyPacks = {};
        for (const r of ['drawer', 'ask', 'pick', 'share', 'revoke', 'publishModal', 'visLightbox']) if (this.$refs[r]?.open) this.$refs[r].close();
        Alpine.store('counts').content = null; this.refreshCount(); maybeLoad();
      });
      window.addEventListener('gf:data-changed', e => {
        const t = e.detail?.table;
        if (e.detail?.source === 'content') return;
        if (['content_item', 'content_comment', 'share_link', 'client', 'project', 'member', 'task'].includes(t)) this.loaded ? this.refresh(true) : this.refreshCount();
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'content' && this.loaded) this.refresh(true); });   // refresco automático del shell
      this.$watch('draft.client_id', cid => this.loadBrand(cid));
      this.$watch('mode', m => { if (m === 'ideas') this.ensureIdeaClient(); });
      this.$watch('ideaCid', cid => { if (cid) { this.hl.list = []; this.hl.error = ''; this.loadIdeas(cid); } });
      window.addEventListener('gf:data-changed', e => {
        if (e.detail?.table === 'creative_pack' && e.detail.source === 'content') return;
        if (e.detail?.table === 'client_strategy') this.brandFor = null;
        if (['client_product', 'client_audience', 'content_idea', 'creative_asset', 'creative_pack', 'ad_reference'].includes(e.detail?.table) && this.mode === 'ideas' && this.ideaCid) this.loadIdeas(this.ideaCid);
      });
      if (app().view === 'app') this.refreshCount();
      maybeLoad();
    },

    get me() { return app().me; },
    get today() { return app().today; },
    get isMac() { return app().isMac; },
    get canManage() { return app().has(MANAGE); },
    get who() { return { canManage: this.canManage, meId: this.me?.id }; },
    canMove(ci) { return allowedTargets(ci, this.who).length > 0; },

    // ---- carga
    async load() { this.loaded = true; this.month ||= A.periodOf(this.today); this.week ||= A.weekStart(this.today); await this.refresh(); },
    async refresh(quiet = false) {
      if (!app().tenant || !this.me || !app().has(VIEW)) return;
      const gen = ++this.gen;
      if (!quiet) { this.loading = true; this.error = ''; }
      try {
        const d = await api().load(app().tenant.id);
        if (gen !== this.gen) return;
        Object.assign(this, d); this.projects = A.withClientArchive(this.projects, this.clients); this.error = '';
        this.updateCount();
        if (this.mode === 'ideas') this.ensureIdeaClient();
      } catch (e) {
        if (gen !== this.gen) return;
        if (!quiet) { this.error = this.msg(e); app().toast('error', 'No se pudieron cargar los contenidos', this.msg(e)); }
      }
      this.loading = false;
      if (this.openId) this.openPending();
    },
    updateCount() { Alpine.store('counts').content = this.items.filter(c => c.assigned_to === this.me?.id && needsAction(c, this.today)).length || null; },
    async refreshCount() {
      if (!app().tenant || !this.me || !app().has(VIEW)) { Alpine.store('counts').content = null; return; }
      try { Alpine.store('counts').content = (await api().myActionCount(app().tenant.id, this.me.id)) || null; } catch (_) { /* el número del menú es opcional */ }
    },
    openPending() {
      const ci = this.items.find(x => x.id === this.openId); this.openId = null;
      if (ci) this.openItem(ci.id); else app().toast('info', 'El contenido ya no está', 'Puede que lo hayan borrado o que ya no tengas acceso.');
    },

    // ---- nombres
    clientName(id) { return this.clients.find(c => c.id === id)?.name || ''; },
    projectName(id) { return this.projects.find(p => p.id === id)?.name || ''; },
    userName(id) { return this.members.find(m => m.id === id)?.name || 'Sin asignar'; },
    taskTitle(id) { return this.tasks.find(t => t.id === id)?.title || 'Tarea vinculada'; },
    statusLabel(s) { return LABELS.contentStatus[s] || s; },
    /** Etiqueta corta para las pastillas angostas (Semana); el nombre completo va en el title. */
    statusShort(s) { return s === 'client_review' ? 'Con el cliente' : s === 'internal_review' ? 'Rev. interna' : this.statusLabel(s); },
    channelLabel(c) { return LABELS.contentChannel[c] || c; },
    formatLabel(f) { return LABELS.contentFormat[f] || f; },
    timeText,

    // ---- filtros y métricas
    get activeFilters() { const f = this.filters; return !!(f.q || f.clients.length || f.channels.length || f.formats.length || f.statuses.length || f.assignees.length || f.quick || f.mine); },
    get weekEnd() { return addDays(A.weekStart(this.today), 6); },
    quickMatch(ci, k) {
      if (k === 'waiting') return ci.status === 'client_review';
      if (k === 'changes') return ci.status === 'changes_requested';
      if (k === 'due') return !!ci.publish_on && ci.publish_on >= this.today && ci.publish_on <= this.weekEnd && !DONE.includes(ci.status);
      if (k === 'published') return ci.status === 'published' && (ci.publish_on || '').slice(0, 7) === this.today.slice(0, 7);
      return true;
    },
    get filtered() {
      // Las piezas de un cliente archivado no se muestran, salvo que se lo elija en el filtro de clientes.
      const f = this.filters, q = f.q.trim().toLowerCase(), arch = A.archivedClientIds(this.clients);
      return this.items.filter(ci =>
        (!q || [ci.title, ci.copy, this.clientName(ci.client_id), this.channelLabel(ci.channel), this.userName(ci.assigned_to)].join(' ').toLowerCase().includes(q))
        && (f.clients.length ? f.clients.includes(ci.client_id) : !arch.has(ci.client_id))
        && (!f.channels.length || f.channels.includes(ci.channel))
        && (!f.formats.length || f.formats.includes(ci.format))
        && (!f.statuses.length || f.statuses.includes(ci.status))
        && (!f.assignees.length || f.assignees.includes(ci.assigned_to || ''))
        && (!f.mine || ci.assigned_to === this.me?.id)
        && (!f.quick || this.quickMatch(ci, f.quick)));
    },
    get stats() {
      const waiting = this.items.filter(c => c.status === 'client_review');
      const oldest = waiting.reduce((m, c) => (c.sent_to_client_at && this.dayIn(c.sent_to_client_at) < m ? this.dayIn(c.sent_to_client_at) : m), this.today);
      return { waiting: waiting.length, waitingDays: dayNum(this.today) - dayNum(oldest),
        changes: this.items.filter(c => this.quickMatch(c, 'changes')).length, due: this.items.filter(c => this.quickMatch(c, 'due')).length,
        published: this.items.filter(c => this.quickMatch(c, 'published')).length,
        // Lo que sale de acá al domingo y ya está aprobado (contexto del KPI «sin aprobar» cuando da 0)
        weekReady: this.items.filter(c => !!c.publish_on && c.publish_on >= this.today && c.publish_on <= this.weekEnd && DONE.includes(c.status)).length,
        // Piezas del mes en curso que ya se publicaron o están programadas para publicarse
        monthPlanned: this.items.filter(c => ['scheduled', 'published'].includes(c.status) && (c.publish_on || '').slice(0, 7) === this.today.slice(0, 7)).length };
    },
    get clientOptions() {
      return this.clients.filter(c => !c.is_internal && (!c.archived_at || this.items.some(i => i.client_id === c.id)))
        .map(c => ({ id: c.id, name: c.name + (c.archived_at ? ' (archivado)' : ''), count: this.items.filter(i => i.client_id === c.id).length }));
    },
    get assigneeOptions() {
      return [...this.members.filter(m => m.active || this.items.some(i => i.assigned_to === m.id)).map(m => ({ id: m.id, name: m.name, count: this.items.filter(i => i.assigned_to === m.id).length })),
        { id: '', name: 'Sin asignar', count: this.items.filter(i => !i.assigned_to).length }];
    },
    countBy(key, v) { return this.items.filter(i => i[key] === v).length; },
    toggleIn(list, v) { const i = list.indexOf(v); i < 0 ? list.push(v) : list.splice(i, 1); },
    toggleQuick(k) { this.filters.quick = this.filters.quick === k ? null : k; },
    clearFilters() { Object.assign(this.filters, EMPTY_FILTERS()); },
    setMode(m) { this.mode = MODES.includes(m) ? m : 'calendar'; store.set('gf:contentView', this.mode); },

    // ---- calendario y semana
    get dayMap() { return byDay(this.filtered); },
    dayItems(date) { return this.dayMap.get(date) || []; },
    get grid() { return monthGrid(this.month || A.periodOf(this.today), this.today); },
    get monthLabel() { return cap(fmt({ month: 'long', year: 'numeric' }, this.month || this.today)); },
    get weekdayNames() { return weekDays('2026-11-02').map(d => cap(fmt({ weekday: 'short' }, d))); },
    get weekList() { return weekDays(this.week || this.today); },
    get weekLabel() { const d = this.weekList; return this.fmtShort(d[0]) + ' – ' + this.fmtShort(d[6], d[6].slice(0, 4) !== this.today.slice(0, 4)); },
    get undated() { return this.filtered.filter(c => !c.publish_on).sort(cmpItems); },
    /** Agenda del mes (móvil): días con piezas, y hoy aunque no tenga. */
    get agenda() {
      const m = (this.month || this.today).slice(0, 7), days = [...this.dayMap.keys()].filter(d => d.slice(0, 7) === m);
      if (this.today.slice(0, 7) === m && !days.includes(this.today)) days.push(this.today);
      return days.sort().map(date => ({ date, items: this.dayItems(date), isToday: date === this.today, past: date < this.today }));
    },
    dayTitle(d) { return cap(fmt({ weekday: 'long', day: 'numeric', month: 'long' }, d)); },
    dayShort(d) { return cap(fmt({ weekday: 'short' }, d)); },
    shiftPeriod(dir) {
      if (this.mode === 'week') this.week = addDays(this.week || A.weekStart(this.today), dir * 7);
      else this.month = A.addMonths(this.month || A.periodOf(this.today), dir);
    },
    goToday() { this.month = A.periodOf(this.today); this.week = A.weekStart(this.today); },
    showWeekOf(date) { this.week = A.weekStart(date); this.setMode('week'); },
    dayClick(e, date) {
      if (this.dragJustEnded) { this.dragJustEnded = false; return; }
      if (e.target.closest('.cc-chip, .cc-card, button, a')) return;
      if (this.canManage) this.openCreate({ publish_on: date });
    },
    when(ci) {
      if (!ci.publish_on) return { text: 'Sin fecha', cls: '' };
      const d = dayNum(ci.publish_on) - dayNum(this.today), t = timeText(ci.publish_time), late = d < 0 && ci.status !== 'published';
      const text = d === 0 ? 'Hoy' : d === 1 ? 'Mañana' : d === -1 ? 'Ayer' : this.fmtShort(ci.publish_on);
      return { text: text + (t ? ' · ' + t : ''), cls: late ? 'late' : d >= 0 && d <= 2 && !DONE.includes(ci.status) ? 'soon' : '' };
    },
    statusIcon(s) { return STATUS_ICON[s] || 'arrow-right'; },
    /** Siglas del cliente y su matiz estable (el mismo hue() de los avatares): reconocer de quién es una pieza sin leer. */
    clientInitials(id) { return this.initials(this.clientName(id)); },
    chipLabel(ci) { return `${ci.title}. ${this.clientName(ci.client_id)}. ${this.channelLabel(ci.channel)}, ${this.formatLabel(ci.format)}. ${this.statusLabel(ci.status)}${ci.publish_time ? ', ' + timeText(ci.publish_time) : ''}.`; },

    // ---- tablero y lista
    LANES, laneOf,
    byLane(l) { return this.filtered.filter(c => l.statuses.includes(c.status)).sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || cmpItems(a, b)); },
    laneCount(l, s) { return this.filtered.filter(c => c.status === s).length; },
    /** Qué cuentan los números chicos del encabezado de un carril: «2 Idea · 3 En producción» (tooltip y lector de pantalla). */
    laneCountLabel(l, s) { return `${this.laneCount(l, s)} ${this.statusLabel(s)}`; },
    laneSummary(l) { return l.statuses.map(s => this.laneCountLabel(l, s)).join(' · '); },
    byStatus(s) { return this.filtered.filter(c => c.status === s).sort(cmpItems); },
    sortBy(key) { this.sort = { key, dir: this.sort.key === key ? -this.sort.dir : 1 }; },
    get sortedList() {
      const { key, dir } = this.sort, val = c => key === 'title' ? c.title.toLowerCase() : key === 'client' ? this.clientName(c.client_id).toLowerCase()
        : key === 'status' ? STATUSES.indexOf(c.status) : key === 'channel' ? this.channelLabel(c.channel) : key === 'assignee' ? this.userName(c.assigned_to) : (c.publish_on || '9999') + timeText(c.publish_time);
      return [...this.filtered].sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * dir || cmpItems(a, b); });
    },

    // ---- arrastre (eventos de puntero, como en Tareas): a un día cambia la fecha; a una columna, el estado
    dragStart(e, ci) {
      this.dragJustEnded = false;
      if (e.button !== 0 || e.pointerType === 'touch') return;
      const byDate = this.mode !== 'board';
      if (byDate ? !this.canManage : !this.canMove(ci)) return;
      const sel = byDate ? '[data-day]' : '[data-col]';
      const at = (x, y) => { const el = document.elementFromPoint(x, y)?.closest(sel); return el ? (byDate ? el.dataset.day : el.dataset.col) : null; };
      dragCard(e, {
        at, onStart: () => { this.dragId = ci.id; }, onMove: k => { this.dropKey = k; },
        onEnd: k => {
          this.dragJustEnded = true; this.dragId = null; this.dropKey = null;
          if (k != null) byDate ? this.moveDate(ci, k === 'none' ? null : k) : this.dropOnLane(ci, k);
        },
      });
    },
    itemClick(ci) { if (this.dragJustEnded) { this.dragJustEnded = false; return; } this.openItem(ci.id); },
    async moveDate(ci, date) {
      const t = this.items.find(x => x.id === ci.id); if (!t || (t.publish_on || null) === (date || null)) return;
      if (!this.canManage) return app().toast('error', 'Sin permiso', NO_EDIT);
      const prev = t.publish_on; t.publish_on = date;   // optimista
      try {
        Object.assign(t, await api().save(app().tenant.id, t.id, { publish_on: date, ...(date ? {} : { publish_time: null }) }));
        app().toast('success', date ? 'Fecha cambiada' : 'Quedó sin fecha', t.title + (date ? ' · ' + this.fmtShort(date) : ''));
        this.updateCount(); emitChange('content_item', 'content');
      } catch (e) { t.publish_on = prev; app().toast('error', 'No se pudo cambiar la fecha', this.msg(e)); }
    },
    /** Soltar una pieza en un carril del tablero (regla en LANES). */
    dropOnLane(ci, laneId) {
      const t = this.items.find(x => x.id === ci.id) || ci, lane = LANES.find(l => l.id === laneId);
      if (!t || !lane) return;
      const options = laneTargets(t, laneId, this.who), same = laneOf(t.status) === laneId;
      if (!options.length) {
        if (same) return;
        const ok = allowedTargets(t, this.who).map(s => '«' + this.statusLabel(s) + '»');
        const msg = statusError(t, lane.statuses[0], this.who) === NO_EDIT ? NO_EDIT
          : `Desde «${this.statusLabel(t.status)}» ${ok.length ? 'solo se puede pasar a ' + ok.join(' o ') + '.' : 'no se puede pasar a otro estado.'}`;
        return app().toast('error', 'No se puede mover a ' + lane.label, msg);
      }
      if (options.length === 1 && !same) return this.requestStatus(t, options[0]);
      this.pick = { id: t.id, title: t.title, lane: lane.label, from: t.status, options };
      this.$refs.pick.showModal();
    },
    choose(to) { const p = this.pick; this.$refs.pick.close(); const ci = this.items.find(x => x.id === p?.id); if (ci) this.requestStatus(ci, to); },
    /** Pide pasar la pieza a `to`. Los estados que necesitan un dato (cambios, publicado) abren un diálogo. */
    requestStatus(ci, to) {
      const t = this.items.find(x => x.id === ci.id) || ci;
      if (!t || t.status === to) return;
      const err = statusError(t, to, this.who);
      if (err) return app().toast('error', 'No se puede cambiar el estado', err);
      if (to === 'changes_requested') return this.openAsk('changes', t);
      if (to === 'published') return this.openAsk('publish', t);
      return this.applyStatus(t, to);
    },
    async applyStatus(ci, to, comment = null, extra = null) {
      const t = this.items.find(x => x.id === ci.id); if (!t) return false;
      const prev = { ...t }; t.status = to;
      try {
        let row = await api().setStatus(app().tenant.id, t.id, to, comment);
        if (extra) row = await api().save(app().tenant.id, t.id, extra);
        Object.assign(t, row);
        if (this.draft.id === t.id) { this.original = { ...this.original, ...this.toDraft(row), status: row.status }; Object.assign(this.draft, { status: row.status, published_url: row.published_url || '' }); this.loadComments(t.id); }
        app().toast('success', this.statusLabel(to), t.title);
        this.updateCount(); emitChange('content_item', 'content'); return true;
      } catch (e) { Object.assign(t, prev); app().toast('error', 'No se pudo cambiar el estado', this.msg(e)); return false; }
    },
    openAsk(mode, ci) { this.ask = { mode, id: ci.id, title: ci.title, text: mode === 'publish' ? (ci.published_url || '') : '', error: '' }; this.$refs.ask.showModal(); this.$nextTick(() => this.$refs.askInput?.focus()); },
    async confirmAsk() {
      const a = this.ask, ci = this.items.find(x => x.id === a.id), text = a.text.trim();
      if (a.mode === 'changes' && !text) { a.error = 'Escribí qué cambios hacen falta: lo ve la persona asignada.'; this.$nextTick(() => this.$refs.askInput?.focus()); return; }
      if (a.mode === 'publish' && text && !isHttps(text)) return (a.error = 'El link de la publicación tiene que empezar con https://.');
      this.busy = true;
      const ok = await this.applyStatus(ci, a.mode === 'changes' ? 'changes_requested' : 'published', a.mode === 'changes' ? text : null, a.mode === 'publish' && text ? { published_url: text } : null);
      this.busy = false;
      if (ok) this.$refs.ask.close();
    },

    // ---- panel de la pieza
    toDraft(ci) {
      const asset_urls = normalizeAssetUrls(ci.asset_urls, ci.asset_url);
      return {
        ...EMPTY, ...ci,
        project_id: ci.project_id || '', publish_on: ci.publish_on || '', publish_time: timeText(ci.publish_time),
        copy: ci.copy || '', asset_url: ci.asset_url || asset_urls[0] || '', asset_urls,
        assigned_to: ci.assigned_to || '', task_id: ci.task_id || '', published_url: ci.published_url || '',
      };
    },
    get draftAssetPreviewUrls() {
      const urls = normalizeAssetUrls(this.draft.asset_urls, this.draft.asset_url);
      return urls.filter(isImageAssetUrl);
    },
    openDraftLightbox(idx = 0) {
      const urls = this.draftAssetPreviewUrls;
      if (!urls.length) return;
      const isStory = this.draft.format === 'story';
      this.openLightbox({
        title: this.draft.title || 'Vista previa',
        badge: `${this.channelLabel(this.draft.channel)} · ${this.formatLabel(this.draft.format)}`,
        aspectRatio: isStory ? '9:16' : '4:5',
        safeZone: isStory,
        slides: urls.map((u, i) => ({ url: u, label: urls.length > 1 ? `Lámina ${i + 1} de ${urls.length}` : 'Diseño adjunto' })),
        idx,
      });
    },
    /** Abre una pieza por id. Si el módulo no cargó todavía, la abre al terminar. */
    async openItem(id) {
      if (app().page !== 'content' && !(await app().go('content'))) return;
      if (this.$refs.drawer.open && !(await closeGuarded(this.$refs.drawer))) return;
      const ci = this.items.find(x => x.id === id);
      if (!ci || !this.loaded || this.loading) {
        this.openId = id;
        if (!this.loaded && app().view === 'app') this.load(); else if (this.loaded && !this.loading) this.openPending();
        return;
      }
      this.original = this.toDraft(ci); this.draft = this.toDraft(ci); this.draftError = ''; this.tried = false; this.commentText = '';
      this.loadComments(ci.id); this.loadBrand(ci.client_id);
      if (!this.$refs.drawer.open) this.$refs.drawer.showModal();
      guardDialog(this.$refs.drawer, () => this.dirty && this.canManage);
    },
    /** Panel para crear una pieza, con el cliente y la fecha elegidos si vienen. */
    async openCreate({ client_id = '', publish_on = '' } = {}) {
      if (app().page !== 'content' && !(await app().go('content'))) return;
      if (!this.canManage) return app().toast('error', 'Sin permiso', 'No tenés permiso para crear contenidos.');
      if (this.$refs.drawer.open && !(await closeGuarded(this.$refs.drawer))) return;
      if (!this.loaded && app().view === 'app') this.load();
      const cid = client_id || (this.filters.clients.length === 1 ? this.filters.clients[0] : '');
      const d = { ...EMPTY, client_id: cid, publish_on: publish_on || '', assigned_to: this.me?.id || '' };
      d.project_id = this.defaultProject(cid);
      this.loadBrand(cid);
      this.original = { ...d }; this.draft = { ...d }; this.draftError = ''; this.tried = false; this.comments = []; this.commentsFor = null; this.commentText = '';
      if (!this.$refs.drawer.open) this.$refs.drawer.showModal();
      guardDialog(this.$refs.drawer, () => this.dirty && this.canManage);
      this.$nextTick(() => this.$refs.titleInput?.focus());
    },
    /** Filtra por cliente (desde Clientes). */
    async filterBy({ client_id } = {}) { if (app().page !== 'content' && !(await app().go('content'))) return; this.clearFilters(); if (client_id) this.filters.clients = [client_id]; },

    get draftClients() { return this.clients.filter(c => !c.is_internal && (!c.archived_at || c.id === this.draft.client_id)); },
    projectsOf(cid) { return this.projects.filter(p => p.client_id === cid && p.kind === 'retainer' && ((!p.archived_at && ['active', 'paused'].includes(p.status)) || p.id === this.draft.project_id)); },
    defaultProject(cid) { return this.projects.find(p => p.client_id === cid && p.kind === 'retainer' && p.status === 'active' && !p.archived_at)?.id || ''; },
    onClientChange() { if (!this.projectsOf(this.draft.client_id).some(p => p.id === this.draft.project_id)) this.draft.project_id = this.defaultProject(this.draft.client_id); },
    get draftTasks() { return this.tasks.filter(t => (this.draft.project_id && t.project_id === this.draft.project_id && t.status !== 'done') || t.id === this.draft.task_id); },
    get assignable() { return this.members.filter(m => m.active || m.id === this.draft.assigned_to); },
    get readOnly() { return !this.canManage; },
    /** Errores por campo (solo después de intentar guardar). */
    get errs() {
      if (!this.tried) return {};
      const e = itemErrors(this.norm(this.draft));
      if (this.copyOver && !this.limit.soft) e.copy = `El texto supera el máximo de ${this.channelLabel(this.draft.channel)} (${this.num(this.limit.max, 0)} caracteres).`;
      return e;
    },
    get errCount() { return Object.keys(this.errs).length; },
    closeDrawer() { return closeGuarded(this.$refs.drawer); },
    focusErr() { focusFirstError(this.$refs.drawer); },
    /** Por qué no se puede guardar (queda escrito al lado del botón, nunca un botón apagado sin explicación). */
    get saveHint() { return this.draft.id && !this.dirty ? 'Sin cambios' : ''; },
    get limit() { return CHANNEL_LIMITS[this.draft.channel] || CHANNEL_LIMITS.other; },
    get copyLen() { return [...(this.draft.copy || '')].length; },
    get copyOver() { return this.limit.max != null && this.copyLen > this.limit.max; },
    get assetOk() { return isHttps(this.draft.asset_url) && !!this.draft.asset_url; },
    norm(d) {
      const base = { ...pick(d, WRITABLE), title: (d.title || '').trim() };
      const primary = String(base.asset_url || '').trim();
      const extra = Array.isArray(base.asset_urls) ? base.asset_urls : [];
      base.asset_urls = primary ? normalizeAssetUrls([primary, ...extra]) : [];
      return base;
    },
    get dirty() { return JSON.stringify(this.norm(this.draft)) !== JSON.stringify(this.norm(this.original)) || (!this.draft.id && this.draft.status !== this.original.status); },
    get willResetApproval() { return !!this.draft.id && clearsApproval(this.original, { copy: this.draft.copy, asset_url: this.draft.asset_url, asset_urls: this.norm(this.draft).asset_urls }); },
    get draftTargets() { return this.draft.id ? allowedTargets(this.original, this.who) : []; },
    get isAssignee() { return !!this.draft.id && this.original.assigned_to === this.me?.id; },
    actionLabel(to) { return to === 'in_progress' && this.original.status === 'changes_requested' ? 'Retomar los cambios' : ACTION_LABEL[to]; },
    actionVariant(to) { return to === 'changes_requested' ? 'outline' : ['approved', 'client_review', 'published'].includes(to) ? '' : 'outline'; },
    actionIcon(to) { return { approved: 'check', changes_requested: 'message', client_review: 'send', published: 'globe', scheduled: 'clock', internal_review: 'eye', in_progress: 'pencil', idea: 'circle-dashed' }[to] || 'arrow-right'; },

    async saveDraft({ close = true } = {}) {
      if (this.busy) return null;   // un segundo clic o Ctrl+Enter mantenido no duplica la pieza
      const d = this.draft;
      const values = { ...this.norm(d) };
      this.tried = true;
      if (this.errCount) { this.draftError = ''; this.$nextTick(() => focusFirstError(this.$refs.drawer)); return null; }
      this.busy = true; this.draftError = '';
      const isNew = !d.id, reset = this.willResetApproval;
      if (!isNew) for (const k of Object.keys(values)) if (JSON.stringify(values[k] || null) === JSON.stringify(this.norm(this.original)[k] || null)) delete values[k];
      for (const k of Object.keys(values)) if (values[k] === '') values[k] = null;
      if (isNew) values.status = d.status;
      let row = null;
      try {
        row = await api().save(app().tenant.id, d.id, values);
        const i = this.items.findIndex(x => x.id === row.id); i < 0 ? this.items.push(row) : (this.items[i] = row);
        app().toast(reset ? 'info' : 'success', isNew ? 'Contenido creado' : reset ? 'Volvió a revisión interna' : 'Cambios guardados',
          reset ? 'Cambiaste el texto o el material de una pieza aprobada: hay que volver a aprobarla.' : row.title);
        this.updateCount(); emitChange('content_item', 'content');
        if (close) this.$refs.drawer.close(); else { this.original = this.toDraft(row); this.draft = this.toDraft(row); }
      } catch (e) { this.draftError = this.msg(e); app().toast('error', 'No se pudo guardar', this.msg(e)); }
      this.busy = false;
      return row;
    },
    async drawerStatus(to) {
      if (this.dirty && this.canManage) { const row = await this.saveDraft({ close: false }); if (!row) return; }
      this.requestStatus(this.original, to);
    },
    askDelete() { this.$refs.confirm.showModal(); },
    async confirmDelete() {
      this.busy = true;
      try {
        await api().remove(app().tenant.id, this.original.id);
        this.items = this.items.filter(x => x.id !== this.original.id);
        this.$refs.confirm.close(); this.$refs.drawer.close();
        app().toast('success', 'Contenido eliminado', this.original.title); this.updateCount(); emitChange('content_item', 'content');
      } catch (e) { this.$refs.confirm.close(); this.draftError = this.msg(e); }
      this.busy = false;
    },
    // Los botones que salen a otro módulo pasan por app().go(): si el panel tiene cambios, pregunta antes de descartarlos.
    async createTask() {
      const pid = this.draft.project_id;
      if (await app().go('tasks')) instanceOf('tasks')?.openCreate({ project_id: pid });
    },
    async openTask() { const id = this.draft.task_id; if (await app().go('tasks')) instanceOf('tasks')?.openTask(id); },
    get canOpenTasks() { return app().hasAny('tareas:view', 'tareas:manage', 'horas:own') && app().isEnabled('tasks'); },

    // ---- guía de marca (la estrategia del cliente, de solo lectura: se edita en Estrategia)
    async loadBrand(cid, force = false) {
      if (!cid) { this.brand = null; this.brandFor = null; return; }
      if (!force && this.brandFor === cid) return;
      this.brandFor = cid; this.brandLoading = true; this.brandError = '';
      try { const s = await api().strategy(app().tenant.id, cid); if (this.brandFor === cid) this.brand = brandGuide(s); }
      catch (e) { if (this.brandFor === cid) { this.brand = null; this.brandError = this.missingFeature(e, '20261106000100_strategy') || this.msg(e); } }
      if (this.brandFor === cid) this.brandLoading = false;
    },
    toggleBrand(open) { this.brandOpen = open; store.set('gf:brandOpen', open ? '1' : '0'); },
    get canEditStrategy() { return app().hasAny('clientes:manage', 'contenidos:manage'); },
    get canOpenStrategy() { return app().isEnabled('strategy') && app().hasAny('clientes:view', 'contenidos:view'); },
    async openStrategy() {
      const cid = this.draft.client_id; if (!cid) return;
      if (await app().go('strategy')) instanceOf('strategy')?.openStrategy(cid);
    },
    async copyBrandHex(hex) {
      try { await navigator.clipboard.writeText(hex); this.brandCopied = hex; app().toast('success', 'Color copiado', hex); setTimeout(() => { if (this.brandCopied === hex) this.brandCopied = ''; }, 1600); }
      catch (_) { app().toast('info', 'Copialo a mano', hex); }
    },

    // ---- comentarios
    async loadComments(id) {
      this.commentsFor = id; this.commentsError = '';
      try { const list = await api().comments(app().tenant.id, id); if (this.commentsFor === id) this.comments = list; }
      catch (e) { if (this.commentsFor === id) { this.comments = []; this.commentsError = this.msg(e); } }
    },
    commentAuthor(c) { return c.member_id ? this.userName(c.member_id) : (c.author_name || 'Cliente'); },
    get canComment() { return this.canManage || this.isAssignee; },
    async addComment() {
      const body = this.commentText.trim(), id = this.draft.id;
      if (!body) return (this.commentsError = 'Escribí el comentario.');
      this.commentBusy = true; this.commentsError = '';
      try { const c = await api().addComment(app().tenant.id, id, body); if (this.commentsFor === id) this.comments.push(c); this.commentText = ''; emitChange('content_comment', 'content'); }
      catch (e) { this.commentsError = this.msg(e); }
      this.commentBusy = false;
    },

    // ---- link de aprobación para el cliente
    get shareClients() { return this.clients.filter(c => !c.is_internal && !c.archived_at); },
    linkOf(cid) { return this.links.find(l => l.client_id === cid && !l.revoked_at && (!l.expires_at || l.expires_at > nowIso())) || null; },
    get shareLink() { return this.linkOf(this.share.client_id); },
    get shareHref() { return this.shareLink ? shareUrl(this.shareLink.token, { demo }) : ''; },
    get sharePending() { return this.items.filter(i => i.client_id === this.share.client_id && i.status === 'client_review').length; },
    get waText() { return `Hola! Te paso el link para revisar y aprobar los contenidos de ${this.clientName(this.share.client_id)}: ${this.shareHref}`; },
    get waHref() { return 'https://wa.me/?text=' + encodeURIComponent(this.waText); },
    get mailHref() { return 'mailto:?subject=' + encodeURIComponent('Contenidos para aprobar · ' + this.clientName(this.share.client_id)) + '&body=' + encodeURIComponent(this.waText + '\n\nPodés aprobar cada pieza o pedir cambios sin crear una cuenta.'); },
    openShare(client_id) {
      if (!this.canManage) return app().toast('error', 'Sin permiso', 'No tenés permiso para compartir contenidos.');
      if (app().page !== 'content') app().go('content');
      if (!this.loaded && app().view === 'app') this.load();
      const fromFilter = this.filters.clients.length === 1 ? this.filters.clients[0] : '';
      const cid = client_id || fromFilter || this.shareClients.find(c => this.items.some(i => i.client_id === c.id && i.status === 'client_review'))?.id || this.shareClients[0]?.id || '';
      this.share = { client_id: cid, busy: false, error: '', copied: false };
      this.$refs.share.showModal();
    },
    async createLink() {
      const cid = this.share.client_id; if (!cid) return (this.share.error = 'Elegí el cliente.');
      this.share.busy = true; this.share.error = '';
      try {
        const l = await api().createLink(app().tenant.id, cid, 'Aprobaciones de ' + this.clientName(cid));
        this.links = [l, ...this.links.filter(x => x.id !== l.id)];
        app().toast('success', 'Link creado', 'Copialo y mandáselo a ' + this.clientName(cid) + '.'); emitChange('share_link', 'content');
      } catch (e) { this.share.error = this.missingFeature(e, 'fase2') || this.msg(e); }
      this.share.busy = false;
    },
    askRevoke(mode) { this.revokeMode = mode; this.$refs.revoke.showModal(); },
    async confirmRevoke() {
      const l = this.shareLink; if (!l) return this.$refs.revoke.close();
      this.share.busy = true; this.share.error = '';
      try {
        await api().revokeLink(app().tenant.id, l.id);
        this.links = this.links.filter(x => x.id !== l.id); this.$refs.revoke.close(); emitChange('share_link', 'content');
        if (this.revokeMode === 'regenerate') { this.share.busy = false; await this.createLink(); }
        else app().toast('success', 'Link revocado', 'El link anterior ya no funciona.');
      } catch (e) { this.$refs.revoke.close(); this.share.error = this.msg(e); }
      this.share.busy = false;
    },
    async copyLink() {
      const url = this.shareHref; if (!url) return;
      let ok = false;
      try { await navigator.clipboard.writeText(url); ok = true; } catch (_) {
        const el = this.$refs.shareInput; if (el) { el.focus(); el.select(); try { ok = document.execCommand('copy'); } catch (_) { ok = false; } }
      }
      this.share.copied = ok;
      ok ? app().toast('success', 'Link copiado', 'Pegalo en WhatsApp o en un email.') : app().toast('info', 'Copialo a mano', 'El link quedó seleccionado: usá Ctrl+C.');
      if (ok) setTimeout(() => { this.share.copied = false; }, 2000);
    },

    // ---- Estudio Creativo IA (modo «Ideas IA»)
    get ideaClients() { return this.clients.filter(c => !c.is_internal && !c.archived_at); },
    get approvedAudiences() { return this.ideaAudiences.filter(a => a.approved !== false); },
    get activeIdea() { return this.ideas.find(x => x.id === this.activeIdeaId) || this.ideas[0] || null; },
    get activeOutput() { return this.activeIdea?.outputs?.[this.activeFmt] || null; },
    ensureIdeaClient() {
      const list = this.ideaClients;
      if (!list.length) return;
      const preferred = this.filters.clients[0];
      if (preferred && list.some(c => c.id === preferred) && this.ideaCid !== preferred) {
        this.ideaCid = preferred;
        return;
      }
      if (!this.ideaCid || !list.some(c => c.id === this.ideaCid)) {
        this.ideaCid = list[0].id;
      } else if (!this.ideas.length && !this.ideaLoading) {
        this.loadIdeas(this.ideaCid);
      }
    },
    async loadIdeas(cid) {
      if (!app().tenant || !cid) return;
      const g = ++this.ideaGen;
      this.ideaLoading = true;
      try {
        const res = await api().creativeContext(app().tenant.id, cid);
        if (g !== this.ideaGen || cid !== this.ideaCid) return;
        this.ideaProducts = res.products || [];
        this.ideaAudiences = res.audiences || [];
        this.ideas = res.ideas || [];
        this.ideaAssets = res.assets || [];
        const draft = new Map(this.packs.filter(p => this.isPackDirty(p)).map(p => [p.id, p]));
        this.packs = (res.packs || []).map(p => draft.get(p.id) || p);
        this.adRefs = res.references || [];
        if (!this.ideas.some(i => i.id === this.activeIdeaId)) this.activeIdeaId = this.ideas[0]?.id || null;
        const visuals = this.packs.filter(p => p.kind !== 'ad_clone');
        if (!visuals.some(p => p.id === this.activePackId)) this.activePackId = visuals[0]?.id || null;
        const clones = this.packs.filter(p => p.kind === 'ad_clone');
        if (!clones.some(p => p.id === this.activeClonePackId)) this.activeClonePackId = clones[0]?.id || null;
        this.visForm.asset_ids = this.visForm.asset_ids.filter(id => this.ideaAssets.some(a => a.id === id));
        this.cloneForm.asset_ids = this.cloneForm.asset_ids.filter(id => this.ideaAssets.some(a => a.id === id));
        // Auto-seleccionar el logo del cliente al cambiar de cliente para no olvidarlo en piezas visuales
        if (this._lastAutoAssetCid !== cid) {
          this._lastAutoAssetCid = cid;
          const logoIds = this.ideaAssets.filter(isLogoAsset).map(a => a.id).slice(0, 2);
          if (logoIds.length) {
            if (!this.visForm.asset_ids.length) this.visForm.asset_ids = [...logoIds];
            if (!this.cloneForm.asset_ids.length) this.cloneForm.asset_ids = [...logoIds];
          }
        }
      } catch (_) {
        if (g === this.ideaGen) { this.ideaProducts = []; this.ideaAudiences = []; this.ideas = []; this.ideaAssets = []; this.packs = this.packs.filter(p => p.client_id === cid && this.isPackDirty(p)); this.adRefs = []; }
      }
      if (g === this.ideaGen) this.ideaLoading = false;
    },
    selectIdea(id) { this.activeIdeaId = id; },
    async runHeadlines() {
      if (this.hl.busy || !this.ideaCid) return;
      const topic = String(this.hl.topic || '').trim();
      if (!topic) { this.hl.error = 'Escribí un tema u objetivo para proponer titulares.'; return; }
      this.hl.busy = true; this.hl.error = '';
      try {
        const res = await api().suggestHeadlines(app().tenant.id, this.ideaCid, { product_id: this.hl.product_id || null, topic, count: 25 });
        this.hl.list = res.headlines || [];
        app().toast('success', `${this.hl.list.length} titulares propuestos`, 'Elegí cualquiera con «Usar titular» para armar los 7 formatos.');
      } catch (e) { this.hl.error = this.msg(e); }
      this.hl.busy = false;
    },
    useHeadline(h) {
      this.genForm.source_kind = 'headline';
      this.genForm.title = h.title || '';
      this.genForm.brief = h.brief || '';
      this.genForm.angle = h.angle || 'auto';
      if (this.hl.product_id) this.genForm.product_id = this.hl.product_id;
      this.genForm.error = '';
      this.$nextTick(() => document.getElementById('cc-idea-gen')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    },
    async runGenerate() {
      if (this.genForm.busy || !this.ideaCid) return;
      const payload = {
        client_id: this.ideaCid,
        source_kind: this.genForm.source_kind || 'free',
        source_url: this.genForm.source_kind === 'url' ? String(this.genForm.source_url || '').trim() : null,
        product_id: this.genForm.product_id || null,
        audience_id: this.genForm.audience_id || null,
        angle: this.genForm.angle || 'auto',
        title: String(this.genForm.title || '').trim(),
        brief: String(this.genForm.brief || '').trim() || null,
      };
      const err = ideaError(payload);
      if (err) { this.genForm.error = err; return; }
      this.genForm.busy = true; this.genForm.error = '';
      try {
        const res = await api().generateRepurpose(app().tenant.id, payload);
        if (res.idea) {
          this.ideas = [res.idea, ...this.ideas.filter(x => x.id !== res.idea.id)];
          this.activeIdeaId = res.idea.id;
          this.activeFmt = 'carousel';
          this.genForm.title = ''; this.genForm.brief = ''; this.genForm.source_url = '';
          emitChange('content_idea', 'content');
          app().toast('success', '7 formatos generados', 'Revisá cada pestaña y mandá al calendario los que quieras publicar.');
        }
      } catch (e) { this.genForm.error = this.msg(e); }
      this.genForm.busy = false;
    },
    addCarouselSlide() {
      const car = this.activeIdea?.outputs?.carousel;
      if (!car) return;
      if (!Array.isArray(car.slides)) car.slides = [];
      car.slides.push({ headline: '', body: '', visual_note: '' });
    },
    removeCarouselSlide(idx) {
      const car = this.activeIdea?.outputs?.carousel;
      if (!car?.slides || car.slides.length <= 1) return;
      car.slides.splice(idx, 1);
    },
    async saveActiveIdeaEdits() {
      const idea = this.activeIdea;
      if (!idea || this.ideaSaveBusy || !this.canManage) return;
      this.ideaSaveBusy = true;
      try {
        const saved = await api().updateIdea(app().tenant.id, idea.id, { outputs: idea.outputs });
        const i = this.ideas.findIndex(x => x.id === saved.id);
        if (i >= 0) this.ideas[i] = saved;
        app().toast('success', 'Cambios guardados', 'La idea quedó actualizada.');
      } catch (e) { app().toast('error', 'No se pudo guardar', this.msg(e)); }
      this.ideaSaveBusy = false;
    },
    toggleFmtSelection(key) {
      const i = this.selectedFmts.indexOf(key);
      i < 0 ? this.selectedFmts.push(key) : this.selectedFmts.splice(i, 1);
    },
    async sendFormatToCalendar(fmtKey) {
      const idea = this.activeIdea;
      if (!idea || this.sendBusy || !this.canManage) return;
      this.sendBusy = true;
      try {
        const payload = formatOutputToContentItem(idea, fmtKey, { client_id: idea.client_id, publish_on: this.sendDate || null, status: this.sendStatus });
        const saved = await api().save(app().tenant.id, null, payload);
        this.items = [...this.items, saved];
        this.updateCount();
        emitChange('content_item', 'content');
        app().toast('success', 'Enviado al calendario', `«${saved.title}» quedó en ${this.statusLabel(saved.status)}.`);
      } catch (e) { app().toast('error', 'No se pudo mandar al calendario', this.msg(e)); }
      this.sendBusy = false;
    },
    setQuickSendDate(preset) {
      const base = this.today || new Date().toISOString().slice(0, 10);
      if (preset === 'today') { this.sendDate = base; return; }
      if (preset === 'tomorrow') { this.sendDate = addDays(base, 1); return; }
      if (preset === 'monday') {
        const ws = A.weekStart(base);
        this.sendDate = addDays(ws, 7);
      }
    },
    async sendSelectedToCalendar() {
      const idea = this.activeIdea;
      if (!idea || this.sendBusy || !this.canManage || !this.selectedFmts.length) return;
      this.sendBusy = true;
      try {
        const payloads = this.selectedFmts
          .filter(key => !!idea.outputs?.[key])
          .map(key => formatOutputToContentItem(idea, key, { client_id: idea.client_id, publish_on: this.sendDate || null, status: this.sendStatus }));
        if (payloads.length) {
          const savedRows = api().saveBulk
            ? await api().saveBulk(app().tenant.id, payloads)
            : await Promise.all(payloads.map(p => api().save(app().tenant.id, null, p)));
          this.items = [...this.items, ...savedRows];
          this.updateCount();
          emitChange('content_item', 'content');
          app().toast('success', `${this.plural(savedRows.length, 'pieza enviada', 'piezas enviadas')} al calendario`, 'Ya las ves en Calendario, Semana, Tablero y Lista.');
        }
      } catch (e) { app().toast('error', 'No se pudo completar el envío', this.msg(e)); }
      this.sendBusy = false;
    },
    async removeIdea(idea) {
      if (!idea || !this.canManage) return;
      try {
        await api().deleteIdea(app().tenant.id, idea.id);
        this.ideas = this.ideas.filter(x => x.id !== idea.id);
        if (this.activeIdeaId === idea.id) this.activeIdeaId = this.ideas[0]?.id || null;
        emitChange('content_idea', 'content');
        app().toast('success', 'Idea eliminada', idea.title);
      } catch (e) { app().toast('error', 'No se pudo eliminar', this.msg(e)); }
    },
    async openClientStrategy(cid) {
      if (!cid) return;
      if (await app().go('strategy')) instanceOf('strategy')?.openStrategy(cid);
    },
    sendIdeaToVisual(fmtKey) {
      const idea = this.activeIdea;
      if (!idea) return;
      const out = idea.outputs?.[fmtKey];
      const kindMap = { carousel: 'carousel_visual', image_post: 'post_pack', text_post: 'post_pack', video_script: 'story_pack' };
      const targetKind = kindMap[fmtKey] || 'post_pack';
      this.setVisKind(targetKind);
      this.visForm.title = String(out?.title || idea.title || '').slice(0, 240);
      this.visForm.brief = String(out?.visual_note || out?.hook || idea.brief || '').slice(0, 1000);
      this.visForm.product_id = idea.product_id || '';
      this.visForm.audience_id = idea.audience_id || '';
      this.visForm.idea_id = idea.id || null;
      if (targetKind === 'post_pack' && out?.channel && POST_CHANNELS.some(c => c.key === out.channel)) {
        this.visForm.channel = out.channel;
      }
      this.ideaTab = 'visual';
      this.$nextTick(() => document.getElementById('cc-visual-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    },
    // ---- Estudio Visual (Anuncios, Posts, Carruseles e Historias con imágenes IA)
    get visualPacks() { return this.packs.filter(p => p.kind !== 'ad_clone'); },
    get activePack() { return this.visualPacks.find(p => p.id === this.activePackId) || this.visualPacks[0] || null; },
    selectPack(id) { this.activePackId = id; },
    setVisKind(kind) {
      const prev = this.visForm.kind;
      this.visForm.kind = kind;
      this.visForm.error = '';
      if (kind === 'story_pack') this.visForm.aspect_ratio = '9:16';
      else if (prev === 'story_pack' && this.visForm.aspect_ratio === '9:16') this.visForm.aspect_ratio = '4:5';
    },
    setCloneFormat(fmt) {
      this.cloneForm.target_format = fmt;
      this.cloneForm.aspect_ratio = fmt === 'story' ? '9:16' : '4:5';
    },
    packMetaLabel(pk) {
      if (!pk) return '';
      const count = (pk.items || []).length;
      if (pk.kind === 'carousel_visual') return `Carrusel (${count} láminas)`;
      if (pk.kind === 'post_pack') return `Post (${count})`;
      if (pk.kind === 'story_pack') return `Historias (${count})`;
      if (pk.kind === 'ad_clone') return `Clon · ${CLONE_FORMAT_LABEL[packTargetFormat(pk)] || 'Anuncio'}`;
      return `Pack Ads ${FUNNEL_LABEL[pk.funnel_stage] || 'Completo'}`;
    },
    packItemBadge(pk, item, idx) {
      const fmt = packTargetFormat(pk);
      if (fmt === 'carousel') return `Lámina ${idx + 1}`;
      if (fmt === 'story') return `Historia ${idx + 1}${item?.frame_role ? ' · ' + item.frame_role : ''}`;
      if (fmt === 'post') return item?.format_hint || `Post ${idx + 1}`;
      return (item?.stage || 'tofu').toUpperCase();
    },
    packItemSubtext(pk, item) {
      const fmt = packTargetFormat(pk);
      if (fmt === 'carousel' || fmt === 'story') return item?.body || '';
      if (fmt === 'post') return item?.caption || item?.body || '';
      return item?.primary_text || '';
    },
    packSendAllLabel(pk) {
      const fmt = packTargetFormat(pk);
      const n = (pk?.items || []).length;
      if (fmt === 'carousel') return 'Mandar carrusel al calendario';
      if (fmt === 'story') return `Mandar secuencia (${n} historias)`;
      if (fmt === 'post') return n === 1 ? 'Mandar post al calendario' : `Mandar todos los posts (${n})`;
      return `Mandar todo el pack (${n})`;
    },
    packSendOneLabel(pk) {
      const fmt = packTargetFormat(pk);
      if (fmt === 'post') return 'Mandar este post';
      if (fmt === 'story') return 'Mandar esta historia';
      return 'Mandar este anuncio';
    },
    visTitleLabel() {
      if (this.visForm.kind === 'carousel_visual') return 'Título del carrusel visual *';
      if (this.visForm.kind === 'post_pack') return 'Tema o título del post *';
      if (this.visForm.kind === 'story_pack') return 'Tema de la secuencia de historias *';
      return 'Nombre de campaña u objetivo (opcional)';
    },
    visTitlePlaceholder() {
      if (this.visForm.kind === 'carousel_visual') return 'Ej. 5 claves para elegir medialunas artesanales';
      if (this.visForm.kind === 'post_pack') return 'Ej. Lanzamiento de la nueva línea de desayunos';
      if (this.visForm.kind === 'story_pack') return 'Ej. Detrás de escena del horneado de domingo';
      return 'Ej. Campaña de pedidos por WhatsApp · Diciembre';
    },
    visSubmitLabel() {
      if (this.visForm.busy) return 'Generando piezas visuales…';
      if (this.visForm.kind === 'carousel_visual') return 'Generar carrusel visual';
      if (this.visForm.kind === 'post_pack') return 'Generar posts visuales';
      if (this.visForm.kind === 'story_pack') return 'Generar historias';
      return 'Generar pack de Ads';
    },
    cloneSubmitLabel() {
      if (this.cloneForm.cloning) return 'Generando adaptación…';
      const f = this.cloneForm.target_format || 'ad';
      if (f === 'post') return 'Clonar en 3 posts adaptados';
      if (f === 'carousel') return 'Clonar en carrusel (5 láminas)';
      if (f === 'story') return 'Clonar en 4 historias 9:16';
      return 'Clonar en 3 anuncios adaptados';
    },
    toggleAssetPick(id) {
      const i = this.visForm.asset_ids.indexOf(id);
      i < 0 ? this.visForm.asset_ids.push(id) : this.visForm.asset_ids.splice(i, 1);
    },
    async runVisualGenerate() {
      if (this.visForm.busy || !this.ideaCid) return;
      const defaultTitle = this.visForm.kind === 'ad_pack'
        ? `Pack de Ads ${FUNNEL_LABEL[this.visForm.funnel_stage] || 'TOFU/MOFU/BOFU'} · ${this.clientName(this.ideaCid)}`
        : '';
      const payload = {
        client_id: this.ideaCid,
        kind: this.visForm.kind,
        title: String(this.visForm.title || '').trim() || defaultTitle,
        brief: String(this.visForm.brief || '').trim() || null,
        product_id: this.visForm.product_id || null,
        audience_id: this.visForm.audience_id || null,
        idea_id: this.visForm.idea_id || null,
        funnel_stage: this.visForm.kind === 'ad_pack' ? this.visForm.funnel_stage : 'all',
        channel: this.visForm.kind === 'post_pack' ? (this.visForm.channel || 'instagram') : undefined,
        aspect_ratio: this.visForm.aspect_ratio || (this.visForm.kind === 'story_pack' ? '9:16' : '4:5'),
        slide_count: Number(this.visForm.slide_count) || 5,
        post_count: Number(this.visForm.post_count) || 3,
        story_count: Number(this.visForm.story_count) || 4,
        break_brand_aesthetic: Boolean(this.visForm.break_brand_aesthetic),
        asset_ids: [...this.visForm.asset_ids],
      };
      const err = packError(payload);
      if (err) { this.visForm.error = err; return; }
      this.visForm.busy = true; this.visForm.error = '';
      try {
        const res = await api().generateVisualPack(app().tenant.id, payload);
        if (res.pack) {
          this.packs = [res.pack, ...this.packs.filter(x => x.id !== res.pack.id)];
          this.activePackId = res.pack.id;
          this.visForm.title = ''; this.visForm.brief = ''; this.visForm.idea_id = null;
          emitChange('creative_pack', 'content');
          const okTitle = {
            carousel_visual: 'Carrusel visual generado',
            post_pack: 'Posts visuales generados',
            story_pack: 'Secuencia de historias generada',
            ad_pack: 'Pack de Ads generado',
          }[res.pack.kind] || 'Pack visual generado';
          app().toast('success', okTitle, `${res.pack.items.length} piezas listas para generar imágenes y mandar al calendario.`);
        }
      } catch (e) { this.visForm.error = this.msg(e); }
      this.visForm.busy = false;
    },
    markPackDirty(pack) {
      if (!pack?.id) return;
      this.dirtyPacks = { ...this.dirtyPacks, [pack.id]: (this.dirtyPacks[pack.id] || 0) + 1 };
    },
    isPackDirty(pack) {
      return !!(pack?.id && this.dirtyPacks[pack.id]);
    },
    clearPackDirty(packId) {
      if (!packId || !this.dirtyPacks[packId]) return;
      const { [packId]: _, ...rest } = this.dirtyPacks;
      this.dirtyPacks = rest;
    },
    async savePackEdits(pack, { silent = false } = {}) {
      if (!pack || this.packSaveBusy || !this.canManage) return null;
      this.packSaveBusy = true;
      const rev = this.dirtyPacks[pack.id];
      try {
        const snapshot = JSON.parse(JSON.stringify(pack.items));
        const saved = await api().updatePack(app().tenant.id, pack.id, { items: snapshot, break_brand_aesthetic: pack.break_brand_aesthetic });
        const i = this.packs.findIndex(x => x.id === saved.id);
        if (i < 0) return null;
        const more = rev !== this.dirtyPacks[pack.id];
        this.packs[i] = acceptEdits(this.packs[i], saved, more);
        if (more) {
          app().toast('warning', 'Hay ediciones más recientes', 'Guardá los cambios pendientes antes de continuar.');
          return null;
        }
        this.clearPackDirty(pack.id);
        if (!silent) app().toast('success', 'Cambios guardados', 'El pack visual quedó actualizado.');
        return this.packs[i];
      } catch (e) { app().toast('error', 'No se pudo guardar', this.msg(e)); return null; }
      finally { this.packSaveBusy = false; }
    },
    saveActivePackEdits() { return this.savePackEdits(this.activePack); },
    packGeneratedImages(pack) {
      return (pack?.items || []).map((it, idx) => ({ item: it, idx, url: String(it?.image_url || '').trim() })).filter(x => !!x.url);
    },
    async downloadPackImage(pack, idx) {
      const item = (pack?.items || [])[idx];
      const url = String(item?.image_url || '').trim();
      if (!url) return;
      const slug = String(this.clientName(pack.client_id) || pack.title || 'growthfy')
        .toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'pieza';
      const fmt = packTargetFormat(pack);
      const baseName = `${slug}-${fmt}-${idx + 1}`;
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        const ext = blob.type.includes('svg') ? 'svg' : blob.type.includes('webp') ? 'webp' : blob.type.includes('jpeg') || blob.type.includes('jpg') ? 'jpg' : 'png';
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = `${baseName}.${ext}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
      } catch {
        // Fallback para URLs firmadas de Supabase Storage
        const dlUrl = url.includes('/storage/v1/object/') ? `${url}${url.includes('?') ? '&' : '?'}download=${encodeURIComponent(baseName + '.png')}` : url;
        window.open(dlUrl, '_blank', 'noopener,noreferrer');
      }
    },
    async downloadAllPackImages(pack) {
      const ready = this.packGeneratedImages(pack);
      if (!ready.length) return;
      for (const r of ready) {
        await this.downloadPackImage(pack, r.idx);
        await new Promise(res => setTimeout(res, 160));
      }
      app().toast('success', `${this.plural(ready.length, 'imagen descargada', 'imágenes descargadas')}`, pack.title);
    },
    openLightbox({ title = '', badge = '', aspectRatio = '4:5', safeZone = false, slides = [], idx = 0, packId = null, itemIdx = null } = {}) {
      if (!slides.length) return;
      const clamped = Math.max(0, Math.min(idx, slides.length - 1));
      this.lightbox = { open: true, title, badge, aspectRatio, safeZone, slides, idx: clamped, packId, itemIdx };
      const dlg = this.$refs.visLightbox;
      if (dlg && !dlg.open) {
        dlg.showModal();
        if (!dlg._lightDismissBound && !('closedBy' in HTMLDialogElement.prototype)) {
          dlg._lightDismissBound = true;
          dlg.addEventListener('click', ev => {
            if (ev.target !== dlg) return;
            const rect = dlg.getBoundingClientRect();
            const inside = rect.top <= ev.clientY && ev.clientY <= rect.top + rect.height && rect.left <= ev.clientX && ev.clientX <= rect.left + rect.width;
            if (!inside) dlg.close();
          });
        }
      }
    },
    openPackLightbox(pack, idx = 0) {
      if (!pack) return;
      const ready = this.packGeneratedImages(pack);
      if (!ready.length) return;
      const slideIdx = Math.max(0, ready.findIndex(r => r.idx === idx));
      const isStory = pack.aspect_ratio === '9:16' || packTargetFormat(pack) === 'story';
      this.openLightbox({
        title: pack.title,
        badge: `${this.clientName(pack.client_id)} · ${pack.aspect_ratio || '4:5'}`,
        aspectRatio: pack.aspect_ratio || (isStory ? '9:16' : '4:5'),
        safeZone: isStory,
        slides: ready.map(r => ({
          url: r.url,
          label: `${this.packItemBadge(pack, r.item, r.idx)}${r.item?.headline ? ' — ' + r.item.headline : ''}`,
          packIdx: r.idx,
        })),
        idx: slideIdx,
        packId: pack.id,
        itemIdx: ready[slideIdx]?.idx ?? idx,
      });
    },
    stepLightbox(delta) {
      const n = (this.lightbox.slides || []).length;
      if (n <= 1) return;
      const next = (this.lightbox.idx + delta + n) % n;
      this.lightbox.idx = next;
      if (this.lightbox.slides[next]?.packIdx != null) this.lightbox.itemIdx = this.lightbox.slides[next].packIdx;
    },
    openPackPublish(pack, itemIndex = 0) {
      if (!pack) return;
      const fmt = packTargetFormat(pack);
      const it = (pack.items || [])[itemIndex] || (pack.items || [])[0] || {};
      const allHttps = normalizeAssetUrls((pack.items || []).map(x => x?.image_url));
      if (fmt === 'ad') {
        return this.openPublishModal({
          client_id: pack.client_id, title: it.headline || pack.title, copy: it.primary_text || '',
          channel: 'ads', format: 'ad', asset_url: /^https:\/\//i.test(String(it.image_url || '')) ? it.image_url : (allHttps[0] || ''),
          asset_urls: allHttps, tab: 'campaign',
        });
      }
      const copy = fmt === 'post'
        ? [it.caption, it.hashtags].filter(Boolean).join('\n\n')
        : fmt === 'carousel'
          ? (pack.items || []).map((s, i) => `${i + 1}. ${s.headline || ''}${s.body ? ' — ' + s.body : ''}`).join('\n')
          : [it.headline, it.body, it.cta].filter(Boolean).join('\n');
      const media = /^https:\/\//i.test(String(it.image_url || '')) ? it.image_url : (allHttps[0] || '');
      return this.openPublishModal({
        client_id: pack.client_id, title: it.headline || pack.title, copy,
        channel: it.channel || 'instagram', format: fmt, asset_url: media,
        asset_urls: fmt === 'carousel' ? allHttps : (media ? [media] : []), tab: 'social',
      });
    },
    isImgBusy(pack, idx) {
      if (!pack) return false;
      return !!this.imgBusyMap[`${pack.id}:${idx}`];
    },
    toggleRefineInput(pack, idx) {
      if (!pack) return;
      const k = `${pack.id}:${idx}`;
      this.refineOpenKey = this.refineOpenKey === k ? '' : k;
    },
    async generateItemImage(pack, idx, explicitRefinement = null) {
      if (!pack || !this.canManage || this.imgBatchBusy || this.isImgBusy(pack, idx)) return;
      const item = (pack.items || [])[idx];
      if (!item) return;
      const key = `${pack.id}:${idx}`;
      const refinement = explicitRefinement != null ? String(explicitRefinement).trim() : String(this.refineInputs[key] || '').trim();
      this.imgBusyKey = key;
      this.imgBusyMap = { ...this.imgBusyMap, [key]: true };
      try {
        if (this.isPackDirty(pack) && !await this.savePackEdits(pack, { silent: true })) return;
        const curPack = this.packs.find(x => x.id === pack.id) || pack;
        const curItem = (curPack.items || [])[idx] || item;
        const res = await api().generateVisualImage(app().tenant.id, {
          client_id: curPack.client_id,
          pack_id: curPack.id,
          item_id: curItem.item_id, edit_version: curItem.edit_version,
          ...(refinement ? { refinement } : {}),
        });
        if (res.pack) {
          applyGeneratedImage(this.packs.find(p => p.id === pack.id), res.pack, curItem.item_id);
          if (this.lightbox.open && this.lightbox.packId === pack.id) {
            this.openPackLightbox(this.packs.find(x => x.id === pack.id) || res.pack, idx);
          }
        }
        if (refinement) {
          this.refineInputs = { ...this.refineInputs, [key]: '' };
          this.refineOpenKey = '';
        }
        emitChange('creative_pack', 'content');
        app().toast('success', refinement ? 'Imagen ajustada con IA' : 'Imagen IA generada', 'Ya podés verla en grande, descargarla o mandarla al calendario.');
      } catch (e) { app().toast('error', 'No se pudo generar la imagen', this.msg(e)); }
      finally {
        const { [key]: _, ...rest } = this.imgBusyMap;
        this.imgBusyMap = rest;
        this.imgBusyKey = Object.keys(rest)[0] || '';
      }
    },
    async generateAllPackImages(pack) {
      if (!pack || !this.canManage || this.imgBatchBusy || this.imgBusyKey) return;
      const total = (pack.items || []).length;
      if (!total) return;
      this.imgBatchBusy = true;
      this.imgBatchProgress = { done: 0, total };
      if (this.isPackDirty(pack) && !await this.savePackEdits(pack, { silent: true })) {
        this.imgBatchBusy = false; this.imgBatchProgress = { done: 0, total: 0 }; return;
      }
      const indices = Array.from({ length: total }, (_, i) => i);
      const CONCURRENCY = Math.min(3, total);
      let ok = 0;
      let firstErr = '';
      const runOne = async (idx) => {
        const key = `${pack.id}:${idx}`;
        this.imgBusyMap = { ...this.imgBusyMap, [key]: true };
        this.imgBusyKey = key;
        try {
          const cur = this.packs.find(x => x.id === pack.id) || pack;
          const item = (cur.items || [])[idx];
          if (!item) return;
          const callOnce = () => api().generateVisualImage(app().tenant.id, {
            client_id: cur.client_id,
            pack_id: cur.id,
            item_id: item.item_id, edit_version: item.edit_version,
          });
          let res;
          try {
            res = await callOnce();
          } catch (err1) {
            if (/503|502|504|429|timeout|network/i.test(String(err1?.message || '')) && !/gratuito|free.?tier/i.test(String(err1?.message || ''))) {
              await new Promise(r => setTimeout(r, 900));
              res = await callOnce();
            } else {
              throw err1;
            }
          }
          if (res?.pack) applyGeneratedImage(this.packs.find(p => p.id === pack.id), res.pack, item.item_id);
          ok++;
        } catch (e) {
          if (!firstErr) firstErr = this.msg(e);
        } finally {
          this.imgBatchProgress = { done: this.imgBatchProgress.done + 1, total };
          const { [key]: _, ...rest } = this.imgBusyMap;
          this.imgBusyMap = rest;
          this.imgBusyKey = Object.keys(rest)[0] || '';
        }
      };
      let cursor = 0;
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        while (cursor < indices.length) {
          const idx = indices[cursor++];
          await runOne(idx);
        }
      }));
      if (ok > 0) emitChange('creative_pack', 'content');
      if (ok === total) {
        app().toast('success', `${this.plural(ok, 'imagen generada', 'imágenes generadas')}`, 'Listas para ver en grande, descargar o mandar al calendario.');
      } else if (ok > 0) {
        app().toast('warning', `Se generaron ${ok} de ${total} imágenes`, firstErr || 'Podés reintentar la lámina pendiente.');
      } else {
        app().toast('error', 'No se pudieron generar las imágenes', firstErr || 'Revisá la conexión o el prompt.');
      }
      this.imgBatchBusy = false;
      this.imgBatchProgress = { done: 0, total: 0 };
    },
    async sendPackToCalendar(itemIndex = null, explicitPack = null) {
      let pack = explicitPack || this.activePack;
      if (!pack || this.sendBusy || !this.canManage) return;
      this.sendBusy = true;
      let created = 0;
      const fmt = packTargetFormat(pack);
      try {
        if (this.isPackDirty(pack)) {
          const savedPack = await this.savePackEdits(pack, { silent: true });
          if (!savedPack) { this.sendBusy = false; return; }
          pack = savedPack;
        }
        if (fmt === 'carousel' || (fmt === 'story' && itemIndex === null)) {
          const payload = packItemToContentItem(pack, null, { client_id: pack.client_id, publish_on: this.sendDate || null, status: this.sendStatus, wholeSequence: true });
          const saved = await api().save(app().tenant.id, null, payload);
          this.items = [...this.items, saved];
          created = 1;
        } else if (itemIndex !== null) {
          const payload = packItemToContentItem(pack, itemIndex, { client_id: pack.client_id, publish_on: this.sendDate || null, status: this.sendStatus });
          const saved = await api().save(app().tenant.id, null, payload);
          this.items = [...this.items, saved];
          created = 1;
        } else {
          const payloads = (pack.items || []).map((_, i) =>
            packItemToContentItem(pack, i, { client_id: pack.client_id, publish_on: this.sendDate || null, status: this.sendStatus }),
          );
          if (payloads.length) {
            const savedRows = api().saveBulk
              ? await api().saveBulk(app().tenant.id, payloads)
              : await Promise.all(payloads.map(p => api().save(app().tenant.id, null, p)));
            this.items = [...this.items, ...savedRows];
            created = savedRows.length;
          }
        }
        if (created) {
          this.updateCount();
          emitChange('content_item', 'content');
          app().toast('success', `${this.plural(created, 'pieza enviada', 'piezas enviadas')} al calendario`, 'Ya figuran en Calendario, Semana, Tablero y Lista.');
        }
      } catch (e) { app().toast('error', 'No se pudo mandar al calendario', this.msg(e)); }
      this.sendBusy = false;
    },
    async removePack(pack) {
      if (!pack || !this.canManage) return;
      try {
        await api().deletePack(app().tenant.id, pack.id);
        this.packs = this.packs.filter(x => x.id !== pack.id);
        if (this.activePackId === pack.id) this.activePackId = this.visualPacks[0]?.id || null;
        if (this.activeClonePackId === pack.id) this.activeClonePackId = this.clonedPacks[0]?.id || null;
        emitChange('creative_pack', 'content');
        app().toast('success', 'Pack eliminado', pack.title);
      } catch (e) { app().toast('error', 'No se pudo eliminar', this.msg(e)); }
    },
    // ---- Fase 3: Clonador de Anuncios + Biblioteca por rubro
    get filteredAdRefs() {
      const q = String(this.refFilter.q || '').trim().toLowerCase();
      return this.adRefs.filter(r =>
        (!this.refFilter.industry || r.industry === this.refFilter.industry)
        && (!q || [r.title, r.brand_name, r.ad_copy, ...(r.tags || [])].join(' ').toLowerCase().includes(q)));
    },
    get clonedPacks() { return this.packs.filter(p => p.kind === 'ad_clone'); },
    get activeClonePack() { return this.clonedPacks.find(p => p.id === this.activeClonePackId) || this.clonedPacks[0] || null; },
    get metaLibraryLink() {
      const q = this.refFilter.q || (this.refFilter.industry ? AD_INDUSTRY_LABEL[this.refFilter.industry] : this.clientName(this.ideaCid));
      return metaAdLibraryUrl(q, 'AR');
    },
    get pinterestLibraryLink() {
      const q = this.refFilter.q || (this.refFilter.industry ? AD_INDUSTRY_LABEL[this.refFilter.industry] : '');
      return pinterestAdSearchUrl(q);
    },
    toggleCloneAsset(id) {
      const i = this.cloneForm.asset_ids.indexOf(id);
      i < 0 ? this.cloneForm.asset_ids.push(id) : this.cloneForm.asset_ids.splice(i, 1);
    },
    async uploadCloneImage(ev) {
      const file = ev.target?.files?.[0];
      if (!file) return;
      if (file.size > 12 * 1024 * 1024) { this.cloneForm.error = 'La imagen supera los 12 MB.'; return; }
      this.cloneForm.error = '';
      try {
        this.cloneForm.image_data_url = await compressImageFile(file, { maxDim: 1600, quality: 0.85 });
        if (!this.cloneForm.title) this.cloneForm.title = file.name.replace(/\.[^.]+$/, '').slice(0, 120);
      } catch (e) { this.cloneForm.error = this.msg(e); }
    },
    async runAnalyzeAd() {
      if (this.cloneForm.analyzing || !this.ideaCid) return;
      if (!this.cloneForm.image_data_url && !this.cloneForm.image_url && !String(this.cloneForm.ad_copy || '').trim()) {
        this.cloneForm.error = 'Subí una captura del anuncio o pegá el copy original para analizarlo.'; return;
      }
      this.cloneForm.analyzing = true; this.cloneForm.error = '';
      try {
        const res = await api().analyzeAd(app().tenant.id, {
          client_id: this.ideaCid,
          image_data_url: this.cloneForm.image_data_url || null,
          image_url: this.cloneForm.image_url || null,
          ad_copy: this.cloneForm.ad_copy || null,
          brand_name: this.cloneForm.brand_name || null,
          industry: this.cloneForm.industry,
        });
        this.cloneForm.analysis = res.analysis || null;
        if (res.suggested_stage) this.cloneForm.funnel_stage = res.suggested_stage;
        app().toast('success', 'Análisis Vision listo', 'Podés guardarlo en la biblioteca o clonarlo en 3 variantes para este cliente.');
      } catch (e) { this.cloneForm.error = this.msg(e); }
      this.cloneForm.analyzing = false;
    },
    async saveCurrentAsReference() {
      if (this.cloneForm.savingRef || !this.canManage) return;
      const payload = {
        client_id: null,
        industry: this.cloneForm.industry || 'otro',
        source: this.cloneForm.source_url ? 'meta_library' : 'upload',
        source_url: this.cloneForm.source_url || null,
        brand_name: String(this.cloneForm.brand_name || '').trim() || 'Referencia',
        title: String(this.cloneForm.title || '').trim() || 'Anuncio ganador',
        format: 'image',
        funnel_stage: this.cloneForm.funnel_stage || 'tofu',
        image_url: this.cloneForm.image_url || this.cloneForm.image_data_url || null,
        ad_copy: this.cloneForm.ad_copy || null,
        analysis: this.cloneForm.analysis || {},
        tags: [this.cloneForm.industry, this.cloneForm.funnel_stage].filter(Boolean),
      };
      const err = adReferenceError(payload);
      if (err) { this.cloneForm.error = err; return; }
      this.cloneForm.savingRef = true; this.cloneForm.error = '';
      try {
        const saved = await api().saveAdReference(app().tenant.id, null, payload);
        this.adRefs = [saved, ...this.adRefs];
        this.selectedRefId = saved.id;
        emitChange('ad_reference', 'content');
        app().toast('success', 'Guardado en biblioteca', `«${saved.title}» quedó disponible para todo el equipo.`);
      } catch (e) { this.cloneForm.error = this.msg(e); }
      this.cloneForm.savingRef = false;
    },
    pickReferenceToClone(r) {
      this.selectedRefId = r.id;
      this.cloneForm.brand_name = r.brand_name || '';
      this.cloneForm.title = r.title || '';
      this.cloneForm.industry = r.industry || 'otro';
      this.cloneForm.funnel_stage = r.funnel_stage || 'tofu';
      this.cloneForm.source_url = r.source_url || '';
      this.cloneForm.image_url = r.image_url || '';
      this.cloneForm.image_data_url = '';
      this.cloneForm.ad_copy = r.ad_copy || '';
      this.cloneForm.analysis = r.analysis || null;
      this.cloneForm.error = '';
      this.$nextTick(() => document.getElementById('cc-cloner-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    },
    async removeAdReference(r) {
      if (!r || !this.canManage) return;
      try {
        await api().deleteAdReference(app().tenant.id, r.id);
        this.adRefs = this.adRefs.filter(x => x.id !== r.id);
        if (this.selectedRefId === r.id) this.selectedRefId = null;
        emitChange('ad_reference', 'content');
        app().toast('success', 'Referencia eliminada', r.title);
      } catch (e) { app().toast('error', 'No se pudo eliminar', this.msg(e)); }
    },
    async runCloneAd() {
      if (this.cloneForm.cloning || !this.ideaCid) return;
      if (!this.selectedRefId && !this.cloneForm.image_data_url && !this.cloneForm.image_url && !String(this.cloneForm.ad_copy || '').trim()) {
        this.cloneForm.error = 'Elegí un anuncio de la biblioteca o subí uno arriba para clonar.'; return;
      }
      this.cloneForm.cloning = true; this.cloneForm.error = '';
      try {
        const fmt = this.cloneForm.target_format || 'ad';
        const res = await api().cloneAd(app().tenant.id, {
          client_id: this.ideaCid,
          reference_id: this.selectedRefId || null,
          brand_name: this.cloneForm.brand_name || null,
          title: this.cloneForm.title ? `Clon (${CLONE_FORMAT_LABEL[fmt] || 'Anuncio'}) · ${this.cloneForm.title}` : null,
          industry: this.cloneForm.industry,
          funnel_stage: this.cloneForm.funnel_stage,
          target_format: fmt,
          image_data_url: this.cloneForm.image_data_url || null,
          image_url: this.cloneForm.image_url || null,
          ad_copy: this.cloneForm.ad_copy || null,
          analysis: this.cloneForm.analysis || null,
          product_id: this.cloneForm.product_id || null,
          audience_id: this.cloneForm.audience_id || null,
          aspect_ratio: this.cloneForm.aspect_ratio || (fmt === 'story' ? '9:16' : '4:5'),
          break_brand_aesthetic: Boolean(this.cloneForm.break_brand_aesthetic),
          asset_ids: [...this.cloneForm.asset_ids],
        });
        if (res.pack) {
          this.packs = [res.pack, ...this.packs.filter(x => x.id !== res.pack.id)];
          this.activeClonePackId = res.pack.id;
          emitChange('creative_pack', 'content');
          const lbl = CLONE_FORMAT_LABEL[fmt] || 'Anuncio';
          app().toast('success', `Adaptación generada (${lbl})`, 'Revisá las piezas adaptadas, generá sus imágenes IA o mandalas al calendario.');
        }
      } catch (e) { this.cloneForm.error = this.msg(e); }
      this.cloneForm.cloning = false;
    },
    async sendCloneToCalendar(itemIndex = null) {
      const pack = this.activeClonePack;
      if (!pack || this.sendBusy || !this.canManage) return;
      await this.sendPackToCalendar(itemIndex, pack);
    },
    // ---- Fase 4: Publicación directa en redes y Meta Ads
    get metaAccounts() { return this.pub.accounts.filter(a => a.connection_id === this.pub.connection_id); },
    get metaDestination() {
      const p = this.pub;
      if (p.loading || p.targetsLoading || !p.connection_id || p.targetsError) return null;
      return p.target === 'facebook_post' ? p.pages.find(x => x.id === p.page_id)
        : p.igAccounts.find(x => x.id === p.ig_user_id);
    },
    get pendingMetaItem() {
      return this.pub.content_item_id && this.pub.jobs.some(j => j.content_item_id === this.pub.content_item_id
        && j.target !== 'meta_ad_campaign' && ['sending', 'uncertain'].includes(j.status));
    },
    get metaSocialBlocked() {
      return !!this.pub.content_item_id && (!['approved', 'scheduled'].includes(this.pub.item_status) || this.pendingMetaItem);
    },
    async refreshMetaHistory() {
      const pub = this.pub;
      pub.loading = true; pub.error = '';
      try {
        pub.jobs = (await api().metaPublishContext(app().tenant.id, pub.client_id)).jobs || [];
        if (pub.content_item_id && pub.jobs.some(j => j.status === 'published' && j.target !== 'meta_ad_campaign' && j.content_item_id === pub.content_item_id)) {
          await this.refresh(true);
          const item = this.items.find(i => i.id === pub.content_item_id);
          if (item && pub === this.pub) this.syncPublishedItem(item);
        }
      } catch (e) { pub.error = this.msg(e); }
      finally { pub.loading = false; }
    },
    syncPublishedItem(item) {
      const i = this.items.findIndex(x => x.id === item.id);
      if (i >= 0) this.items[i] = item;
      if (this.pub.content_item_id === item.id) this.pub.item_status = item.status;
      if (this.draft?.id === item.id) {
        if (!this.dirty) { this.original = this.toDraft(item); this.draft = this.toDraft(item); }
        else {
          const fields = { status: item.status, published_url: item.published_url || '', published_at: item.published_at };
          Object.assign(this.draft, fields); Object.assign(this.original, fields);
        }
      }
      this.updateCount();
      emitChange('content_item', 'content');
    },
    applyMetaResult(res) {
      const job = res?.job;
      if (!job?.id || job.client_id !== this.pub.client_id) throw new Error('Actualizá el historial para comprobar el resultado.');
      this.pub.jobs = [job, ...this.pub.jobs.filter(j => j.id !== job.id)];
      if (res.item?.id) this.syncPublishedItem(res.item);
      if (!['published', 'paused'].includes(job.status)) {
        this.pub.error = job.error || 'Envío en curso. Actualizá el historial y revisá Meta antes de volver a publicar.';
        return;
      }
      const campaign = job.target === 'meta_ad_campaign';
      app().toast('success', res.repeated ? 'Envío ya registrado' : campaign ? 'Campaña registrada en Meta Ads' : 'Publicado en Meta',
        job.error || (res.repeated ? 'Se recuperó el comprobante sin volver a enviar.' : job.status === 'paused' ? 'Quedó en pausa para revisión.' : 'Envío confirmado.'));
    },
    async reconcileMeta(job, outcome, id, confirmed) {
      const pub = this.pub;
      if (demo || !confirmed || pub.busy || job.client_id !== pub.client_id) return;
      pub.busy = true; pub.error = '';
      try {
        const result = await api().reconcilePublish(app().tenant.id, { client_id: pub.client_id, job_id: job.id, outcome, external_id: id, confirmed });
        if (pub === this.pub) this.applyMetaResult(result);
      } catch (e) { pub.error = this.msg(e); }
      finally { pub.busy = false; }
    },
    changeMetaConnection(id) {
      Object.assign(this.pub, { connection_id: id, error: '', ad_account_id: '' });
      if (demo) this.pub.ad_account_id = this.metaAccounts[0]?.external_id || '';
      return this.loadMetaTargets();
    },
    async loadMetaTargets() {
      const pub = this.pub, connection = pub.connection_id;
      const request = pub.targetsRequest = (pub.targetsRequest || 0) + 1;
      Object.assign(pub, { pages: [], igAccounts: [], page_id: '', ig_user_id: '',
        targetsLoading: !!connection, targetsError: '', campaignsEnabled: demo });
      if (!connection) return;
      try {
        const res = await api().listMetaTargets(app().tenant.id, { connection_id: connection, client_id: pub.client_id });
        if (request !== pub.targetsRequest) return;
        pub.pages = res.pages || [];
        pub.igAccounts = res.ig_accounts || [];
        pub.campaignsEnabled = demo || res.campaigns_enabled === true;
        if (demo) {
          pub.page_id = pub.pages[0]?.id || '';
          pub.ig_user_id = pub.igAccounts[0]?.id || '';
        }
      } catch (e) {
        if (request === pub.targetsRequest) pub.targetsError = this.msg(e);
      } finally {
        if (request === pub.targetsRequest) pub.targetsLoading = false;
      }
    },
    async openPublishModal({ client_id, content_item_id = null, item_status = '', title = '', copy = '', channel = 'instagram', format = 'post', asset_url = '', asset_urls = [], tab = null } = {}) {
      if (!this.canManage) return;
      const cid = client_id || this.draft?.client_id || this.ideaCid;
      if (!cid) return;
      const target = channel === 'facebook' ? 'facebook_post'
        : format === 'reel' ? 'instagram_reel'
        : format === 'carousel' ? 'instagram_carousel'
        : format === 'story' ? 'instagram_story'
        : 'instagram_post';
      const defaultTab = tab || (channel === 'ads' || format === 'ad' ? 'campaign' : 'social');
      const normalizedUrls = normalizeAssetUrls(asset_urls, asset_url).slice(0, 10);
      this.pub = {
        tab: defaultTab, client_id: cid, content_item_id, item_status, connection_id: '', target,
        caption: copy || title || '', media_url: asset_url || normalizedUrls[0] || '', media_urls: normalizedUrls,
        page_id: '', ig_user_id: '', pages: [], igAccounts: [], targetsLoading: false, targetsError: '', campaignsEnabled: demo,
        ad_account_id: '', campaign_name: title || `Campaña · ${this.clientName(cid)}`, objective: 'OUTCOME_LEADS',
        daily_budget: '15', currency: 'USD', destination_url: '', cta: 'LEARN_MORE', initial_status: 'PAUSED',
        busy: false, loading: true, error: '', connections: [], accounts: [], jobs: [],
      };
      this.$refs.publishModal?.showModal();
      const pub = this.pub;
      try {
        const res = await api().metaPublishContext(app().tenant.id, cid);
        if (this.pub !== pub) return;
        this.pub.connections = res.connections || [];
        this.pub.accounts = res.accounts || [];
        this.pub.jobs = res.jobs || [];
        if (demo || pub.connections.length === 1) await this.changeMetaConnection(pub.connections[0]?.id || '');
      } catch (e) { pub.error = this.msg(e); }
      pub.loading = false;
    },
    async runPublishSocial() {
      if (this.pub.busy || !this.pub.client_id || this.metaSocialBlocked) return;
      const destination = this.metaDestination;
      if (!destination) return;
      const facebook = this.pub.target === 'facebook_post';
      const mediaList = this.pub.target === 'instagram_carousel' && (this.pub.media_urls || []).length >= 2
        ? normalizeAssetUrls(this.pub.media_urls, this.pub.media_url).slice(0, 10)
        : [];
      const payload = {
        client_id: this.pub.client_id,
        content_item_id: this.pub.content_item_id || null,
        connection_id: this.pub.connection_id || null,
        target: this.pub.target,
        caption: String(this.pub.caption || '').trim(),
        media_url: String(this.pub.media_url || mediaList[0] || '').trim() || null,
        ...(mediaList.length ? { media_urls: mediaList } : {}),
        page_id: facebook ? destination.id : destination.page_id || null,
        ig_user_id: facebook ? null : destination.id,
      };
      const err = publishSocialError(payload);
      if (err) { this.pub.error = err; return; }
      const pub = this.pub;
      pub.busy = true; pub.error = '';
      try {
        const res = await api().publishSocial(app().tenant.id, payload);
        if (pub === this.pub) this.applyMetaResult(res);
      } catch (e) { pub.error = this.msg(e); }
      finally { pub.busy = false; }
    },
    async runCreateMetaCampaign() {
      if (this.pub.busy || this.pub.loading || this.pub.targetsLoading || !this.pub.client_id || !this.pub.campaignsEnabled) return;
      if (!this.metaAccounts.some(a => a.external_id === this.pub.ad_account_id)) {
        this.pub.error = 'Elegí una cuenta publicitaria asignada a este cliente.';
        return;
      }
      const cents = Math.round((Number(String(this.pub.daily_budget || '').replace(',', '.')) || 0) * 100);
      const payload = {
        client_id: this.pub.client_id,
        content_item_id: this.pub.content_item_id || null,
        connection_id: this.pub.connection_id || null,
        ad_account_id: this.pub.ad_account_id,
        campaign_name: String(this.pub.campaign_name || '').trim(),
        objective: this.pub.objective,
        daily_budget_cents: cents,
        currency: this.pub.currency || 'USD',
        destination_url: String(this.pub.destination_url || '').trim() || null,
        cta: this.pub.cta || 'LEARN_MORE',
        initial_status: this.pub.initial_status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED',
      };
      const err = metaCampaignError(payload);
      if (err) { this.pub.error = err; return; }
      const pub = this.pub;
      pub.busy = true; pub.error = '';
      try {
        const res = await api().createMetaCampaign(app().tenant.id, payload);
        if (pub === this.pub) this.applyMetaResult(res);
      } catch (e) { pub.error = this.msg(e); }
      finally { pub.busy = false; }
    },

    // ---- atajos y búsqueda global
    onKey(e) {
      if (app().page !== 'content') return;
      if (this.$refs.visLightbox?.open && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        if (!['INPUT', 'TEXTAREA'].includes(e.target?.tagName || '')) {
          e.preventDefault();
          this.stepLightbox(e.key === 'ArrowLeft' ? -1 : 1);
          return;
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && this.mode === 'ideas' && this.canManage) {
        const pk = this.ideaTab === 'visual' ? this.activePack : this.ideaTab === 'cloner' ? this.activeClonePack : null;
        if (pk && this.isPackDirty(pk)) { e.preventDefault(); this.savePackEdits(pk); return; }
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.$refs.drawer.open) { e.preventDefault(); if (this.dirty && this.canManage && !this.busy) this.saveDraft(); return; }
      if (shortcutBlocked(e)) return;
      const k = e.key.toLowerCase();
      if (e.key === '/') { e.preventDefault(); this.$refs.search.focus(); }
      else if (k === 'c' && this.canManage) { e.preventDefault(); this.openCreate(); }
      else if (k === 'v') this.setMode(MODES[(MODES.indexOf(this.mode) + 1) % MODES.length]);
      else if (k === 't' && ['calendar', 'week'].includes(this.mode)) this.goToday();
      else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && ['calendar', 'week'].includes(this.mode)) { e.preventDefault(); this.shiftPeriod(e.key === 'ArrowLeft' ? -1 : 1); }
    },
    search(q) {
      if (!this.loaded && app().view === 'app' && app().has(VIEW)) { this.load(); return []; }
      const list = q ? this.items.filter(c => (c.title + ' ' + this.clientName(c.client_id) + ' ' + this.channelLabel(c.channel)).toLowerCase().includes(q))
                     : this.items.filter(c => c.assigned_to === this.me?.id && needsAction(c, this.today));
      return list.sort(cmpItems).map(c => ({ label: c.title, sub: [this.clientName(c.client_id), this.channelLabel(c.channel), this.statusLabel(c.status), c.publish_on ? this.fmtShort(c.publish_on) : ''].filter(Boolean).join(' · '),
        icon: 'calendar-check', run: () => this.openItem(c.id) }));
    },
    commands() {
      if (!app().has(VIEW)) return [];
      const go = fn => async () => { if (await app().go('content')) fn(); };
      return [
        this.canManage && { label: 'Nuevo contenido', icon: 'plus', key: 'C', run: () => this.openCreate() },
        this.canManage && { label: 'Link de aprobación de contenidos', icon: 'share', run: () => this.openShare() },
        ...MODES.map(m => ({ label: 'Ver contenidos como ' + MODE_LABEL[m], icon: { calendar: 'calendar', week: 'layout', board: 'board', list: 'list', ideas: 'sparkles' }[m], run: go(() => this.setMode(m)) })),
        { label: 'Contenidos esperando al cliente', icon: 'calendar-check', run: go(() => { this.clearFilters(); this.filters.quick = 'waiting'; }) },
        { label: 'Contenidos con cambios pedidos', icon: 'message', run: go(() => { this.clearFilters(); this.filters.quick = 'changes'; }) },
      ].filter(Boolean);
    },
  };
}

register({
  id: 'content', component: contentPage,
  search: q => instanceOf('content')?.search(q) || [],
  commands: () => instanceOf('content')?.commands() || [],
});
