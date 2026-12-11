// Shell de la app: sesión, agencia activa, navegación, tema y paleta ⌘K. Las alertas de la campana están en alerts.js.
import { cfg, demo, db, configured, check, store, helpers, modules, todayIn, authLink, applyLocale, pageGuards, instanceOf } from './core.js';
import { demoContext, DEMO_PERSONAS, setDemoPersona, delay, demoSettings } from './demo/db.js';
import { setLogging, logEvent, recentEvents, clientContext } from './devlog.js';
import { includes } from './rbac.js';
import { readStoredTimer, fmtClock, clockAria, titleWithTimer } from './data/timer.js';
import { SERVICES, TEAM_SIZES, normalizeProfile } from './data/onboarding.js';
import { withThemeTransition } from './motion.js';
import { TARGETS } from './alerts.js';
import { deepLink } from './data/deeplink.js';

// Módulos que la agencia tiene activos (null = todos). Inicio, Equipo y Agencia nunca se apagan: así nadie se queda sin poder volver a encenderlos.
const ALWAYS_ON = ['home', 'team', 'agency'];
let enabledIds = null;
// Módulos de desarrollo (devOnly): solo para las cuentas de app_developer, en cualquier agencia. La base vuelve a validarlo.
let devMode = false;
const isOn = m => m.devOnly ? devMode : (!enabledIds || ALWAYS_ON.includes(m.id) || m.alwaysOn || enabledIds.includes(m.id));
const BASE_CFG = { ...cfg };   // lo que dice el servidor: lo que se usa si la agencia no configuró nada
const hashSlug = () => (location.hash.replace(/^#\/?/, '').split(/[/?]/)[0]) || '';
/** Módulo de la URL si la persona puede verlo; si no, el primero que sí puede (siempre está Inicio). `can(m)` = tiene el permiso. */
const pageFromHash = (can = () => true) => {
  const ok = m => !m.soon && isOn(m) && can(m);
  return modules.find(m => m.path === hashSlug() && ok(m))?.id || modules.find(ok)?.id;
};

/**
 * Qué cuenta cada número del menú. Solo se muestran los que piden algo (pendientes tuyos, lo vencido, lo que espera respuesta):
 * los inventarios («7 clientes activos») no van, porque un número en el menú se lee como «esto me espera».
 * tone: mine = pendiente tuyo · alert = urgente · info = en curso. `title(n)` es el texto del número (tooltip y lector de pantalla).
 */
const pl = (n, one, other) => n + ' ' + (n === 1 ? one : other);
/** Orden de preferencia para la barra del teléfono; las que la persona no puede abrir (o están apagadas) se saltean. */
const TAB_PRIORITY = ['home', 'tasks', 'time', 'clients', 'projects', 'content', 'invoices'];

const BADGE_META = {
  clients: { hide: true }, projects: { hide: true },
  bots: { tone: 'info', title: n => pl(n, 'corrida en curso o esperando al equipo', 'corridas en curso o esperando al equipo') },
  tasks: { tone: 'mine', title: n => pl(n, 'tarea abierta asignada a vos', 'tareas abiertas asignadas a vos') },
  crm: { tone: 'mine', title: n => pl(n, 'oportunidad abierta a tu cargo', 'oportunidades abiertas a tu cargo') },
  content: { tone: 'mine', title: n => pl(n, 'contenido que espera tu acción', 'contenidos que esperan tu acción') },
  proposals: { tone: 'info', title: n => pl(n, 'propuesta enviada, esperando respuesta', 'propuestas enviadas, esperando respuesta') },
  invoices: { tone: 'alert', title: n => pl(n, 'factura vencida', 'facturas vencidas') },
  dev: { tone: 'info', title: n => pl(n, 'reporte nuevo', 'reportes nuevos') },
};
const CMD_RECENT_KEY = 'gf:cmd-recent';
/**
 * Refresco automático del módulo activo (docs/MODULES.md → «Refresco automático»): al volver a la pestaña o a la ventana después de
 * REFRESH_AWAY_MS y cada REFRESH_EVERY_MS mientras está visible. Si hay un panel abierto, cambios sin guardar o se está escribiendo
 * en un campo, se espera y se refresca apenas se pueda (se revisa cada REFRESH_TICK_MS).
 */
export const REFRESH_AWAY_MS = 60_000, REFRESH_EVERY_MS = 180_000, REFRESH_TICK_MS = 15_000;
const readRecent = () => { try { return JSON.parse(localStorage.getItem(CMD_RECENT_KEY) || '[]'); } catch (_) { return []; } };

/** Teléfono: el nombre de la pantalla ya está en el h1 del page-head; mientras se ve, la miga de la barra superior no lo repite.
 *  Pone `.h1-visible` en la barra (ui/shell.css, «Barra superior»). Todas las vistas se montan al arrancar (js/main.js);
 *  un h1 oculto (pantalla inactiva, display: none) no cuenta como visible. */
export function watchPageTitle(root = document.getElementById('views')) {
  const bar = document.querySelector('.app-main > .topbar');
  if (!bar || !root || typeof IntersectionObserver === 'undefined') return;
  const seen = new Set(), watched = new WeakSet();
  const io = new IntersectionObserver(entries => {
    for (const e of entries) e.isIntersecting ? seen.add(e.target) : seen.delete(e.target);
    bar.classList.toggle('h1-visible', seen.size > 0);
  }, { rootMargin: `-${Math.round(bar.offsetHeight || 56)}px 0px 0px 0px` });   // debajo de la barra fija: el h1 tapado por ella ya no se ve
  let queued = false;
  const scan = () => { queued = false; for (const h of root.querySelectorAll('.page-head h1')) if (!watched.has(h)) { watched.add(h); io.observe(h); } };
  scan();
  new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(scan); } }).observe(root, { subtree: true, childList: true });
}

/** Menús desplegables (Basecoat: [data-popover]) dentro de la pantalla: Basecoat los alinea al botón sin mirar el borde, y en un teléfono
 *  un filtro de la columna derecha abría su menú cortado (Estrategia › Más filtros). Al abrirse, si se sale, se corre hacia adentro
 *  con margin-inline-start (no toca transform ni translate, que usan la animación y data-align="center"). */
export function keepPopoversOnScreen(root = document.body, pad = 8) {
  if (!root || typeof MutationObserver === 'undefined') return;
  const fit = el => {
    el.style.marginInlineStart = '';
    const host = el.offsetParent, W = document.documentElement.clientWidth, w = el.offsetWidth;   // medidas de layout: la animación de apertura escala el menú
    if (!host || !w) return;
    const left = host.getBoundingClientRect().left + el.offsetLeft;
    let dx = 0;
    if (left + w > W - pad) dx = W - pad - (left + w);
    if (left + dx < pad) dx = pad - left;
    if (dx) el.style.marginInlineStart = Math.round(dx) + 'px';
  };
  new MutationObserver(list => {
    for (const m of list) if (m.target.matches?.('[data-popover]') && m.target.getAttribute('aria-hidden') === 'false') requestAnimationFrame(() => fit(m.target));
  }).observe(root, { subtree: true, attributes: true, attributeFilter: ['aria-hidden'] });
}

export function createShell(views) {
  return {
    ...helpers,
    cfg, demo,
    view: 'loading', page: null, busy: false, pageLoading: false, pageError: '', controllerVersion: 0,
    isMac: /Mac|iPhone|iPad/.test(navigator.platform),
    theme: store.get('theme', 'system'),
    login: { email: '', password: '', error: '', info: '' }, pw: { a: '', b: '', error: '', kind: '' },
    signup: { agency: '', name: '', email: '', password: '', error: '', info: '', services: [], team: '' }, SIGNUP_SERVICES: SERVICES, SIGNUP_TEAMS: TEAM_SIZES, authTab: 'login', authId: null,
    discard: { title: '', text: '', confirm: '', cancel: '' }, crumbDetail: '',
    pwShow: false, sidebarOpen: innerWidth >= 1024,
    me: null, tenant: null, settings: null, cmdQ: '', timer: null, timerNow: Date.now(), isDev: false, noBackend: false, routeNotice: null,
    report: { text: '', error: '', busy: false, done: false },
    demoPersonas: demo ? DEMO_PERSONAS : [],

    // ---- arranque y sesión
    async boot() {
      document.title = cfg.APP_NAME || 'Gestión';
      this.applyTheme();
      this.page = this.resolvePage();
      addEventListener('hashchange', () => this.fixRoute());
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.applyTheme());
      window.addEventListener('gf:import', async e => {
        if (await this.go('import')) instanceOf('import')?.openImport(e.detail?.kind);
      });
      window.addEventListener('gf:context-refresh', () => this.refreshMe());
      // Cronómetro global: lo lee de localStorage (lo escribe Horas), se actualiza al arrancar/parar y entre pestañas.
      window.addEventListener('gf:timer', () => this.syncTimer());
      window.addEventListener('gf:context', () => this.syncTimer());
      window.addEventListener('storage', e => { if (String(e.key || '').startsWith('gf:timer:')) this.syncTimer(); });
      this.startAutoRefresh();
      if (!configured) {
        this.view = 'login'; this.noBackend = true; return;   // sin base de datos: el login lo explica y ofrece la demo (index.html)
      }
      if (demo) return this.enter();
      const { data } = await db.auth.getSession();
      if (authLink.error) { this.view = 'login'; this.login.error = /expired|invalid/i.test(authLink.error) ? 'El enlace venció o ya se usó. Pedí uno nuevo con «¿Olvidaste tu contraseña?».' : authLink.error; history.replaceState(null, '', location.pathname); return; }
      if (authLink.type && data.session) { this.pw.kind = authLink.type; this.view = 'setpassword'; return; }   // invitación o recuperación: primero elige su contraseña
      data.session ? await this.enter(data.session.user.id) : (this.view = 'login');
    },

    /** Si la URL apunta a una pantalla que la persona no puede abrir: la corrige (que recargar no repita el problema) y explica por qué. */
    fixRoute() {
      const want = modules.find(m => m.path === hashSlug() && !m.soon), next = this.resolvePage();
      if (want && this.view === 'app' && next !== want.id && !this.canOpen(want)) {
        const to = modules.find(m => m.id === next);
        if (to) history.replaceState(null, '', '#/' + to.path);
        // En línea arriba del page-head (no como toast): en el teléfono el toast tapaba la cabecera y se iba antes de leerlo.
        this.routeNotice = { title: 'No tenés acceso a ' + want.label, text: 'Te llevamos a ' + (to?.label || 'Inicio') + '. Si lo necesitás, pedile permiso a quien administra la agencia.' };
      } else if (next !== this.page) this.routeNotice = null;   // al cambiar de pantalla, el aviso ya no aplica
      this.page = next;
      if (this.view === 'app') this.openPage();
    },
    /** «#/tareas/<id>» (links de los avisos): abre esa entidad con el método del módulo (como la campana) y deja el hash en «#/tareas»,
     *  para que recargar no la vuelva a abrir. Sin acceso a la pantalla, fixRoute ya corrigió la URL y mostró el aviso. */
    async openPage() {
      const id = this.page, hash = location.hash, link = deepLink(hash);
      if (!await this.readyView(id) || location.hash !== hash || !link) return;
      const m = modules.find(x => x.path === link.path && x.id === id);
      if (!m) return;
      const target = Object.values(TARGETS).find(x => x.module === id && x.method);
      history.replaceState(null, '', '#/' + m.path);
      if (target) instanceOf(id)?.[target.method]?.(link.id);
    },
    async readyView(id, panel = false) {
      const m = modules.find(x => x.id === id);
      if (this.view !== 'app' || !m?.template || !(m.hidden || this.canOpen(m))) return false;
      const me = this.me?.id;
      const current = () => this.view === 'app' && this.me?.id === me && (panel || id === this.page);
      if (!panel) { this.pageError = ''; this.pageLoading = true; }
      try {
        await views.load(m);
        return current();
      } catch (err) {
        if (current()) {
          const text = 'No se pudo abrir ' + m.label + '. Revisá la conexión y volvé a intentar.';
          if (panel) this.toast('error', text);
          else this.pageError = text;
        }
        return false;
      } finally { if (current() && !panel) this.pageLoading = false; }
    },

    async enter(authId) {
      try {
        Object.assign(this, demo ? demoContext() : await this.loadContext(authId));
        await this.loadSettings();
        await this.loadDev();
        setLogging(true);
        this.view = 'app';
        this.fixRoute();
        this.announce();
      } catch (e) {
        // Cuenta nueva sin agencia: se le ofrece crear una (SaaS: cada agencia es un tenant).
        if (e?.code === 'NO_AGENCY') { this.authId = authId; this.view = 'onboard'; this.prefillOnboard(); return; }
        if (db) await db.auth.signOut();
        this.view = 'login';
        this.login.error = e?.code === 'PGRST116' ? 'Tu usuario no tiene acceso a ninguna agencia. Pedile a quien la administra que te invite.'
          : /fetch|network/i.test(this.msg(e)) ? 'No hay conexión con el servidor. Revisá internet y volvé a intentar.'
          : 'No se pudo entrar: ' + this.msg(e);
      }
    },

    // ---- refresco automático: el shell avisa con `gf:refresh` ({ page, reason }) y cada módulo recarga con su carga silenciosa
    startAutoRefresh() {
      if (this._autoRefresh) return; this._autoRefresh = true;
      let away = 0; this._lastRefresh = Date.now(); this._refreshPending = false;
      const leave = () => { away ||= Date.now(); };
      const back = () => { const t = away; away = 0; if (t && Date.now() - t >= REFRESH_AWAY_MS) this.autoRefresh('back'); };
      document.addEventListener('visibilitychange', () => (document.hidden ? leave() : back()));
      addEventListener('blur', leave); addEventListener('focus', back);
      setInterval(() => { if (this._refreshPending || Date.now() - this._lastRefresh >= REFRESH_EVERY_MS) this.autoRefresh(this._refreshPending ? 'back' : 'interval'); }, REFRESH_TICK_MS);
    },
    /** ¿Ahora no conviene recargar? Panel o diálogo abierto, cambios sin guardar en la pantalla o el foco en un campo de edición. */
    refreshBlocked() {
      if (document.querySelector('dialog[open]')) return true;
      if (pageGuards.get(this.page)?.()) return true;
      const el = document.activeElement;
      return !!el?.closest?.('#views') && !!el.closest('textarea, select, [contenteditable], input:not([type="search"]):not([type="checkbox"]):not([type="radio"])');
    },
    autoRefresh(reason = 'interval') {
      if (this.view !== 'app' || document.hidden || !this.page) return;
      if (this.refreshBlocked()) { this._refreshPending = true; return; }
      this._refreshPending = false; this._lastRefresh = Date.now();
      window.dispatchEvent(new CustomEvent('gf:refresh', { detail: { page: this.page, reason } }));
    },

    // ---- cronómetro global (pastilla de la barra superior)
    syncTimer() {
      this.timer = this.view === 'app' ? readStoredTimer(this.tenant?.id, this.me?.id) : null;
      clearInterval(this._timerTick); this._timerTick = null;
      if (this.timer) { this.timerNow = Date.now(); this._timerTick = setInterval(() => { this.timerNow = Date.now(); this.paintTitle(); }, 1000); }
      this.paintTitle();
    },
    get timerElapsed() { return this.timer ? this.timerNow - this.timer.started_at : 0; },
    get timerClock() { return fmtClock(this.timerElapsed); },
    get timerAria() { return clockAria(this.timerElapsed); },
    get timerName() { return this.timer?.label || 'Cronómetro en marcha'; },
    paintTitle() { document.title = this.timer ? titleWithTimer(this.timerElapsed, cfg.APP_NAME || 'Gestión') : (cfg.APP_NAME || 'Gestión'); },
    /** Pastilla → Horas con el diálogo del cronómetro abierto. */
    async openTimer() { if (!(await this.go('time'))) return; instanceOf('time')?.openTimerDialog(true); },
    /** Pastilla → Parar: el mismo flujo de Horas (incluye «¿Guardar 11:05 h?»). */
    async stopTimerGlobal() { if (await this.readyView('time', true)) return instanceOf('time')?.stopTimer(); },
    /** «Conectar con IA»: abre el diálogo del módulo assistant (token personal para Grok, Claude o ChatGPT). */
    async openAssistant() { if (await this.readyView('assistant', true)) return instanceOf('assistant')?.openConnect(); },
    /** «Notificaciones»: el panel de avisos por email y WhatsApp de la persona (módulo notifications). */
    async openNotifications() { if (await this.readyView('notifications', true)) return instanceOf('notifications')?.openPanel(); },

    /** Persona, agencia, configuración y permisos en una sola llamada (current_context, docs/DATA-MODEL.md). */
    async loadContext() {
      const ctx = check(await db.rpc('current_context'));
      if (!ctx?.member) { const e = new Error('Sin agencia'); e.code = 'NO_AGENCY'; throw e; }
      const t = ctx.tenant || {};
      this.ctxSettings = ctx.settings || null;
      return { me: { ...ctx.member, roleName: ctx.member.role_name || '', permissions: ctx.permissions || [] },
               tenant: { ...t, logo: /^https?:/.test(t.logo_url || '') ? t.logo_url : null } };
    },

    /** Vuelve a leer los permisos del usuario (por ejemplo, si un administrador cambió su rol). */
    async refreshMe() {
      try {
        if (demo) { const { me } = demoContext(); this.me = { ...this.me, permissions: me.permissions, roleName: me.roleName }; return; }
        const id = (await db.auth.getSession()).data.session?.user.id; if (!id) return;
        const { me, tenant } = await this.loadContext(); this.me = me; this.tenant = { ...this.tenant, ...tenant };
      } catch (_) { /* si falla se actualiza en la próxima carga */ }
    },

    /** Configuración propia de la agencia (idioma, monedas, zona horaria, módulos, alertas). Viene con current_context. */
    async loadSettings() {
      try { this.applySettings(demo ? demoSettings() : this.ctxSettings); } catch (_) { this.applySettings(null); }
    },
    applySettings(row) {
      for (const [k, col] of [['LOCALE', 'locale'], ['CURRENCY', 'currency'], ['REPORT_CURRENCY', 'report_currency'], ['TIMEZONE', 'timezone']]) this.cfg[k] = row?.[col] || BASE_CFG[k];
      applyLocale(); enabledIds = row?.enabled_modules || null; this.settings = row;
      if (this.view === 'app') this.fixRoute(); else this.page = this.resolvePage();
    },
    isEnabled(id) { return isOn({ id }); },
    /** ¿La agencia carga horas? Con el módulo Horas apagado los proyectos se miden por fee y entregables, y no se muestran consumo, utilización ni tarifas por hora (docs/MODULES.md → «Sin horas»). */
    get hoursOn() { void this.settings; return isOn({ id: 'time' }); },   // settings es reactivo: al guardar los módulos, las vistas se actualizan sin recargar
    /** ¿La persona puede abrir el módulo? (encendido, de desarrollo solo para devs, y con alguno de sus permisos). */
    canOpen(m) { return !!m && isOn(m) && (!m.devOnly || this.isDev) && (!m.permission || this.hasAny(...[].concat(m.permission))); },
    resolvePage() { return pageFromHash(m => this.canOpen(m)); },
    canGo(id) { return this.canOpen(modules.find(m => m.id === id)); },
    /**
     * La utilización real del equipo (horas cargadas ÷ capacidad, A.utilization) se mira en Horas → Equipo; Inicio, Capacidad y Reportes enlazan ahí
     * con el mismo período que muestran (por defecto, los últimos 30 días). Ver docs/MODULES.md → «Utilización».
     */
    get canSeeUtilization() { return this.canGo('time') && this.has('horas:view_all'); },
    async openUtilization(range = 'last30') { if (this.canSeeUtilization && (await this.go('time'))) instanceOf('time')?.openTeam(range); },

    /** ¿La cuenta es de un desarrollador? (is_app_developer en la base). Si la migración no está, nadie lo es. */
    async loadDev() {
      let dev = false;
      try { dev = demo ? false : !!check(await db.rpc('is_app_developer')); } catch (_) { dev = false; }
      devMode = this.isDev = dev;
      this.page = this.resolvePage();
    },
    get serverDefaults() { return BASE_CFG; },

    /** Avisa a los módulos que cambió la sesión o la agencia, para que recarguen sus datos. */
    announce() {
      window.dispatchEvent(new CustomEvent('gf:context'));
      if (this.view === 'app') {
        const badges = modules.filter(m => m.badge && !BADGE_META[m.id]?.hide && this.canOpen(m));
        views.warm(badges, () => this.controllerVersion++);
      }
    },

    /** Mensaje para quien lee, no el del error técnico (sin conexión, credenciales). */
    authMsg(e) {
      const m = this.msg(e);
      if (/failed to fetch|networkerror|network request|load failed|fetch/i.test(m)) return 'No hay conexión con el servidor. Revisá internet y volvé a intentar.';
      if (/invalid login credentials/i.test(m)) return 'El email o la contraseña no son correctos. Revisalos y volvé a intentar.';
      if (/already registered|already been registered/i.test(m)) return 'Ya hay una cuenta con ese email. Probá ingresar.';
      return m;
    },
    async signIn() {
      if (!db) return (this.login.error = 'Este entorno no tiene base de datos conectada. Podés explorar la demo.');
      this.busy = true; this.login.error = ''; this.login.info = '';
      try {
        check(await db.auth.signInWithPassword({ email: this.login.email.trim(), password: this.login.password }));
        this.login.password = '';
        await this.enter((await db.auth.getSession()).data.session.user.id);
      } catch (e) { this.login.error = this.authMsg(e); }
      this.busy = false;
    },

    // ---- alta de una agencia nueva (SaaS): cuenta de Supabase Auth + create_agency
    async signUp() {
      const f = this.signup, agency = f.agency.trim(), name = f.name.trim(), email = f.email.trim();
      f.error = ''; f.info = '';
      if (!db) return (f.error = 'Este entorno no tiene base de datos conectada. Podés explorar la demo.');
      if (agency.length < 2) return (f.error = 'Escribí el nombre de tu agencia.');
      if (name.length < 2) return (f.error = 'Escribí tu nombre.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return (f.error = 'Revisá el email.');
      if (f.password.length < 8) return (f.error = 'La contraseña necesita al menos 8 caracteres.');
      this.busy = true;
      try {
        const res = check(await db.auth.signUp({ email, password: f.password, options: { data: { name, agency, profile: this.signupProfile }, emailRedirectTo: location.origin + '/' } }));
        f.password = '';
        if (!res.session) { f.info = 'Te mandamos un email para confirmar la cuenta. Después entrá con tu email y contraseña y terminás de crear la agencia.'; this.busy = false; return; }
        await this.rpcCreateAgency(agency, name);
        await this.enter(res.session.user.id);
        this.toast('success', 'Agencia creada', 'Ya podés invitar a tu equipo desde Equipo.');
      } catch (e) { f.error = this.authMsg(e); }
      this.busy = false;
    },
    /** Cuenta confirmada sin agencia todavía (entró por login): crea la agencia con los datos que dejó al registrarse. */
    async createAgency() {
      const f = this.signup, agency = f.agency.trim(), name = f.name.trim();
      f.error = '';
      if (!db) return (f.error = 'Este entorno no tiene base de datos conectada. Podés explorar la demo.');
      if (agency.length < 2) return (f.error = 'Escribí el nombre de tu agencia.');
      if (name.length < 2) return (f.error = 'Escribí tu nombre.');
      this.busy = true;
      try {
        await this.rpcCreateAgency(agency, name);
        await this.enter(this.authId);
        this.toast('success', 'Agencia creada', 'Ya podés invitar a tu equipo desde Equipo.');
      } catch (e) { f.error = this.authMsg(e); }
      this.busy = false;
    },
    async prefillOnboard() {
      try {
        const u = (await db.auth.getUser()).data.user, p = normalizeProfile(u?.user_metadata?.profile);
        this.signup.agency ||= u?.user_metadata?.agency || ''; this.signup.name ||= u?.user_metadata?.name || '';
        if (p && !this.signup.services.length && !this.signup.team) { this.signup.services = p.services; this.signup.team = p.team_size || ''; }
      } catch (_) {}
    },
    // ---- perfil opcional del alta (js/data/onboarding.js): con él, create_agency prende los módulos que le sirven a la agencia
    get signupProfile() { return normalizeProfile({ services: this.signup.services, team_size: this.signup.team }); },
    toggleService(id) { const a = this.signup.services, i = a.indexOf(id); i < 0 ? a.push(id) : a.splice(i, 1); },
    /** create_agency con el perfil (sin perfil, p_profile queda en NULL: todos los módulos). */
    async rpcCreateAgency(agency, name) {
      const profile = this.signupProfile;
      return check(await db.rpc('create_agency', { p_name: agency, p_member_name: name, ...(profile ? { p_profile: profile } : {}) }));
    },

    async setPassword() {
      const { a, b } = this.pw;
      if (a.length < 8) return (this.pw.error = 'La contraseña necesita al menos 8 caracteres.');
      if (a !== b) return (this.pw.error = 'Las contraseñas no coinciden.');
      this.busy = true; this.pw.error = '';
      try {
        check(await db.auth.updateUser({ password: a }));
        this.pw.a = this.pw.b = ''; history.replaceState(null, '', location.pathname);
        await this.enter((await db.auth.getSession()).data.session.user.id);
        this.toast('success', 'Contraseña guardada', 'Ya podés entrar a ' + (cfg.APP_NAME || 'la app') + ' con tu email y esa contraseña.');
      } catch (e) { this.pw.error = this.msg(e); }
      this.busy = false;
    },
    async forgotPassword() {
      const email = this.login.email.trim();
      if (!db) return (this.login.error = 'Este entorno no tiene base de datos conectada. Podés explorar la demo.');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return (this.login.error = 'Escribí tu email arriba y volvé a tocar «¿Olvidaste tu contraseña?».');
      this.busy = true; this.login.error = ''; this.login.info = '';
      try { check(await db.auth.resetPasswordForEmail(email, { redirectTo: location.origin + '/' })); } catch (e) { this.busy = false; return (this.login.error = this.authMsg(e)); }
      this.login.info = 'Si ese email tiene cuenta, te mandamos un enlace para elegir una contraseña nueva.'; this.busy = false;
    },
    async signOut() {
      if (demo) return location.assign(location.pathname);
      setLogging(false); devMode = false;
      await db.auth.signOut();
      Object.assign(this, { me: null, tenant: null, view: 'login', isDev: false });
      this.announce();
    },

    async switchPersona(id) {
      setDemoPersona(id);
      Object.assign(this, demoContext());
      await this.loadDev();
      this.fixRoute();
      this.announce();
      this.toast('info', 'Ahora ves la demo como ' + this.me.name, 'Los permisos cambian según el rol.');
    },

    // ---- permisos (solo para mostrar u ocultar: la base los vuelve a validar)
    has(perm) { return includes(this.me?.permissions, perm); },
    /** Ve las tarifas de costo y venta de las personas (finanzas:view o equipo:manage). */
    get canSeeRates() { return this.has('finanzas:view') || this.has('equipo:manage'); },
    /** Tabla de personas que se puede leer: `member` (con tarifas) o la vista `member_public`. */
    get memberTable() { return this.canSeeRates ? 'member' : 'member_public'; },
    hasAny(...perms) { return perms.some(p => this.has(p)); },
    get today() { return todayIn(cfg.TIMEZONE); },

    // ---- navegación
    /** Los cuatro accesos de la barra del teléfono: las pantallas de todos los días, entre las que la persona puede abrir (si falta alguna, entra la siguiente). */
    get tabItems() {
      const all = this.nav.flatMap(g => g.items).filter(m => !m.soon);
      const pick = TAB_PRIORITY.map(id => all.find(m => m.id === id)).filter(Boolean);
      for (const m of all) if (pick.length < 4 && !pick.includes(m)) pick.push(m);
      return pick.slice(0, 4);
    },
    get nav() {
      const groups = [];
      const dev = this.isDev;   // se lee primero: así Alpine vuelve a armar el menú cuando cambia
      // menu: false = no va en el menú lateral pero sigue en ⌘K y por URL (Estrategia vive en la ficha del cliente: parent 'clients')
      for (const m of modules.filter(x => !x.hidden && x.menu !== false && isOn(x) && (!x.devOnly || dev))) {
        const allowed = m.soon || !m.permission || this.hasAny(...[].concat(m.permission));
        if (!allowed) continue;
        const label = m.soon ? 'Próximamente' : typeof m.group === 'function' ? m.group(this) : m.group;   // group(app): según los permisos
        let g = groups.find(x => x.label === label);
        if (!g) groups.push(g = { label, items: [] });
        const meta = BADGE_META[m.id], n = m.badge ? Number(m.badge()) || 0 : 0, show = m.badge && !meta?.hide && n > 0;
        g.items.push({ ...m, label: this.modLabel(m), count: show ? n : null, tone: meta?.tone || 'mine', countTitle: show ? (meta?.title ? meta.title(n) : String(n)) : '' });
      }
      return groups.sort((a, b) => (a.label === 'Próximamente') - (b.label === 'Próximamente'));
    },
    /** Ir a un módulo. Si hay un panel abierto con cambios sin guardar, pregunta antes de irse (y cierra el panel si se confirma). */
    async go(id) {
      const m = modules.find(x => x.id === id); if (!this.canOpen(m)) return false;
      if (id !== this.page && pageGuards.get(this.page)?.() && !(await this.confirmDiscard())) return false;
      if (!(await this.leaveOpenDialogs())) return false;
      if (id !== this.page) this.routeNotice = null;
      location.hash = '#/' + m.path; this.page = id; return this.readyView(id);
    },
    /** Cierra los paneles abiertos; si alguno tiene cambios sin guardar (`guardDialog`), pregunta. Devuelve false si se decide quedarse. */
    async leaveOpenDialogs() {
      const open = [...document.querySelectorAll('dialog[open]')].filter(d => d.id !== 'confirm-discard');
      const dirty = open.filter(d => d._gfDirty?.());
      if (dirty.length && !(await this.confirmDiscard())) return false;
      for (const d of open) { d._gfDirty = null; d.close(); }
      return true;
    },
    /**
     * «¿Descartar los cambios?». Devuelve una promesa: true = descartar, false = seguir editando.
     * `opts`: { title, text, confirm, cancel }.
     */
    confirmDiscard(opts = {}) {
      return new Promise(resolve => {
        const d = document.getElementById('confirm-discard'); if (!d) return resolve(true);
        this.discard = { title: opts.title || '¿Descartar los cambios?', text: opts.text || 'Hay cambios sin guardar. Si salís ahora, se pierden.',
          confirm: opts.confirm || 'Descartar cambios', cancel: opts.cancel || 'Seguir editando' };
        const done = ok => { d.removeEventListener('close', onClose); resolve(ok); };
        const onClose = () => done(d.returnValue === 'discard');
        d.returnValue = ''; d.addEventListener('close', onClose, { once: true }); d.showModal();
      });
    },
    /** Qué ítem del menú se marca: el del módulo, o el de su `parent` si no está en el menú (Estrategia → Clientes). */
    get navActive() { const m = modules.find(x => x.id === this.page); return (m?.menu === false && m.parent) || this.page; },
    /** Miga del padre de una subvista fuera del menú (Estrategia → «Clientes»), para que la miga diga lo mismo que el menú. */
    get pageParent() { const m = modules.find(x => x.id === this.page), p = m?.menu === false && m.parent && modules.find(x => x.id === m.parent); return p ? { id: p.id, path: p.path, label: this.modLabel(p) } : null; },
    get pageLabel() { const m = modules.find(x => x.id === this.page); return m ? this.modLabel(m) : ''; },
    modLabel(m) { return m.label; },

    // ---- tema
    setTheme(t) { this.theme = t; store.set('theme', t); withThemeTransition(() => this.applyTheme()); },
    applyTheme() {
      const dark = this.theme === 'dark' || (this.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.classList.toggle('dark', dark);
      document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', dark ? 'dark' : 'light');
      // Barra del navegador con el mismo fondo (las dos <meta theme-color> de index.html, por si el tema elegido no es el del sistema).
      for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = dark ? '#000000' : '#ffffff';
    },

    // ---- paleta de comandos y atajos
    /**
     * Paleta ⌘K. Sin texto: «Recientes» (lo último que elegiste), «Acciones» (crear y atajos de cada módulo) e «Ir a» (pantallas).
     * Con texto: primero los resultados de cada módulo (clientes, proyectos, tareas…) y después lo que coincida de esos mismos grupos.
     */
    get cmdGroups() {
      if (this.view !== 'app') return [];
      void this.controllerVersion;  // comandos de los controladores que terminaron de cargar
      const action = (m, item) => ({ ...item, run: async () => {
        if (await this.readyView(m.id, true)) return item.run();
      } });
      const q = this.cmdQ.trim().toLowerCase();
      const groups = [];
      const dev = this.isDev;
      if (q) for (const m of modules.filter(x => x.search && !x.soon && isOn(x) && (!x.devOnly || dev))) {
        const items = (m.search(q) || []).slice(0, 7).map(item => action(m, item));
        if (items.length) groups.push({ label: this.modLabel(m), items });
      }
      const act = it => ({ ...it, act: true });
      const goTo = modules.filter(m => !m.soon && !m.hidden && isOn(m) && (!m.devOnly || dev) && (!m.permission || this.hasAny(...[].concat(m.permission))))
        .map(m => act({ label: 'Ir a ' + this.modLabel(m), icon: m.icon, run: () => this.go(m.id) }));
      const doing = modules.filter(m => m.commands && !m.soon && isOn(m)).flatMap(m => (m.commands() || []).map(item => action(m, item))).map(act);
      const system = [
        { label: 'Ver alertas', icon: 'bell', run: () => Alpine.store('alerts').openPanel?.() },
        { label: 'Reportar un error', icon: 'bug', run: () => this.openReport() },
        { label: 'Tema claro', icon: 'sun', run: () => this.setTheme('light') },
        { label: 'Tema oscuro', icon: 'moon', run: () => this.setTheme('dark') },
        { label: demo ? 'Salir de la demo' : 'Cerrar sesión', icon: 'logout', run: () => this.signOut() },
      ].map(act);
      const match = list => list.filter(a => !q || a.label.toLowerCase().includes(q));
      if (!q) {
        const all = [...goTo, ...doing, ...system];
        const recent = readRecent().map(l => all.find(a => a.label === l)).filter(Boolean).slice(0, 4);
        if (recent.length) groups.push({ label: 'Recientes', items: recent });
        const taken = new Set(recent.map(a => a.label));
        const pick = list => list.filter(a => !taken.has(a.label));
        if (doing.length) groups.push({ label: 'Acciones', items: pick(doing).slice(0, 6) });
        groups.push({ label: 'Ir a', items: pick(goTo) }, { label: 'Sistema', items: pick(system) });
        return groups.filter(g => g.items.length);
      }
      for (const [label, list] of [['Acciones', doing], ['Ir a', goTo], ['Sistema', system]]) { const items = match(list); if (items.length) groups.push({ label, items }); }
      return groups;
    },
    openCommand() {
      views.warm(modules.filter(m => m.hidden || this.canOpen(m)), () => this.controllerVersion++);
      this.cmdQ = ''; const d = document.getElementById('command'); d.showModal();
      requestAnimationFrame(() => { document.getElementById('command-box')?.refresh?.(); document.getElementById('command-input')?.focus(); });
    },
    /** Ejecuta un ítem de la paleta (o una función suelta) y recuerda las acciones elegidas para «Recientes». */
    runCmd(it) {
      document.getElementById('command').close();
      if (typeof it === 'function') return it();
      if (it.act) { try { localStorage.setItem(CMD_RECENT_KEY, JSON.stringify([it.label, ...readRecent().filter(l => l !== it.label)].slice(0, 6))); } catch (_) {} }
      it.run();
    },
    onKey(e) {
      if (this.view !== 'app') return;
      const cmd = document.getElementById('command');
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); return cmd.open ? cmd.close() : this.openCommand(); }
      if (!this.pageLoading && !this.pageError) window.dispatchEvent(new CustomEvent('gf:key', { detail: e }));
    },

    toast(category, title, description, duration) {
      if (category === 'error') logEvent('warn', 'toast', title + (description ? ': ' + description : ''));
      // El error se queda más (10 s) para que no se pierda; éxito e info, 5 s.
      document.getElementById('toaster')?.toast?.({ category, title, description, duration: duration ?? (category === 'error' ? 10000 : 5000) });
    },

    // ---- reportar un error (lo ven solo los desarrolladores, en la consola)
    openReport() {
      this.report = { text: '', error: '', busy: false, done: false };
      const d = document.getElementById('report-dialog'); d?.showModal();
      requestAnimationFrame(() => document.getElementById('report-text')?.focus());
    },
    async sendReport() {
      const text = this.report.text.trim();
      if (text.length < 5) return (this.report.error = 'Contanos un poco más: qué hacías y qué pasó.');
      if (text.length > 4000) return (this.report.error = 'El mensaje es demasiado largo (máximo 4000 caracteres).');
      this.report.busy = true; this.report.error = '';
      const context = { ...clientContext(), module: this.pageLabel, role: this.me?.roleName || '', app: cfg.APP_NAME || '', errors: recentEvents().slice(-10) };
      try {
        if (demo) await delay(400);
        else check(await db.rpc('submit_bug_report', { p_message: text, p_page: this.page || '', p_context: context }));
        this.report.done = true;
        window.dispatchEvent(new CustomEvent('gf:bug-reported'));
      } catch (e) {
        this.report.error = this.missingFeature(e, 'dev_console') || this.msg(e);
      }
      this.report.busy = false;
    },
  };
}
