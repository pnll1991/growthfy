// Pantalla de autorización OAuth (oauth-consent.html): la persona autoriza (o no) a una app como Grok Bot, Claude o ChatGPT.
// Real: sesión de Supabase del mismo origen que la app, oauth_client_info (anon) y oauth_approve (como la persona).
// Demo (?demo): sin servidor; cliente «Grok Bot (demo)» y sesión de mentira; no redirige, muestra la dirección de retorno.
// Reglas: js/oauth/model.js. Contrato: docs/DATA-MODEL.md → «OAuth para clientes MCP interactivos».
import { brandMark } from '../data/brand.js';
import { parseRequest, checkClient, buildRedirect, redirectHost, loginErrors, authMessage, approveMessage } from './model.js';

const cfg = window.APP_CONFIG || {};
const query = new URLSearchParams(location.search);
const demo = query.has('demo');
const configured = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY);
const SUPABASE_UMD = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/dist/umd/supabase.js';
const loadScript = src => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('No se pudo cargar ' + src)); document.head.appendChild(s); });
if (!demo && configured && !window.supabase) await loadScript(SUPABASE_UMD).catch(() => {});

// Mismo almacenamiento que la app (clave por defecto de supabase-js): si ya ingresó en la app, acá también está con sesión.
const db = !demo && configured && window.supabase ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, { auth: { detectSessionInUrl: false } }) : null;
const demoMod = demo ? await import('../demo/db.js') : null;

const DEMO_CLIENT = { client_name: 'Grok Bot (demo)', redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'https://example.com/callback?from=grok'] };
const NO_BACKEND = 'Este entorno no tiene base de datos conectada, así que no se puede autorizar nada.';

const api = {
  async session() {
    if (demo) return query.has('nosession') && !api.demoIn ? null : { user: { id: 'demo' } };
    if (!db) return null;
    return (await db.auth.getSession()).data.session;
  },
  async signIn(email, password) {
    if (demo) { api.demoIn = true; return; }
    if (!db) throw new Error(NO_BACKEND);
    const { error } = await db.auth.signInWithPassword({ email, password }); if (error) throw error;
  },
  async signOut() { if (demo) { api.demoIn = false; return; } await db?.auth.signOut(); },
  async clientInfo(id) {
    if (demo) return id === 'gfc_demo' ? DEMO_CLIENT : null;
    if (!db) throw new Error(NO_BACKEND);
    const { data, error } = await db.rpc('oauth_client_info', { p_client_id: id }); if (error) throw error;
    return data;
  },
  async context() {
    if (demo) { const c = demoMod.demoContext(); return { member: { name: c.me.name, email: c.me.email }, tenant: { name: c.tenant.name, logo_url: null } }; }
    const { data, error } = await db.rpc('current_context'); if (error) throw error;
    return data;
  },
  async approve(req) {
    if (demo) { await demoMod.delay(300); return 'demo_' + Math.random().toString(36).slice(2, 12); }
    const { data, error } = await db.rpc('oauth_approve', {
      p_client_id: req.client_id, p_redirect_uri: req.redirect_uri, p_code_challenge: req.code_challenge, p_scope: 'read', p_resource: req.resource,
    });
    if (error) throw error;
    return data;
  },
};

function consentPage() {
  const parsed = parseRequest(query);
  return {
    demo, status: 'loading', fatalTitle: '', fatal: '', req: parsed.req, info: null, clientName: '', hostLabel: redirectHost(parsed.req.redirect_uri).label,
    agency: { name: '' }, person: { name: '', email: '' }, mark: { initials: '', hue: 150, url: null }, logoFailed: false,
    login: { email: '', password: '', error: '' }, loginTried: false, pwShow: false, busy: false, actionError: '', outcome: '', redirectUrl: '',

    get loginErr() { return loginErrors(this.login); },
    get showLogo() { return this.mark.url && !this.logoFailed; },
    get markStyle() { return `background: hsl(${this.mark.hue} 45% 32%)`; },

    async init() {
      if (!parsed.ok) return this.stop('Este pedido no se puede completar', parsed.firstError + ' Volvé a la aplicación y reintentá la conexión.');
      try {
        // Primero se verifica la aplicación y la dirección de retorno (no hace falta sesión): si algo no cierra, nunca se redirige.
        const info = await api.clientInfo(this.req.client_id), ok = checkClient(info, this.req.redirect_uri);
        if (!ok.ok) return this.stop('No podemos continuar', ok.message);
        this.clientName = ok.name;
        document.title = `Autorizar ${ok.name} · Growthfy`;
        await this.route();
      } catch (e) { this.stop('No pudimos verificar la aplicación', /fetch|network/i.test(e?.message || '') ? 'No hay conexión con el servidor. Revisá internet y volvé a abrir el pedido.' : (e?.message === NO_BACKEND ? NO_BACKEND : 'Intentá de nuevo en un momento. Si sigue igual, volvé a la aplicación y reintentá.')); }
    },
    stop(title, text) { this.fatalTitle = title; this.fatal = text; this.status = 'invalid'; },

    /** Con sesión → consentimiento; sin sesión → ingreso. */
    async route() {
      const s = await api.session();
      if (!s) { this.status = 'login'; this.$nextTick(() => this.$refs.email?.focus()); return; }
      try {
        const ctx = await api.context();
        if (!ctx?.member) { await api.signOut(); this.login.error = 'Tu usuario no tiene acceso a ninguna agencia. Pedile a quien la administra que te invite.'; this.status = 'login'; return; }
        this.person = { name: ctx.member.name || '', email: ctx.member.email || '' };
        this.agency = { name: ctx.tenant?.name || 'Tu agencia' };
        const m = brandMark({ name: this.agency.name, logo_url: ctx.tenant?.logo_url });
        this.mark = { initials: m.initials, hue: m.hue, url: m.kind === 'logo' ? m.url : null };
        this.logoFailed = false; this.status = 'consent';
        this.$nextTick(() => this.$refs.approve?.focus());
      } catch (e) { this.stop('No pudimos cargar tu cuenta', authMessage(e)); }
    },
    async signIn() {
      this.loginTried = true; this.login.error = '';
      const errs = this.loginErr;
      if (errs.email) return this.$refs.email.focus();
      if (errs.password) return this.$refs.pass.focus();
      this.busy = true;
      try { await api.signIn(this.login.email.trim(), this.login.password); this.login.password = ''; this.loginTried = false; await this.route(); }
      catch (e) { this.login.error = authMessage(e); }
      this.busy = false;
    },
    async switchAccount() { this.busy = true; try { await api.signOut(); } catch (_) { /* igual se muestra el ingreso */ } this.busy = false; this.login = { email: '', password: '', error: '' }; this.status = 'login'; this.$nextTick(() => this.$refs.email?.focus()); },

    async approve() {
      if (this.busy) return;
      this.busy = true; this.actionError = '';
      try {
        const code = await api.approve(this.req);
        if (!code || typeof code !== 'string') throw new Error('sin código');
        this.finish('approved', buildRedirect(this.req.redirect_uri, { code, state: this.req.state }));
      } catch (e) { this.actionError = approveMessage(e); this.busy = false; }
    },
    deny() {
      if (this.busy) return;
      this.busy = true;
      this.finish('denied', buildRedirect(this.req.redirect_uri, { error: 'access_denied', state: this.req.state }));
    },
    finish(outcome, url) {
      this.outcome = outcome; this.redirectUrl = url; this.status = 'done'; this.busy = false;
      this.$nextTick(() => this.$refs.done?.focus());
      if (!demo) location.replace(url);
    },
  };
}

const { default: Alpine } = await import('https://cdn.jsdelivr.net/npm/alpinejs@3.17.5/dist/module.esm.min.js');
window.Alpine = Alpine;
Alpine.data('consent', consentPage);
Alpine.start();
