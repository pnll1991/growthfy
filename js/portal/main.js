// Portal público del cliente (portal.html): propuesta, aprobación de contenidos o portal completo según el link (#t=<token>).
// Real: RPC portal_get / portal_act con la clave pública (anon), sin sesión. Demo (?demo): js/portal/demo.js sobre la base en memoria.
import { tokenFromHash } from '../data/share.js';
import * as A from '../data/agency.js';
import { inkOn, lines } from '../data/strategy.js';
import { brandMark, whatsappUrl, clientLineText } from '../data/brand.js';
import { esc } from '../data/text.js';
import { serviceDetails, taxBreakdown } from '../data/proposals.js';
import { simpleMarkdown, groupContent, kpiByChannel, nameKey, safeUrl, portalAssetUrls, isPortalImageUrl, GENERIC_ERROR, MAX_NAME, MAX_COMMENT } from './model.js';
import { startMotion } from '../motion.js';
import { startScrollFade } from '../scroll-fade.js';
import { loadAlpine } from '../alpine.js';

const cfg = window.APP_CONFIG || {};
const demo = new URLSearchParams(location.search).has('demo');
const configured = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY);
const SUPABASE_UMD = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/dist/umd/supabase.js';
const SUPABASE_SRI = 'sha384-TcHRA3zBbn+Lexh5n+Oil4guNPOS3rjNDpGRAN46u/s/mB2IZ50ceC6TYDU2yvgK';   // mismo hash que index.html y admin.html: cambia junto con la versión
const loadScript = (src, integrity) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; if (integrity) Object.assign(s, { integrity, crossOrigin: 'anonymous', referrerPolicy: 'no-referrer' }); s.onload = res; s.onerror = () => rej(new Error('No se pudo cargar ' + src)); document.head.appendChild(s); });

// supabase-js solo si hay backend configurado (y antes de core.js, que crea su cliente al importarse)
if (!demo && configured && !window.supabase) await loadScript(SUPABASE_UMD, SUPABASE_SRI).catch(() => {});
const { helpers, LABELS } = await import('../core.js');
const demoApi = demo ? await import('./demo.js') : null;

const NETWORK = 'No pudimos conectarnos. Revisá tu conexión y volvé a intentar.';
let client = null;
const rpc = async (fn, args) => {
  if (!client) {
    if (!configured || !window.supabase) throw new Error('Este portal todavía no está disponible. Avisale a la agencia.');
    // Cliente propio, sin sesión: el portal siempre llama como anon aunque en este navegador haya alguien de la agencia logueado.
    client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'gf-portal' } });
  }
  const { data, error } = await client.rpc(fn, args);
  if (error) { const e = new Error(error.message || GENERIC_ERROR); e.code = error.code; throw e; }
  return data;
};
const api = {
  get: token => (demo ? demoApi.demoPortalGet(token) : rpc('portal_get', { p_token: token })),
  act: (token, action, payload) => (demo ? demoApi.demoPortalAct(token, action, payload) : rpc('portal_act', { p_token: token, p_action: action, p_payload: payload })),
};
const friendly = e => { const m = e?.message || String(e); return /fetch|network|Failed to load/i.test(m) ? NETWORK : m; };
const store = { get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
const KPI_HINT = { ctr_pct: 'CTR (porcentaje de clics): de cada 100 veces que se mostró el anuncio, cuántas personas hicieron clic.', cpc_cents: 'CPC (costo por clic): lo que costó cada clic.',
  cpl_cents: 'CPL (costo por lead): lo que costó cada persona que dejó sus datos para que la contacten.', cpa_cents: 'CPA (costo por conversión): lo que costó cada venta o acción buscada.',
  roas: 'ROAS (retorno de la inversión publicitaria): por cada $ 1 invertido, cuánto volvió en ventas.', sessions: 'Sesiones: visitas al sitio web.', leads: 'Leads: personas interesadas que dejaron sus datos.', conversions: 'Conversiones: ventas o acciones buscadas (por ejemplo, una reserva).' };
const STATUS_TEXT = { client_review: 'Para revisar', changes_requested: 'Pediste cambios', approved: 'Aprobada', scheduled: 'Programada', published: 'Publicada' };
const STATUS_CHIP = { client_review: 'warn', changes_requested: 'accent', approved: 'ok', scheduled: 'ok', published: 'ok' };
const INVOICE_CHIP = { issued: 'warn', partial: 'accent', overdue: 'bad', paid: 'ok' };   // «Pendiente» pide acción: no va en el chip neutro de los tipos (Mensual / Proyecto)
const INVOICE_LABEL = { issued: 'Pendiente', partial: 'Pago parcial', overdue: 'Vencida', paid: 'Pagada' };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const sym = cur => { try { return new Intl.NumberFormat(cfg.LOCALE || 'es-AR', { style: 'currency', currency: cur }).formatToParts(0).find(p => p.type === 'currency')?.value || cur; } catch { return cur || ''; } };
const focusSoon = (fn, ms = 30) => setTimeout(fn, ms);
const byId = id => document.getElementById(id);

function portalPage() {
  return {
    ...helpers, LABELS,
    status: 'loading', fatal: '', fatalNetwork: false, data: null, token: '', gen: 0,
    signer: '', toastText: '', toastTimer: null, logoFailed: false, activeSec: '', held: {},
    invView: null, invTrigger: null, invScroll: 0,
    accept: { name: '', email: '', ok: false, err: {}, error: '', busy: false },
    changes: { name: '', comment: '', err: {}, error: '', busy: false },
    reject: { reason: '', error: '', busy: false },
    justAccepted: false, justRejected: false, justChanged: false,
    sApprove: { name: '', err: {}, error: '', busy: false }, sComment: { name: '', text: '', err: {}, error: '', busy: false },
    pLightbox: { open: false, title: '', isStory: false, slides: [], idx: 0 },

    init() {
      window.addEventListener('hashchange', () => this.load());
      window.addEventListener('scroll', () => { if (this.scrollTick) return; this.scrollTick = requestAnimationFrame(() => { this.scrollTick = 0; this.trackSection(); }); }, { passive: true });
      window.addEventListener('resize', () => this.measureHeader());
      window.addEventListener('keydown', e => {
        if (this.$refs.pLightboxDlg?.open && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          e.preventDefault();
          this.stepPortalLightbox(e.key === 'ArrowLeft' ? -1 : 1);
        }
      });
      this.load();
    },
    async load() {
      const gen = ++this.gen; this.token = tokenFromHash(); this.signer = store.get(nameKey(this.token));
      if (!this.token) { this.status = 'error'; this.fatal = GENERIC_ERROR; this.fatalNetwork = false; document.title = 'Link no disponible'; return; }
      if (!this.data) this.status = 'loading';
      try {
        const d = await api.get(this.token);
        if (gen !== this.gen) return;
        this.data = d; this.status = 'ready'; this.fatal = ''; this.fatalNetwork = false; this.logoFailed = false;
        document.title = this.pageTitle;
        this.$nextTick(() => { this.measureHeader(); this.trackSection(); });
      } catch (e) {
        if (gen === this.gen) { this.status = 'error'; this.fatal = friendly(e); this.fatalNetwork = this.fatal === NETWORK; this.data = null; document.title = 'Link no disponible'; }
      }
    },
    async act(action, payload) { const d = await api.act(this.token, action, payload); this.data = d; return d; },
    toast(t) { this.toastText = t; clearTimeout(this.toastTimer); this.toastTimer = setTimeout(() => { this.toastText = ''; }, 4500); },
    /** Cierra un diálogo y, cuando terminó de cerrarse, hace algo (p. ej. llevar el foco al resultado). */
    closeThen(dlg, fn) { dlg.addEventListener('close', () => requestAnimationFrame(() => fn && fn()), { once: true }); dlg.close(); },
    openDlg(ref, focusId) { this.$refs[ref].showModal(); focusSoon(() => byId(focusId)?.focus()); },
    /** Foco al primer campo con error. */
    firstError(ids) { const id = ids.find(Boolean); if (id) byId(id)?.focus(); },
    printDoc() { window.print(); },

    // ---- marca y contacto
    get kind() { return this.data?.kind; },
    get agency() { return this.data?.agency || {}; },
    get mark() { return brandMark(this.agency); },
    get showLogo() { return this.mark.kind === 'logo' && !this.logoFailed; },
    get markStyle() { return 'background:hsl(' + this.mark.hue + ' 45% 32%)'; },
    get clientName() { return this.data?.client?.name || ''; },
    get docContext() {
      if (this.kind === 'proposal' && this.p) return 'la propuesta N.º ' + this.p.number + ' «' + this.p.title + '»';
      if (this.kind === 'content') return 'los contenidos para aprobar';
      return 'mi portal de cliente';
    },
    /** Vías de contacto con la agencia: [{ key, href, label, icon, ext }]. `what` = de qué se trata (para el mensaje armado). */
    contactLinks(what) {
      const a = this.agency, out = [], ctx = what || this.docContext;
      const hi = (this.clientName ? 'Hola, soy ' + this.clientName + '. ' : 'Hola. ') + 'Te escribo por ' + ctx + '.';
      const wa = whatsappUrl(a.contact_whatsapp, hi);
      if (wa) out.push({ key: 'wa', href: wa, label: 'WhatsApp', icon: 'message', ext: true });
      if (a.contact_email && EMAIL_RE.test(a.contact_email)) out.push({ key: 'mail', href: 'mailto:' + a.contact_email + '?subject=' + encodeURIComponent(ctx.charAt(0).toUpperCase() + ctx.slice(1)), label: a.contact_email, icon: 'mail', ext: false });
      const tel = String(a.contact_phone || '').replace(/[^\d+]/g, '');
      if (tel.length >= 6) out.push({ key: 'tel', href: 'tel:' + tel, label: a.contact_phone, icon: 'phone', ext: false });
      const web = safeUrl(a.website);
      if (web) out.push({ key: 'web', href: web, label: web.replace(/^https:\/\/(www\.)?/, '').replace(/\/$/, ''), icon: 'globe', ext: true });
      return out;
    },
    get contactMain() { const l = this.contactLinks(); return l.find(c => c.key !== 'web') || null; },
    get footerLine() {
      const a = this.agency, legal = a.legal_name ? a.legal_name + (a.cuit ? ' · CUIT ' + String(a.cuit).replace(/^(\d{2})(\d{8})(\d)$/, '$1-$2-$3') : '') : '';
      return [a.document_footer && legal && a.document_footer.includes(a.legal_name) ? '' : legal, a.document_footer].filter(Boolean);
    },

    // ---- textos generales
    get today() { try { return new Intl.DateTimeFormat('en-CA', { timeZone: cfg.TIMEZONE || 'America/Argentina/Buenos_Aires' }).format(new Date()); } catch { return new Date().toISOString().slice(0, 10); } },
    get subtitle() {
      if (this.kind === 'proposal') return this.clientName ? 'Propuesta para ' + this.clientName : 'Propuesta';
      if (this.kind === 'content') return 'Aprobación de contenidos' + (this.clientName ? ' · ' + this.clientName : '');
      return 'Portal de ' + this.clientName;
    },
    get pageTitle() { return [this.kind === 'proposal' ? this.data.proposal?.title : this.subtitle, this.agency.name].filter(Boolean).join(' · '); },
    get greeting() { const n = String(this.signer || '').trim().split(/\s+/)[0]; return n ? 'Hola, ' + n : this.clientName || 'Tu portal'; },
    money(c, cur) {
      if (c == null) return '—';
      const n = Number(c) || 0, d = n % 100 === 0 ? 0 : 2;
      try { return new Intl.NumberFormat(cfg.LOCALE || 'es-AR', { style: 'currency', currency: cur || 'ARS', minimumFractionDigits: d, maximumFractionDigits: d }).format(n / 100); }
      catch { return (n / 100).toFixed(d) + ' ' + (cur || ''); }
    },
    /** Igual que money() pero con el símbolo de moneda más chico y en gris (V9: `.cur`). Para x-html: todo va escapado. */
    moneyHtml(c, cur) {
      if (c == null) return '—';
      const n = Number(c) || 0, d = n % 100 === 0 ? 0 : 2;
      try {
        const parts = new Intl.NumberFormat(cfg.LOCALE || 'es-AR', { style: 'currency', currency: cur || 'ARS', minimumFractionDigits: d, maximumFractionDigits: d }).formatToParts(n / 100);
        return parts.map(p => p.type === 'currency' ? '<span class="cur">' + esc(p.value) + '</span>' : esc(p.value)).join('');
      } catch { return esc(this.money(c, cur)); }
    },
    /** Siempre con 2 decimales (columnas de costo: «$ 95,00» junto a «$ 95,01»). */
    moneyFixed(c, cur) {
      if (c == null) return '—';
      try { return new Intl.NumberFormat(cfg.LOCALE || 'es-AR', { style: 'currency', currency: cur || 'ARS', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format((Number(c) || 0) / 100); }
      catch { return ((Number(c) || 0) / 100).toFixed(2) + ' ' + (cur || ''); }
    },
    lineText: clientLineText,
    kindText(pr) { return pr.kind === 'retainer' ? 'Mensual' : 'Proyecto'; },
    hours(min) { return this.hoursText(min, 1); },
    md(t) { return simpleMarkdown(t); },
    when(ts) {
      if (!ts) return '';
      try { return new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: cfg.TIMEZONE }).format(new Date(ts)).replace(/\./g, ''); }
      catch { return String(ts).slice(0, 16); }
    },
    /** «4 de noviembre de 2026 a las 15:32 h» */
    fullWhen(ts) {
      if (!ts) return '';
      try { return this.fmtLong(this.dayIn(ts)) + ' a las ' + new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: cfg.TIMEZONE }).format(new Date(ts)) + ' h'; }
      catch { return String(ts).slice(0, 16); }
    },
    weekday(d) { try { const s = new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { weekday: 'long', timeZone: 'UTC' }).format(A.dayNum(d) * 864e5); return s.charAt(0).toUpperCase() + s.slice(1); } catch { return ''; } },

    // ---- navegación por secciones
    measureHeader() {
      const h = document.querySelector('.pt-top'); if (!h) return;
      document.documentElement.style.setProperty('--pt-top', h.offsetHeight + 'px');
      if (!this.ro && window.ResizeObserver) { this.ro = new ResizeObserver(() => document.documentElement.style.setProperty('--pt-top', h.offsetHeight + 'px')); this.ro.observe(h); }
    },
    get sectionIds() {
      return this.kind === 'portal' ? ['s-responder', 's-proyectos', 's-facturas', 's-contenidos', 's-resultados', ...(this.strategy ? ['s-estrategia'] : [])] : [];
    },
    trackSection() {
      if (this.kind !== 'portal' || this.invView) return;
      const top = (parseInt(getComputedStyle(document.documentElement).getPropertyValue('--pt-top')) || 80) + 40;
      let cur = '';
      for (const id of this.sectionIds) { const el = byId(id); if (el && el.getBoundingClientRect().top <= top) cur = id; }
      this.activeSec = cur;
    },
    goto(id) {
      const el = byId(id); if (!el) return;
      el.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
      this.activeSec = id; const h = el.querySelector('h2'); if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
    },

    // ---- propuesta
    get p() { return this.data?.proposal || null; },
    get pOpen() { return ['sent', 'viewed'].includes(this.p?.status) && !this.p?.superseded; },
    get pSuperseded() { return !!this.p?.superseded && !['accepted', 'rejected'].includes(this.p?.status); },
    get pChanged() { return this.pOpen && !!this.p?.changes_requested_at; },
    get validityText() {
      const p = this.p; if (!p?.valid_until) return '';
      if (p.status === 'expired') return 'Venció el ' + this.fmtLong(p.valid_until) + '.';
      if (!this.pOpen) return '';
      const days = A.dayNum(p.valid_until) - A.dayNum(this.today);
      return 'Válida hasta el ' + this.fmtLong(p.valid_until) + (days === 0 ? ' (vence hoy)' : days === 1 ? ' (vence mañana)' : days > 0 && days <= 5 ? ` (quedan ${days} días)` : '');
    },
    get taxPct() { return Number(this.p?.tax_pct) || 0; },
    /** Mismas cuentas que el PDF (js/data/proposals.js → taxBreakdown). */
    get tb() { const p = this.p || {}; return taxBreakdown({ monthly_cents: p.monthly_cents, one_off_cents: p.one_off_cents }, p.tax_pct); },
    partsText(key) {
      const p = this.p, t = this.tb, parts = [];
      if (t.monthly.net) parts.push(this.money(t.monthly[key], p.currency) + '/mes');
      if (t.one_off.net) parts.push(this.money(t.one_off[key], p.currency) + ' por única vez');
      return parts.join(' + ') || this.money(0, p.currency);
    },
    /** Lo que el cliente va a pagar: con IVA si hay alícuota; si no, el neto. */
    get totalsText() { return this.p ? this.partsText(this.tb.mode === 'added' ? 'total' : 'net') : ''; },
    get netText() { return this.p ? this.partsText('net') : ''; },
    get acceptAmount() { return this.totalsText + (this.tb.mode === 'added' ? ', con IVA (' + this.num(this.tb.pct, 2) + ' %)' : ', sin IVA (se suma al facturar si corresponde)'); },
    get totalParts() { const t = this.tb; return [{ k: 'monthly', title: 'Total mensual', sfx: '/mes', v: t.monthly }, { k: 'one_off', title: 'Total por única vez', sfx: '', v: t.one_off }].filter(x => x.v.net > 0); },
    itemPrice(i) { return this.money(i.amount_cents, this.p.currency) + (i.kind === 'retainer' ? '/mes' : ''); },
    itemMeta(i) {
      const out = [];
      if (Number(i.quantity) !== 1) out.push(this.num(i.quantity, 2) + ' × ' + this.money(i.unit_cents, this.p.currency));
      return [...out, ...serviceDetails(i)];
    },
    get monthlyItems() { return (this.p?.items || []).filter(i => i.kind === 'retainer'); },
    get oneOffItems() { return (this.p?.items || []).filter(i => i.kind !== 'retainer'); },
    get firstName() { return String(this.p?.accepted_by_name || this.accept.name || '').trim().split(/\s+/)[0] || ''; },

    openAccept() { Object.assign(this.accept, { name: this.accept.name || this.signer, err: {}, error: '', busy: false }); this.openDlg('acceptDlg', this.accept.name ? 'pa-email' : 'pa-name'); },
    async submitAccept() {
      const a = this.accept; if (a.busy) return; a.error = '';
      const name = a.name.trim(), email = a.email.trim(), err = {};
      if (!name) err.name = 'Escribí tu nombre.'; else if (name.length > MAX_NAME) err.name = `El nombre puede tener hasta ${MAX_NAME} caracteres.`;
      if (!EMAIL_RE.test(email)) err.email = 'Revisá el email: tiene que ser como nombre@empresa.com.';
      if (!a.ok) err.ok = 'Para aceptar, marcá que leíste las condiciones.';
      a.err = err;
      if (Object.keys(err).length) return this.firstError([err.name && 'pa-name', err.email && 'pa-email', err.ok && 'pa-ok']);
      a.busy = true;
      try {
        await this.act('proposal_accept', { name, email });
        this.rememberName(name); this.justAccepted = true;
        this.closeThen(this.$refs.acceptDlg, () => { byId('p-thanks')?.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'smooth' }); });
      } catch (e) { a.error = friendly(e); if (e.code === 'P0002') this.load(); }
      a.busy = false;
    },
    openChanges() { Object.assign(this.changes, { name: this.changes.name || this.signer, err: {}, error: '', busy: false }); this.openDlg('changesDlg', 'pc-comment'); },
    async submitChanges() {
      const c = this.changes; if (c.busy) return; c.error = '';
      const name = c.name.trim(), comment = c.comment.trim(), err = {};
      if (name.length > MAX_NAME) err.name = `El nombre puede tener hasta ${MAX_NAME} caracteres.`;
      if (comment.length < 3) err.comment = 'Contanos qué cambiarías (al menos 3 letras).'; else if (comment.length > MAX_COMMENT) err.comment = `El comentario puede tener hasta ${MAX_COMMENT} caracteres.`;
      c.err = err;
      if (Object.keys(err).length) return this.firstError([err.comment && 'pc-comment', err.name && 'pc-name']);
      c.busy = true;
      try {
        await this.act('proposal_changes', { ...(name ? { name } : {}), comment });
        if (name) this.rememberName(name);
        c.comment = ''; this.justChanged = true;
        this.closeThen(this.$refs.changesDlg, () => { byId('p-changed')?.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'smooth' }); });
      } catch (e) { c.error = friendly(e); if (e.code === 'P0002') this.load(); }
      c.busy = false;
    },
    openReject() { Object.assign(this.reject, { error: '', busy: false }); this.openDlg('rejectDlg', 'pr-reason'); },
    async submitReject() {
      const r = this.reject; if (r.busy) return; r.error = ''; r.busy = true;
      try {
        await this.act('proposal_reject', { reason: r.reason.trim() || null }); this.justRejected = true;
        this.closeThen(this.$refs.rejectDlg, () => { byId('p-rejected')?.focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: 'smooth' }); });
      } catch (e) { r.error = friendly(e); if (e.code === 'P0002') this.load(); }
      r.busy = false;
    },

    // ---- contenidos
    get groups() { return groupContent(this.data?.content || []); },
    /** Piezas por revisar; la que se acaba de responder queda un momento en su lugar con su estado nuevo. */
    get reviewShown() { return (this.data?.content || []).filter(i => i.status === 'client_review' || this.held[i.id]); },
    get lateSections() {
      const g = this.groups, free = l => l.filter(i => !this.held[i.id]);
      return [
        ...(this.kind === 'content' ? [{ k: 'review', t: 'Para revisar', list: this.reviewShown }] : []),
        { k: 'waiting', t: 'Esperando a la agencia', hint: 'Ya pediste cambios: el equipo está trabajando en ellos y te avisa cuando estén listos.', list: free(g.waiting) },
        { k: 'done', t: 'Aprobadas y publicadas', list: free(g.done) },
      ];
    },
    get pendingCount() { return this.groups.review.length + (this.strategy?.status === 'in_review' ? 1 : 0) + this.overdueInvoices.length; },
    chip(s) { return STATUS_CHIP[s] || ''; },
    statusText(s) { return STATUS_TEXT[s] || LABELS.contentStatus[s] || s; },
    channelText(i) { return [LABELS.contentChannel[i.channel] || i.channel, LABELS.contentFormat[i.format] || i.format].filter(Boolean).join(' · '); },
    publishText(i) { if (!i.publish_on) return 'Sin fecha'; return this.weekday(i.publish_on) + ' ' + this.fmtShort(i.publish_on) + (i.publish_time ? ' · ' + i.publish_time + ' h' : ''); },
    /** Aviso para las piezas por revisar que se publican hoy o en los próximos 2 días. */
    urgentText(i) {
      if (i.status !== 'client_review' || !i.publish_on) return '';
      const d = A.dayNum(i.publish_on) - A.dayNum(this.today);
      if (d < 0) return 'La fecha de publicación ya pasó: aprobala para que el equipo la programe.';
      if (d > 2) return '';
      return (d === 0 ? 'Se publica hoy' : d === 1 ? 'Se publica mañana' : 'Se publica pasado mañana') + (i.publish_time ? ' a las ' + i.publish_time + ' h' : '') + ': aprobala antes para que salga a tiempo.';
    },
    assetLabel(i) { return /\/folders?\//.test(i.asset_url || '') ? 'Abrir carpeta del diseño' : (this.itemImages(i).length ? 'Abrir diseño original' : 'Ver diseño'); },
    itemImages(i) { return portalAssetUrls(i).filter(isPortalImageUrl); },
    openPortalLightbox(item, idx = 0) {
      const imgs = this.itemImages(item);
      if (!imgs.length) return;
      this.pLightbox = {
        open: true,
        title: item.title || 'Diseño',
        isStory: item.format === 'story',
        slides: imgs,
        idx: Math.max(0, Math.min(idx, imgs.length - 1)),
      };
      const dlg = this.$refs.pLightboxDlg;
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
    stepPortalLightbox(delta) {
      const n = (this.pLightbox.slides || []).length;
      if (n <= 1) return;
      this.pLightbox.idx = (this.pLightbox.idx + delta + n) % n;
    },
    commentLabel(c) { return c.kind === 'approval' ? 'aprobó la pieza' : c.kind === 'changes' ? 'pidió cambios' : ''; },
    rememberName(n) { this.signer = n; store.set(nameKey(this.token), n); },
    forgetName() { this.signer = ''; store.set(nameKey(this.token), ''); },
    hold(id) { this.held = { ...this.held, [id]: true }; },
    release(id) { const { [id]: _, ...rest } = this.held; this.held = rest; },
    /** Después de responder una pieza: se la deja 1,5 s con su estado nuevo y el foco pasa a la siguiente por revisar (o al título de la sección). */
    settle(id) {
      setTimeout(() => {
        this.release(id);
        focusSoon(() => { const next = document.querySelector('[data-piece="review"] .pt-piece-title') || byId(this.kind === 'portal' ? 's-responder-h' : 's-contenidos-h'); next?.focus(); }, 60);
      }, 1500);
    },
    /** Acción de contenido optimista: cambia la pieza al instante y después se queda con lo que devuelve la base. */
    async contentAct(item, action, { name, comment } = {}) {
      const before = JSON.stringify(this.data), local = this.data.content.find(x => x.id === item.id), at = new Date().toISOString(), moves = action !== 'content_comment';
      if (moves) this.hold(item.id);
      if (local) {
        if (action === 'content_approve') Object.assign(local, { status: 'approved', approved_at: at, approved_by_name: name });
        if (action === 'content_changes') local.status = 'changes_requested';
        local.comments = [...(local.comments || []), { author: name, from_agency: false, kind: action === 'content_approve' ? 'approval' : action === 'content_changes' ? 'changes' : 'comment', body: comment || null, created_at: at, pending: true }];
      }
      try {
        await this.act(action, { item_id: item.id, name, ...(comment ? { comment } : {}) });
        this.rememberName(name);
        this.toast(action === 'content_approve' ? '¡Listo! Aprobaste «' + item.title + '».' : action === 'content_changes' ? 'Le pasamos tus cambios al equipo.' : 'Comentario enviado.');
        if (moves) this.settle(item.id);
        return '';
      } catch (e) {
        this.data = JSON.parse(before); if (moves) this.release(item.id);
        if (e.code === 'P0002') this.load();
        return friendly(e);
      }
    },

    // ---- portal
    get projects() { return this.data?.projects || []; },
    get invoices() { return this.data?.invoices || []; },
    get overdueInvoices() { return this.invoices.filter(i => i.status === 'overdue'); },
    get openBalance() {
      const m = new Map(); for (const i of this.invoices) if (i.balance_cents) m.set(i.currency, (m.get(i.currency) || 0) + i.balance_cents);
      return [...m].map(([cur, c]) => this.money(c, cur)).join(' + ');
    },
    get openBalanceHtml() {
      const m = new Map(); for (const i of this.invoices) if (i.balance_cents) m.set(i.currency, (m.get(i.currency) || 0) + i.balance_cents);
      return [...m].map(([cur, c]) => this.moneyHtml(c, cur)).join(' + ');
    },
    projPct(p) { return p.available ? Math.min(100, Math.round((p.used / p.available) * 100)) : 0; },
    projPace(p) { const pct = p.available ? (p.used / p.available) * 100 : 0; return pct >= 100 ? 'pace-over' : pct >= 80 ? 'pace-warn' : 'pace-ok'; },
    /** ¿La agencia carga horas? Si no (o si el servidor todavía no lo informa, se asume que sí), el plan se muestra por entregables. */
    get hoursOn() { return this.data?.agency?.hours_enabled !== false; },
    get anyDeliverables() { return this.projects.some(p => p.deliverables); },
    get planIntro() {
      if (!this.projects.length) return '';
      if (this.hoursOn) return this.anyDeliverables ? 'Lo entregado y las horas de trabajo del equipo incluidas en tu plan.' : 'Horas de trabajo del equipo incluidas en tu plan.';
      return this.anyDeliverables ? 'Lo que incluye tu plan y lo que ya te entregamos.' : 'Tus proyectos activos.';
    },
    showHours(p) { return this.hoursOn && (p.available != null || p.used != null); },
    dlPct(p) { return Math.min(100, Math.round(p.deliverables?.pct || 0)); },
    dlText(p) { const d = p.deliverables; return d ? d.done + ' de ' + d.planned + (d.planned === 1 ? ' entregado' : ' entregados') + (p.kind === 'retainer' ? ' este mes' : '') : ''; },
    /** Fila de horas de un plan: la cifra usada manda (tabular), el resto en gris con el % de avance al final; el estado va aparte, a la derecha. */
    projHtml(p) {
      const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const used = '<b class="pt-proj-used">' + esc(this.hours(p.used)) + '</b>';
      if (!p.available) return used + ' <span class="pt-muted">usadas</span>';
      return used + ' <span class="pt-muted">de ' + esc(this.hours(p.available)) + (p.kind === 'retainer' ? ' este mes' : ' del proyecto') + ' · ' + this.projPct(p) + '&nbsp;%</span>';
    },
    get monthName() { try { return new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { month: 'long', timeZone: 'UTC' }).format(A.dayNum(A.periodOf(this.today)) * 864e5); } catch { return ''; } },
    invChip(s) { return INVOICE_CHIP[s] ?? ''; },
    invLabel(s) { return INVOICE_LABEL[s] || s; },
    invTitle(i) { return (i.fiscal_type && i.fiscal_type !== 'none' ? 'Factura ' + i.fiscal_type : 'Comprobante') + (i.fiscal_number ? ' ' + i.fiscal_number : i.number ? ' N.º ' + i.number : ''); },
    invUnpaid(i) { return i && i.status !== 'paid' && i.balance_cents > 0; },
    get payLink() { return safeUrl(this.agency.payment_link); },
    openInvoice(inv, ev) {
      this.invTrigger = ev?.currentTarget || document.activeElement; this.invScroll = window.scrollY; this.invView = inv;
      this.$nextTick(() => { window.scrollTo(0, 0); focusSoon(() => byId('inv-title')?.focus({ preventScroll: true })); });
    },
    closeInvoice() {
      this.invView = null;
      this.$nextTick(() => { window.scrollTo(0, this.invScroll); focusSoon(() => this.invTrigger?.focus({ preventScroll: true })); });
    },
    get kpiGroups() { return kpiByChannel(this.data?.kpis || []); },
    monthShort(per) { try { return new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { month: 'short', timeZone: 'UTC' }).format(A.dayNum(per) * 864e5).replace('.', ''); } catch { return per.slice(0, 7); } },
    /** Métrica del gráfico de un canal: inversión si hay; si no, sesiones (el sitio web); si no, ventas; si no, clics. */
    chartOf(g) {
      const has = k => g.rows.some(r => r[k] != null);
      const key = has('spend_cents') ? 'spend_cents' : has('sessions') ? 'sessions' : has('revenue_cents') ? 'revenue_cents' : 'clicks';
      const label = { spend_cents: 'Inversión por mes', sessions: 'Sesiones por mes', revenue_cents: 'Ventas atribuidas por mes', clicks: 'Clics por mes' }[key];
      const max = Math.max(1, ...g.rows.map(r => Number(r[key]) || 0));
      const fmt = v => key === 'clicks' || key === 'sessions' ? this.compact(v) : this.compact(v / 100, g.currency);
      const last = g.rows[g.rows.length - 1];
      return { label, last: last && last[key] != null ? this.monthShort(last.period) + ': ' + fmt(last[key]) : '', bars: g.rows.map(r => ({ period: r.period, pct: Math.max(r[key] ? 2 : 0, Math.round(((Number(r[key]) || 0) / max) * 100)), text: r[key] == null ? '—' : fmt(r[key]) })) };
    },
    kpiCols(g) {
      const cur = g.currency, fixed = v => (v == null ? '—' : this.moneyFixed(Math.round(v), cur)), whole = v => (v == null ? '—' : this.money(Math.round(v / 100) * 100, cur)), n = v => (v == null ? '—' : this.num(v, 0));
      const cols = [
        { k: 'spend_cents', label: 'Inversión', f: whole }, { k: 'impressions', label: 'Impresiones', f: n }, { k: 'clicks', label: 'Clics', f: n },
        { k: 'ctr_pct', label: 'CTR', f: v => (v == null ? '—' : this.pctText(v, 2)) }, { k: 'cpc_cents', label: 'CPC', f: fixed }, { k: 'sessions', label: 'Sesiones', f: n },
        { k: 'leads', label: 'Leads', f: n }, { k: 'cpl_cents', label: 'CPL', f: fixed }, { k: 'conversions', label: 'Conversiones', f: n }, { k: 'cpa_cents', label: 'CPA', f: fixed },
        { k: 'revenue_cents', label: 'Ventas', f: whole }, { k: 'roas', label: 'ROAS', f: v => (v == null ? '—' : this.num(v, 2) + '×') },
      ];
      return cols.filter(c => g.rows.some(r => r[c.k] != null)).map(c => ({ ...c, hint: KPI_HINT[c.k] || '' }));
    },
    /** Siglas que aparecen en alguna tabla, para la leyenda. */
    get kpiLegend() {
      const seen = new Map(); for (const g of this.kpiGroups) for (const c of this.kpiCols(g)) if (c.hint) seen.set(c.k, c);
      return [...seen.values()];
    },
    /** Formato corto único: «$ 392 mil», «US$ 1,6 mil», «US$ 2,3 M» (a mano, para que no cambie según el idioma del navegador). */
    compact(v, cur) {
      const a = Math.abs(v), pre = cur ? sym(cur) + ' ' : '';
      if (a >= 1e6) return pre + this.num(v / 1e6, 1) + ' M';
      if (a >= 1e3) return pre + this.num(v / 1e3, 1) + ' mil';
      return pre + this.num(v, 0);
    },
    channelName(c) { return LABELS.kpiChannel[c] || c; },

    // ---- estrategia de marca (solo lectura; si está enviada, el cliente la aprueba o comenta)
    get strategy() { return this.data?.strategy || null; },
    get sColors() { return (this.strategy?.brand_colors || []).filter(c => /^#[0-9a-f]{6}$/i.test(c.hex || '')).map(c => ({ ...c, hex: c.hex.toUpperCase(), ink: inkOn(c.hex) })); },
    get sDos() { return lines(this.strategy?.dos); },
    get sDonts() { return lines(this.strategy?.donts); },
    get sPillarTotal() { return (this.strategy?.content_pillars || []).reduce((a, p) => a + (Number(p.share_pct) || 0), 0); },
    get sHasDetails() { const s = this.strategy; return !!s && !!(s.summary || s.objectives || s.audience || s.value_proposition || s.visual_style || s.hashtags || (s.competitors || []).length); },
    sFormats(c) { return (c.formats || []).map(f => LABELS.contentFormat[f] || f).join(', '); },
    sChannel(c) { return LABELS.contentChannel[c] || c; },
    pillarHue(i) { return [155, 262, 40, 300, 200, 85, 10, 230][i % 8]; },
    async copyHex(hex) { try { await navigator.clipboard.writeText(hex); this.toast('Copiaste ' + hex + '.'); } catch { this.toast(hex); } },
    openStrategyApprove() { Object.assign(this.sApprove, { name: this.sApprove.name || this.signer, err: {}, error: '', busy: false }); this.openDlg('sApproveDlg', 'sa-name'); },
    async submitStrategyApprove() {
      const a = this.sApprove; if (a.busy) return; a.error = '';
      const name = a.name.trim(), err = {};
      if (!name) err.name = 'Escribí tu nombre.'; else if (name.length > MAX_NAME) err.name = `El nombre puede tener hasta ${MAX_NAME} caracteres.`;
      a.err = err; if (err.name) return byId('sa-name')?.focus();
      a.busy = true;
      try { await this.act('strategy_approve', { name }); this.rememberName(name); this.closeThen(this.$refs.sApproveDlg, () => byId('s-estrategia-h')?.focus()); this.toast('¡Gracias! Aprobaste la estrategia de marca.'); }
      catch (e) { a.error = friendly(e); if (e.code === 'P0002') this.load(); }
      a.busy = false;
    },
    openStrategyComment() { Object.assign(this.sComment, { name: this.sComment.name || this.signer, err: {}, error: '', busy: false }); this.openDlg('sCommentDlg', this.sComment.name ? 'sc-text' : 'sc-name'); },
    async submitStrategyComment() {
      const c = this.sComment; if (c.busy) return; c.error = '';
      const name = c.name.trim(), comment = c.text.trim(), err = {};
      if (!name) err.name = 'Escribí tu nombre.'; else if (name.length > MAX_NAME) err.name = `El nombre puede tener hasta ${MAX_NAME} caracteres.`;
      if (!comment) err.text = 'Escribí tu comentario.'; else if (comment.length > MAX_COMMENT) err.text = `El comentario puede tener hasta ${MAX_COMMENT} caracteres.`;
      c.err = err; if (Object.keys(err).length) return this.firstError([err.name && 'sc-name', err.text && 'sc-text']);
      c.busy = true;
      try { await this.act('strategy_comment', { name, comment }); this.rememberName(name); c.text = ''; this.closeThen(this.$refs.sCommentDlg); this.toast('Comentario enviado: le llega al equipo.'); }
      catch (e) { c.error = friendly(e); if (e.code === 'P0002') this.load(); }
      c.busy = false;
    },
    MAX_NAME, MAX_COMMENT,
  };
}

/** Tarjeta de una pieza (anidada dentro de portalPage: usa sus métodos). */
function contentCard() {
  return {
    mode: null, text: '', nameDraft: '', err: {}, cardError: '', busy: false, slideIdx: 0,
    syncSlide(track) {
      if (!track || !track.clientWidth) return;
      const idx = Math.round(track.scrollLeft / track.clientWidth);
      if (idx !== this.slideIdx) this.slideIdx = idx;
    },
    goSlide(track, idx) {
      if (!track) return;
      this.slideIdx = idx;
      const target = track.children[idx];
      if (target) track.scrollTo({ left: target.offsetLeft, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    },
    stepSlide(item, delta, track) {
      const imgs = this.itemImages(item);
      if (imgs.length <= 1) return;
      const next = (this.slideIdx + delta + imgs.length) % imgs.length;
      this.goSlide(track, next);
    },
    start(mode) {
      this.mode = mode; this.err = {}; this.cardError = ''; this.nameDraft = this.signer || '';
      focusSoon(() => this.$el.querySelector(!this.signer ? 'input' : mode === 'approve' ? '.pc-confirm' : 'textarea')?.focus());
    },
    cancel() { this.mode = null; this.text = ''; this.err = {}; this.cardError = ''; },
    async send(item) {
      if (this.busy) return;
      const name = (this.signer || this.nameDraft).trim(), comment = this.text.trim(), err = {};
      if (!name) err.name = 'Escribí tu nombre.'; else if (name.length > MAX_NAME) err.name = `El nombre puede tener hasta ${MAX_NAME} caracteres.`;
      if (this.mode !== 'approve') { if (!comment) err.text = this.mode === 'changes' ? 'Contanos qué cambiarías.' : 'Escribí tu comentario.'; else if (comment.length > MAX_COMMENT) err.text = `El comentario puede tener hasta ${MAX_COMMENT} caracteres.`; }
      this.err = err;
      if (Object.keys(err).length) return this.$el.querySelector(err.name ? 'input' : 'textarea')?.focus();
      const action = { approve: 'content_approve', changes: 'content_changes', comment: 'content_comment' }[this.mode];
      this.busy = true; this.cardError = '';
      const prev = this.mode, shown = this.text;
      this.mode = null; this.text = '';   // el comentario ya aparece en el hilo: se cierra el formulario para no verlo dos veces
      const e = await this.contentAct(item, action, { name, comment: prev === 'approve' ? '' : comment });
      this.busy = false;
      if (e) { this.mode = prev; this.text = shown; this.cardError = e; }
    },
  };
}

const Alpine = await loadAlpine();
Alpine.data('portal', portalPage);
Alpine.data('contentCard', contentCard);
Alpine.start();
startScrollFade();
startMotion();
