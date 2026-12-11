// Prototipo de Bots para la demo. Las conversaciones, rutinas, métricas y archivos de ejemplo
// se simulan en el navegador. La administración de los agentes reales está en Equipo.
import { app, emitChange, demo, helpers, register, instanceOf, guardDialog, closeGuarded, focusFirstError, shortcutBlocked, tabFromKey, store } from '../core.js';
import { demoDb, table, demoHas, demoToday, delay, fail, deny } from '../demo/db.js';
import { AI_ADMIN_PERMS, effective } from '../rbac.js';
import {
  BOTS_STORAGE_KEY, GATEWAY_MODELS, BOT_SHAPES, FLOW_TRIGGERS,
  ensureDemoBots, applySavedBotsState, saveDemoBotsState, syncBotMembers,
  fmtBotDuration, fmtBotTokens, toolsForBot, botSummaryText, runSubtitleText, runsOfBot,
  computeBotStats, botRailMeta, computeWeeklySummary, executeDemoChatTurn, createCustomAgencyBot,
} from '../data/bots.js';

const ADMIN_PERMS = ['equipo:manage', 'agencia:manage', ...AI_ADMIN_PERMS];
const TAB_IDS = ['now', 'bots', 'work', 'week'];

const SHAPES = {
  shield: 'M15.2 4.2 a4 4 0 0 1 5.6 0 l11 11 a4 4 0 0 1 0 5.6 l-11 11 a4 4 0 0 1 -5.6 0 l-11 -11 a4 4 0 0 1 0 -5.6 Z',
  hex: 'M16 3.6 a4 4 0 0 1 4 0 l10 5.8 a4 4 0 0 1 2 3.5 v10.2 a4 4 0 0 1 -2 3.5 l-10 5.8 a4 4 0 0 1 -4 0 l-10 -5.8 a4 4 0 0 1 -2 -3.5 v-10.2 a4 4 0 0 1 2 -3.5 Z',
  circle: 'M18 3 a15 15 0 1 1 0 30 a15 15 0 1 1 0 -30 Z',
  tri: 'M15.4 5.2 a3 3 0 0 1 5.2 0 l12 21.2 a3 3 0 0 1 -2.6 4.5 h-24 a3 3 0 0 1 -2.6 -4.5 Z',
  clover: 'M11.5 4.5 a6.2 6.2 0 0 1 6.5 4 a6.2 6.2 0 0 1 6.5 -4 a7.2 7.2 0 0 1 7.2 7.2 c0 2.5 -1.1 4.6 -2.8 6.3 c1.7 1.7 2.8 3.8 2.8 6.3 a7.2 7.2 0 0 1 -7.2 7.2 a6.2 6.2 0 0 1 -6.5 -4 a6.2 6.2 0 0 1 -6.5 4 a7.2 7.2 0 0 1 -7.2 -7.2 c0 -2.5 1.1 -4.6 2.8 -6.3 c-1.7 -1.7 -2.8 -3.8 -2.8 -6.3 a7.2 7.2 0 0 1 7.2 -7.2 Z',
  cloud: 'M12 6 a7 7 0 0 1 6 3.4 a7 7 0 0 1 6 -3.4 a8 8 0 0 1 8 8 v8 a8 8 0 0 1 -8 8 a7 7 0 0 1 -6 -3.4 a7 7 0 0 1 -6 3.4 a8 8 0 0 1 -8 -8 v-8 a8 8 0 0 1 8 -8 Z',
  cube: 'M10 4.5 h16 a5.5 5.5 0 0 1 5.5 5.5 v16 a5.5 5.5 0 0 1 -5.5 5.5 h-16 a5.5 5.5 0 0 1 -5.5 -5.5 v-16 a5.5 5.5 0 0 1 5.5 -5.5 Z',
  diamond: 'M12.5 4 h11 l8.5 8.5 v11 l-8.5 8.5 h-11 l-8.5 -8.5 v-11 Z',
  ring: 'M18 3.5 c8.5 0 14.5 6 14.5 14.5 s-6 14.5 -14.5 14.5 s-14.5 -6 -14.5 -14.5 s6 -14.5 14.5 -14.5 Z',
  arch: 'M18 4 a13 13 0 0 1 13 13 v11 a4 4 0 0 1 -4 4 h-18 a4 4 0 0 1 -4 -4 v-11 a13 13 0 0 1 13 -13 Z',
  prism: 'M11 5 h14 a4 4 0 0 1 3.6 2.3 l4.8 11.4 a4 4 0 0 1 0 3.1 l-3.8 7.9 a4 4 0 0 1 -3.6 2.3 h-16 a4 4 0 0 1 -3.6 -2.3 l-3.8 -7.9 a4 4 0 0 1 0 -3.1 l4.8 -11.4 A4 4 0 0 1 11 5 Z',
};

// El prototipo solo existe en la demo. Las cuentas reales administran agentes desde Equipo.
const canDemoAdmin = () => demoHas('equipo:manage') || demoHas('agencia:manage') || demoHas('ia:manage');

const demoApi = {
  async state() {
    await delay(90);
    const { bots, runs, memory, flows, messages, sandbox } = ensureDemoBots(demoDb, demoToday());
    const roles = table('role').list();
    const clients = table('client').list(c => !c.is_internal && !c.archived_at && c.status !== 'churned');
    return {
      bots: bots.map(b => ({ ...b, tools: (b.tools || []).map(t => ({ ...t })), scope_clients: [...(b.scope_clients || [])], quick_prompts: [...(b.quick_prompts || [])] })),
      runs: runs.map(r => ({ ...r, steps: (r.steps || []).map(s => ({ ...s })), rejected_calls: [...(r.rejected_calls || [])] })),
      memory: memory.map(m => ({ ...m })),
      flows: flows.map(f => ({ ...f })),
      messages: messages.map(m => ({ ...m, tools_used: [...(m.tools_used || [])] })),
      sandbox: sandbox ? { ...sandbox, files: (sandbox.files || []).map(f => ({ ...f })) } : null,
      roles,
      clients,
    };
  },
  async createBot(_, payload) {
    await delay(160);
    if (!canDemoAdmin()) deny('Solo quien administra la agencia, el equipo o la IA puede crear un bot nuevo.');
    const name = String(payload?.name || '').trim();
    if (name.length < 2) fail('Escribí un nombre de al menos 2 caracteres.', '22023');
    ensureDemoBots(demoDb, demoToday());
    if (demoDb.bots_catalog.some(b => b.name.toLowerCase() === name.toLowerCase())) fail('Ya hay un bot con ese nombre en la agencia.', '23505');
    return createCustomAgencyBot(demoDb, { ...payload, authorName: app().me?.name || 'Equipo' });
  },
  async updateBot(_, id, patch) {
    await delay(120);
    if (!canDemoAdmin()) deny('Solo quien administra la agencia, el equipo o la IA puede cambiar la configuración de un bot.');
    ensureDemoBots(demoDb, demoToday());
    const b = demoDb.bots_catalog.find(x => x.id === id);
    if (!b) fail('No se encontró ese bot.', 'P0002');
    if (patch.role_id) {
      const r = demoDb.roles.find(x => x.id === patch.role_id);
      if (!r || (r.perms || []).includes('*')) fail('Elegí un rol acotado: un bot no puede tener el rol de dueño.', '22023');
      b.role_id = patch.role_id;
    }
    if (patch.active != null) b.active = !!patch.active;
    if (patch.model) {
      const gm = GATEWAY_MODELS.find(m => m.id === patch.model);
      b.model = patch.model;
      if (gm) b.model_label = gm.label.split(' · ')[0];
    }
    if (patch.scope_mode) b.scope_mode = patch.scope_mode;
    if (Array.isArray(patch.scope_clients)) b.scope_clients = [...patch.scope_clients];
    syncBotMembers(demoDb);
    saveDemoBotsState(demoDb);
    return { ...b };
  },
  async sendMessage(_, { bot_id, text, client_id }) {
    await delay(650);
    ensureDemoBots(demoDb, demoToday());
    const bot = demoDb.bots_catalog.find(b => b.id === bot_id);
    if (!bot) fail('No se encontró ese bot.', 'P0002');
    if (!bot.active) fail('Este bot está apagado: prendelo antes de darle trabajo.', '22023');
    return executeDemoChatTurn(demoDb, {
      botId: bot_id,
      text,
      clientId: client_id || null,
      authorId: app().me?.id || 'm1',
      authorName: app().me?.name || 'Equipo',
      hoursOn: app().hoursOn,
    });
  },
  async createFlow(_, payload) {
    await delay(140);
    const name = String(payload?.name || '').trim();
    const instructions = String(payload?.instructions || '').trim();
    if (name.length < 3) fail('Escribí un nombre corto para el flujo.', '22023');
    if (instructions.length < 10) fail('Describí qué tiene que hacer el bot cuando corra este flujo.', '22023');
    ensureDemoBots(demoDb, demoToday());
    const trig = FLOW_TRIGGERS.find(t => t.id === payload.trigger_id) || FLOW_TRIGGERS[0];
    const row = {
      id: 'fl-' + Date.now(),
      bot_id: payload.bot_id,
      name,
      trigger_id: trig.id,
      trigger_label: trig.label,
      active: true,
      last_run_label: 'Sin ejecuciones todavía',
      runs_count: 0,
      instructions,
      created_by: app().me?.name || 'Equipo',
    };
    demoDb.bot_flows.unshift(row);
    saveDemoBotsState(demoDb);
    return row;
  },
  async toggleFlow(_, id, active) {
    await delay(90);
    ensureDemoBots(demoDb, demoToday());
    const fl = demoDb.bot_flows.find(f => f.id === id);
    if (!fl) fail('No se encontró ese flujo.', 'P0002');
    fl.active = !!active;
    saveDemoBotsState(demoDb);
    return fl;
  },
  async deleteFlow(_, id) {
    await delay(90);
    ensureDemoBots(demoDb, demoToday());
    const idx = demoDb.bot_flows.findIndex(f => f.id === id);
    if (idx >= 0) demoDb.bot_flows.splice(idx, 1);
    saveDemoBotsState(demoDb);
  },
  async runFlow(_, id) {
    await delay(550);
    ensureDemoBots(demoDb, demoToday());
    const fl = demoDb.bot_flows.find(f => f.id === id);
    if (!fl) fail('No se encontró ese flujo.', 'P0002');
    const bot = demoDb.bots_catalog.find(b => b.id === fl.bot_id);
    if (!bot?.active) fail(`Prendé a ${bot?.name || 'este bot'} antes de ejecutar sus flujos.`, '22023');
    fl.runs_count = (fl.runs_count || 0) + 1;
    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    fl.last_run_label = `Hoy ${hhmm}`;
    return executeDemoChatTurn(demoDb, {
      botId: bot.id,
      text: `[Flujo: ${fl.name}] ${fl.instructions}`,
      clientId: null,
      authorId: app().me?.id || 'm1',
      authorName: `${app().me?.name || 'Equipo'} (ejecutó flujo)`,
      hoursOn: app().hoursOn,
    });
  },
  async addMemory(_, entry) {
    await delay(120);
    const note = String(entry?.note || '').trim();
    if (note.length < 6) fail('Escribí un criterio claro (al menos 6 caracteres).', '22023');
    ensureDemoBots(demoDb, demoToday());
    const client = entry.client_id ? demoDb.clients.find(c => c.id === entry.client_id) : null;
    const row = {
      id: 'bm-' + Date.now(),
      bot_id: entry.bot_id,
      client_id: client?.id || null,
      client_name: client?.name || 'Toda la agencia',
      author_name: app().me?.name || 'Equipo',
      created_at: new Date().toISOString(),
      note,
    };
    demoDb.bot_memory.unshift(row);
    saveDemoBotsState(demoDb);
    return row;
  },
  async removeMemory(_, id) {
    await delay(100);
    ensureDemoBots(demoDb, demoToday());
    const idx = demoDb.bot_memory.findIndex(m => m.id === id);
    if (idx >= 0) demoDb.bot_memory.splice(idx, 1);
    saveDemoBotsState(demoDb);
  },
  async resolveRun(_, id, decision) {
    await delay(160);
    ensureDemoBots(demoDb, demoToday());
    const run = demoDb.bot_runs.find(r => r.id === id);
    if (!run) fail('No se encontró esa corrida.', 'P0002');
    const who = app().me?.name || 'Equipo';
    if (decision === 'approve') {
      run.status = 'done';
      run.duration_sec = (run.duration_sec || 18) + 14;
      run.tokens = (run.tokens || 31000) + 22000;
      run.output = `Aprobado por ${who}: el pedido quedó marcado fuera de alcance y se dejó nota en FitBox Gimnasios para cotizarlo por separado.`;
      for (const s of run.steps || []) if (s.status === 'waiting_approval') s.status = 'done';
      run.steps.push({ bot_id: 'bot-coordinador', label: `Reanudó el workflow tras OK de ${who} y actualizó la tarea`, status: 'done', sec: 14, tokens: 22000, model: 'GPT-6.1 Terra' });
    } else {
      run.status = 'canceled';
      run.output = `Frenado por ${who}: no se aplicaron cambios sobre la tarea.`;
      for (const s of run.steps || []) if (s.status === 'waiting_approval') s.status = 'canceled';
    }
    saveDemoBotsState(demoDb);
    return run;
  },
};

const api = () => demoApi;

function botsPage() {
  return {
    ...helpers, app, instanceOf,
    GATEWAY_MODELS, BOT_SHAPES, FLOW_TRIGGERS,
    loaded: false, loading: false, loadError: '', busy: false, gen: 0,
    tab: store.get('gf:bots:tab', 'bots'),
    botPane: store.get('gf:bots:pane', 'chat'),
    bots: [], runs: [], memory: [], flows: [], messages: [], sandbox: null, roles: [], clients: [],
    selectedId: store.get('gf:bots:selected', 'bot-investigador'),
    q: '', statusFilter: 'all', botFilter: '',
    curRun: null, curFile: null,
    // Chat compartido con el bot elegido
    chatText: '', chatClient: '', chatSending: false,
    // Flujo nuevo (drawer)
    flowDraft: null, flowOrig: '', flowTried: false, flowError: '',
    // Nuevo bot personalizado (drawer)
    newBot: null, newBotOrig: '', newBotTried: false, newBotError: '',
    // Configuración de bot existente (drawer)
    cfgDraft: null, cfgOrig: '', cfgError: '',
    // Memoria compartida
    memNote: '', memClient: '', memError: '', memBusy: false,
    nowClock: '',

    init() {
      this.refreshClock();
      setInterval(() => this.refreshClock(), 30_000);
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'bots' && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad);
      this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => { this.loaded = false; maybeLoad(); });
      window.addEventListener('gf:data-changed', e => {
        const tb = e.detail?.table;
        if (this.loaded && e.detail?.source !== 'bots' && ['bot_run', 'member', 'task', 'task_ai_run', 'tenant_settings'].includes(tb)) this.load(true);
      });
      window.addEventListener('storage', e => {
        if (demo && e.key === BOTS_STORAGE_KEY && e.newValue) {
          try { applySavedBotsState(demoDb, JSON.parse(e.newValue)); if (this.loaded) this.load(true); } catch (_) {}
        }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'bots' && this.loaded) this.load(true); });
      maybeLoad();
    },

    refreshClock() {
      try {
        const d = new Date();
        const fmt = new Intl.DateTimeFormat(app().cfg?.LOCALE || 'es-AR', { weekday: 'long', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: app().cfg?.TIMEZONE || 'America/Argentina/Buenos_Aires' });
        const txt = fmt.format(d);
        this.nowClock = txt.charAt(0).toUpperCase() + txt.slice(1);
      } catch (_) {
        this.nowClock = 'En vivo';
      }
    },

    get hoursOn() { void app().settings; return app().hoursOn; },
    get canAdmin() { return app().hasAny(...ADMIN_PERMS); },
    get activeBots() { return this.bots.filter(b => b.active); },
    get inactiveBots() { return this.bots.filter(b => !b.active); },
    get selectedBot() { return this.bots.find(b => b.id === this.selectedId) || this.activeBots[0] || this.bots[0] || null; },
    get selectedStats() { return computeBotStats(this.selectedBot, this.runs); },
    get selectedTools() { return toolsForBot(this.selectedBot, { hoursOn: this.hoursOn }); },
    get selectedRuns() { return runsOfBot(this.runs, this.selectedBot?.id); },
    get selectedMessages() { return this.messages.filter(m => m.bot_id === this.selectedBot?.id); },
    get selectedFlows() { return this.flows.filter(f => f.bot_id === this.selectedBot?.id); },
    get selectedMemory() {
      const id = this.selectedBot?.id;
      return this.memory.filter(m => !m.bot_id || m.bot_id === id || !m.client_id);
    },
    get runningRuns() { return this.runs.filter(r => r.status === 'running'); },
    get waitingRuns() { return this.runs.filter(r => r.status === 'waiting_approval'); },
    get liveCount() { return this.runningRuns.length + this.waitingRuns.length; },
    get vmActive() { return this.runningRuns.length > 0 || this.chatSending; },
    get vmDiskPct() {
      const s = this.sandbox;
      return s && s.disk_limit_mb ? Math.min(100, Math.round((s.disk_used_mb / s.disk_limit_mb) * 100)) : 18;
    },
    get vmDiskText() {
      const s = this.sandbox;
      if (!s) return '1,8 GB de 10 GB';
      const used = (s.disk_used_mb / 1024).toFixed(1).replace('.', ',');
      const lim = Math.round(s.disk_limit_mb / 1024);
      return `${used} GB de ${lim} GB`;
    },
    get todayDoneRuns() { return this.runs.filter(r => r.status === 'done').slice(0, 5); },
    get weekly() { return computeWeeklySummary(this.bots, this.runs, { hoursOn: this.hoursOn }); },

    get filteredRuns() {
      const q = this.q.trim().toLowerCase();
      return this.runs.filter(r => {
        if (this.statusFilter === 'live' && r.status !== 'running') return false;
        if (this.statusFilter === 'waiting' && r.status !== 'waiting_approval') return false;
        if (this.statusFilter === 'done' && r.status !== 'done') return false;
        if (this.botFilter && r.bot_id !== this.botFilter && !(r.chain || []).includes(this.botFilter)) return false;
        if (q && !`${r.title} ${r.subtitle} ${r.client_name || ''} ${this.botName(r.bot_id)}`.toLowerCase().includes(q)) return false;
        return true;
      });
    },

    get allowedRoles() {
      const mine = app().me?.permissions || [];
      return this.roles.filter(r => !(r.perms || []).includes('*') && (app().has('equipo:manage') || effective({ role: r.perms || [] }).every(c => mine.includes(c))));
    },

    setTab(id) {
      this.tab = id;
      store.set('gf:bots:tab', id);
      if (id === 'bots' && this.botPane === 'chat') this.scrollChatBottom();
    },
    setPane(id) {
      this.botPane = id;
      store.set('gf:bots:pane', id);
      if (id === 'chat') this.scrollChatBottom();
    },
    onTabKey(e) {
      const next = tabFromKey(e.key, TAB_IDS, this.tab);
      if (!next) return;
      e.preventDefault();
      this.setTab(next);
      this.$nextTick(() => this.$el.querySelector(`[data-bot-tab="${next}"]`)?.focus());
    },
    selectBot(id) {
      this.selectedId = id;
      store.set('gf:bots:selected', id);
      this.memError = '';
      if (this.botPane === 'chat') this.scrollChatBottom();
    },
    scrollChatBottom() {
      this.$nextTick(() => {
        const box = this.$refs.chatStream;
        if (box) box.scrollTop = box.scrollHeight;
      });
    },

    shapePath(shape) { return SHAPES[shape] || SHAPES.circle; },
    eyeY(shape) { return shape === 'tri' ? 17 : 14; },
    botById(id) { return this.bots.find(b => b.id === id) || null; },
    botName(id) { return this.botById(id)?.name || 'Bot'; },
    roleName(id) { return this.roles.find(r => r.id === id)?.name || 'Operaciones y contenido'; },
    summaryOf(b) { return botSummaryText(b, { hoursOn: this.hoursOn }); },
    subOf(r) { return runSubtitleText(r, { hoursOn: this.hoursOn }); },
    railMeta(b) { return botRailMeta(b, this.runs, this.flows); },
    fmtDur(s) { return fmtBotDuration(s); },
    fmtTok(n) { return fmtBotTokens(n); },
    chainLabel(chain) { return (chain || []).map(id => this.botName(id)).join(' → '); },
    scopeText(b) {
      if (!b || b.scope_mode !== 'selected' || !(b.scope_clients || []).length) return 'Todos los clientes activos';
      const names = b.scope_clients.map(id => this.clients.find(c => c.id === id)?.name).filter(Boolean);
      return names.length ? names.join(', ') : 'Todos los clientes activos';
    },
    resultLabel(r) {
      if (!r) return '—';
      if (r.status === 'running') return 'En curso';
      if (r.status === 'waiting_approval') return 'Esperando al equipo';
      if (r.status === 'canceled') return 'Frenado';
      if (r.status === 'failed') return 'Falló';
      return (r.retries || 0) > 0 ? `Respondido al ${r.retries + 1}.º intento` : 'Respondido';
    },
    resultTone(r) {
      if (!r || r.status === 'canceled') return '';
      if (r.status === 'running') return 'is-run';
      if (r.status === 'waiting_approval') return 'is-wait';
      if (r.status === 'failed') return 'danger';
      return 'is-on';
    },

    syncBadge() {
      const storeCounts = window.Alpine?.store('counts');
      if (storeCounts) storeCounts.bots = this.liveCount > 0 ? this.liveCount : null;
    },

    async load(silent = false) {
      const gen = ++this.gen;
      if (!silent) { this.loading = true; this.loadError = ''; }
      this.loaded = true;
      try {
        const st = await api().state(app().tenant?.id);
        if (gen !== this.gen) return;
        this.bots = st.bots;
        this.runs = st.runs;
        this.memory = st.memory;
        this.flows = st.flows || [];
        this.messages = st.messages || [];
        this.sandbox = st.sandbox || null;
        this.roles = st.roles;
        this.clients = st.clients;
        if (!this.bots.some(b => b.id === this.selectedId) && this.bots[0]) this.selectedId = this.bots[0].id;
        if (!this.curFile && this.sandbox?.files?.[0]) this.curFile = this.sandbox.files[0];
        if (this.curRun) this.curRun = this.runs.find(r => r.id === this.curRun.id) || this.curRun;
        this.syncBadge();
        if (!silent && this.tab === 'bots' && this.botPane === 'chat') this.scrollChatBottom();
      } catch (e) {
        if (!silent) this.loadError = this.missingFeature(e, 'bots') || ('No se pudieron cargar los bots: ' + this.msg(e));
      } finally {
        if (gen === this.gen) this.loading = false;
      }
    },

    onKey(e) {
      if (app().page !== 'bots' || shortcutBlocked(e)) return;
      if (e.key === '/') { e.preventDefault(); this.setTab('work'); this.$nextTick(() => this.$refs.search?.focus()); }
      else if (e.key === 'c' && this.canAdmin) { e.preventDefault(); this.openNewBot(); }
    },

    // ---- Chat compartido estilo Grok Bot (IME-safe Enter-to-submit)
    onChatKeydown(e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (e.isComposing || e.keyCode === 229) return;
        this.sendChat();
      }
    },
    usePrompt(p) {
      this.chatText = p;
      this.$nextTick(() => this.$refs.chatInput?.focus());
    },
    async sendChat() {
      const text = this.chatText.trim();
      const bot = this.selectedBot;
      if (!text || !bot || this.chatSending) return;
      if (!bot.active) {
        app().toast('info', `${bot.name} está apagado`, 'Prendelo arriba a la derecha para empezar a darle trabajo.');
        return;
      }
      this.chatSending = true;
      const clientId = this.chatClient || '';
      this.chatText = '';
      try {
        const res = await api().sendMessage(app().tenant?.id, { bot_id: bot.id, text, client_id: clientId || null });
        await this.load(true);
        this.scrollChatBottom();
        if (res?.flow) app().toast('success', 'Flujo activado para toda la agencia', res.flow.name);
      } catch (e) {
        this.chatText = text;
        app().toast('error', 'No se pudo enviar el mensaje', this.msg(e));
      } finally {
        this.chatSending = false;
      }
    },

    openWorkspacePath(filePath) {
      const hit = (this.sandbox?.files || []).find(f => f.path === filePath) || this.sandbox?.files?.[0] || null;
      this.openSandbox(hit);
    },

    // ---- Flujos (rutinas persistentes del bot)
    openNewFlow() {
      const b = this.selectedBot;
      if (!b) return;
      this.flowDraft = { bot_id: b.id, name: '', trigger_id: 'cron_monday', instructions: '' };
      this.flowOrig = JSON.stringify(this.flowDraft);
      this.flowTried = false; this.flowError = '';
      const d = this.$refs.flowDrawer;
      guardDialog(d, () => this.flowDirty);
      if (!d.open) d.showModal();
      this.$nextTick(() => this.$refs.flowName?.focus());
    },
    get flowDirty() { return !!this.flowDraft && JSON.stringify(this.flowDraft) !== this.flowOrig; },
    get flowErrors() {
      const d = this.flowDraft || {}, e = {};
      if ((d.name || '').trim().length < 3) e.name = 'Escribí un nombre corto (al menos 3 letras).';
      if ((d.instructions || '').trim().length < 10) e.instructions = 'Escribí qué tiene que hacer el bot cuando se dispare este flujo.';
      return e;
    },
    closeFlow() { return closeGuarded(this.$refs.flowDrawer); },
    async saveFlow() {
      if (!this.flowDraft || this.busy) return;
      if (Object.keys(this.flowErrors).length) {
        this.flowTried = true;
        this.$nextTick(() => focusFirstError(this.$refs.flowDrawer));
        return;
      }
      this.busy = true; this.flowError = '';
      try {
        const created = await api().createFlow(app().tenant?.id, this.flowDraft);
        this.flowOrig = JSON.stringify(this.flowDraft);
        await this.load(true);
        this.$refs.flowDrawer?.close();
        this.setPane('flows');
        app().toast('success', 'Flujo guardado y activo', created.name);
      } catch (e) {
        this.flowError = this.msg(e);
        app().toast('error', 'No se pudo guardar el flujo', this.flowError);
      } finally {
        this.busy = false;
      }
    },
    async toggleFlow(fl) {
      if (!fl || this.busy) return;
      this.busy = true;
      try {
        await api().toggleFlow(app().tenant?.id, fl.id, !fl.active);
        await this.load(true);
      } catch (e) {
        app().toast('error', 'No se pudo cambiar el flujo', this.msg(e));
      } finally {
        this.busy = false;
      }
    },
    async removeFlow(fl) {
      if (!fl || this.busy) return;
      this.busy = true;
      try {
        await api().deleteFlow(app().tenant?.id, fl.id);
        await this.load(true);
        app().toast('info', 'Flujo eliminado', fl.name);
      } catch (e) {
        app().toast('error', 'No se pudo eliminar el flujo', this.msg(e));
      } finally {
        this.busy = false;
      }
    },
    async executeFlowNow(fl) {
      if (!fl || this.busy) return;
      this.busy = true;
      try {
        await api().runFlow(app().tenant?.id, fl.id);
        await this.load(true);
        this.setPane('chat');
        this.scrollChatBottom();
        app().toast('success', `Flujo ejecutado: ${fl.name}`, 'Dejó el resultado en el chat compartido y en /workspace.');
      } catch (e) {
        app().toast('error', 'No se pudo correr el flujo', this.msg(e));
      } finally {
        this.busy = false;
      }
    },

    // ---- Crear un bot nuevo para toda la agencia
    openNewBot() {
      if (!this.canAdmin) return;
      const defaultRole = this.allowedRoles.find(r => r.preset === 'OPS')?.id || this.allowedRoles[0]?.id || 'r-OPS';
      this.newBot = { name: '', summary: '', shape: 'cube', model: 'anthropic/claude-sonnet-5.5', role_id: defaultRole, uses_vm: true };
      this.newBotOrig = JSON.stringify(this.newBot);
      this.newBotTried = false; this.newBotError = '';
      const d = this.$refs.newBotDrawer;
      guardDialog(d, () => this.newBotDirty);
      if (!d.open) d.showModal();
      this.$nextTick(() => this.$refs.newBotName?.focus());
    },
    get newBotDirty() { return !!this.newBot && JSON.stringify(this.newBot) !== this.newBotOrig; },
    get newBotErrors() {
      const b = this.newBot || {}, e = {};
      if ((b.name || '').trim().length < 2) e.name = 'Escribí el nombre del bot (al menos 2 letras).';
      else if (this.bots.some(x => x.name.toLowerCase() === b.name.trim().toLowerCase())) e.name = 'Ya existe un bot con ese nombre.';
      if ((b.summary || '').trim().length < 6) e.summary = 'Contá en una línea de qué se encarga este bot.';
      return e;
    },
    closeNewBot() { return closeGuarded(this.$refs.newBotDrawer); },
    async saveNewBot() {
      if (!this.newBot || this.busy || !this.canAdmin) return;
      if (Object.keys(this.newBotErrors).length) {
        this.newBotTried = true;
        this.$nextTick(() => focusFirstError(this.$refs.newBotDrawer));
        return;
      }
      this.busy = true; this.newBotError = '';
      try {
        const created = await api().createBot(app().tenant?.id, this.newBot);
        this.newBotOrig = JSON.stringify(this.newBot);
        await this.load(true);
        emitChange('member', 'bots');
        this.$refs.newBotDrawer?.close();
        this.selectBot(created.id);
        this.setTab('bots');
        this.setPane('chat');
        app().toast('success', `${created.name} sumado a la agencia`, 'Ya está disponible en el chat y en Tareas para todo el equipo.');
      } catch (e) {
        this.newBotError = this.msg(e);
        app().toast('error', 'No se pudo crear el bot', this.newBotError);
      } finally {
        this.busy = false;
      }
    },

    // ---- Prender/apagar y configurar bot
    async toggleBot(b) {
      if (!b || this.busy || !this.canAdmin) return;
      this.busy = true;
      try {
        const next = !b.active;
        await api().updateBot(app().tenant?.id, b.id, { active: next });
        await this.load(true);
        emitChange('member', 'bots');
        app().toast('success', next ? `${b.name} prendido para toda la agencia` : `${b.name} apagado`, next ? 'Ya recibe mensajes en el chat, flujos y tareas.' : 'Dejó de tomar corridas nuevas.');
      } catch (e) {
        app().toast('error', 'No se pudo cambiar el estado', this.msg(e));
      } finally {
        this.busy = false;
      }
    },

    openConfig(b = this.selectedBot) {
      if (!b) return;
      this.cfgDraft = {
        id: b.id,
        name: b.name,
        active: !!b.active,
        role_id: b.role_id,
        model: b.model,
        runtime: b.runtime,
        trigger: b.trigger,
        scope_mode: b.scope_mode || 'all_active',
        scope_clients: [...(b.scope_clients || [])],
      };
      this.cfgOrig = JSON.stringify(this.cfgDraft);
      this.cfgError = '';
      const d = this.$refs.cfgDrawer;
      guardDialog(d, () => this.canAdmin && this.cfgDirty);
      if (!d.open) d.showModal();
    },
    get cfgDirty() { return !!this.cfgDraft && JSON.stringify(this.cfgDraft) !== this.cfgOrig; },
    toggleScopeClient(cid) {
      if (!this.cfgDraft) return;
      const s = new Set(this.cfgDraft.scope_clients || []);
      s.has(cid) ? s.delete(cid) : s.add(cid);
      this.cfgDraft.scope_clients = [...s];
    },
    closeConfig() { return closeGuarded(this.$refs.cfgDrawer); },
    async saveConfig() {
      if (!this.cfgDraft || this.busy || !this.canAdmin) return;
      if (this.cfgDraft.scope_mode === 'selected' && !this.cfgDraft.scope_clients.length) {
        this.cfgError = 'Elegí al menos un cliente o dejá «Todos los clientes activos».';
        return;
      }
      this.busy = true; this.cfgError = '';
      try {
        await api().updateBot(app().tenant?.id, this.cfgDraft.id, {
          active: this.cfgDraft.active,
          role_id: this.cfgDraft.role_id,
          model: this.cfgDraft.model,
          scope_mode: this.cfgDraft.scope_mode,
          scope_clients: this.cfgDraft.scope_mode === 'selected' ? this.cfgDraft.scope_clients : [],
        });
        this.cfgOrig = JSON.stringify(this.cfgDraft);
        await this.load(true);
        emitChange('member', 'bots');
        this.$refs.cfgDrawer?.close();
        app().toast('success', 'Configuración guardada', `${this.cfgDraft.name} quedó actualizado para todo el equipo.`);
      } catch (e) {
        this.cfgError = this.msg(e);
        app().toast('error', 'No se pudo guardar', this.cfgError);
      } finally {
        this.busy = false;
      }
    },

    async addMemory() {
      if (this.memBusy || !this.selectedBot) return;
      const note = this.memNote.trim();
      if (note.length < 6) { this.memError = 'Escribí un criterio claro para el equipo (al menos 6 caracteres).'; return; }
      this.memBusy = true; this.memError = '';
      try {
        await api().addMemory(app().tenant?.id, { bot_id: this.selectedBot.id, client_id: this.memClient || null, note });
        this.memNote = ''; this.memClient = '';
        await this.load(true);
        app().toast('success', 'Criterio guardado en memoria compartida', 'Todo el equipo y los bots lo van a tener en cuenta.');
      } catch (e) {
        this.memError = this.msg(e);
      } finally {
        this.memBusy = false;
      }
    },

    async deleteMemory(id) {
      if (this.memBusy) return;
      this.memBusy = true;
      try {
        await api().removeMemory(app().tenant?.id, id);
        await this.load(true);
      } catch (e) {
        app().toast('error', 'No se pudo borrar el criterio', this.msg(e));
      } finally {
        this.memBusy = false;
      }
    },

    openSandbox(file = null) {
      if (file) this.curFile = file;
      else if (!this.curFile && this.sandbox?.files?.[0]) this.curFile = this.sandbox.files[0];
      if (!this.$refs.vmDrawer?.open) this.$refs.vmDrawer?.showModal();
    },

    openRun(runOrId) {
      const r = typeof runOrId === 'string' ? this.runs.find(x => x.id === runOrId) : runOrId;
      if (!r) return;
      this.curRun = r;
      if (!this.$refs.runDrawer?.open) this.$refs.runDrawer?.showModal();
    },

    async resolveRun(run, decision) {
      if (!run || this.busy) return;
      this.busy = true;
      try {
        await api().resolveRun(app().tenant?.id, run.id, decision);
        await this.load(true);
        app().toast('success', decision === 'approve' ? 'Workflow reanudado y completado' : 'Corrida frenada', run.title);
      } catch (e) {
        app().toast('error', 'No se pudo resolver la corrida', this.msg(e));
      } finally {
        this.busy = false;
      }
    },

    async goEntity(r) {
      if (!r) return;
      this.$refs.runDrawer?.close();
      if (r.task_id && (await app().go('tasks'))) return instanceOf('tasks')?.openTask(r.task_id);
      if (r.project_id && (await app().go('projects'))) return instanceOf('projects')?.openProject(r.project_id);
      if (r.client_id && (await app().go('clients'))) return instanceOf('clients')?.openClient(r.client_id);
    },

    async openBot(idOrSlug, pane = 'chat') {
      if (!this.loaded) await this.load();
      const b = this.bots.find(x => x.id === idOrSlug || x.slug === idOrSlug);
      if (b) { this.selectBot(b.id); this.setTab('bots'); this.setPane(pane); }
    },
    clearWorkFilters() {
      this.q = ''; this.statusFilter = 'all'; this.botFilter = '';
    },
    search(q) {
      const s = String(q || '').trim().toLowerCase();
      if (!s) return [];
      const botHits = this.bots.filter(b => `${b.name} ${b.summary}`.toLowerCase().includes(s))
        .map(b => ({ label: `Chatear con ${b.name}`, sub: this.summaryOf(b), icon: 'sparkles',
          run: async () => { if (await app().go('bots')) this.openBot(b.id, 'chat'); } }));
      const flowHits = this.flows.filter(f => `${f.name} ${f.instructions}`.toLowerCase().includes(s)).slice(0, 4)
        .map(f => ({ label: `Flujo · ${f.name}`, sub: `${this.botName(f.bot_id)} · ${f.trigger_label}`, icon: 'repeat',
          run: async () => { if (await app().go('bots')) this.openBot(f.bot_id, 'flows'); } }));
      return [...botHits, ...flowHits];
    },
    commands() {
      return [
        { label: 'Hablar con un bot de la agencia', icon: 'message', run: async () => { if (await app().go('bots')) { this.setTab('bots'); this.setPane('chat'); this.$nextTick(() => this.$refs.chatInput?.focus()); } } },
        { label: 'Nuevo flujo para un bot', icon: 'repeat', run: async () => { if (await app().go('bots')) { this.setTab('bots'); this.setPane('flows'); this.openNewFlow(); } } },
        ...(this.canAdmin ? [{ label: 'Crear un bot nuevo en la agencia', icon: 'plus', run: async () => { if (await app().go('bots')) this.openNewBot(); } }] : []),
      ];
    },
  };
}

if (demo) register({
  id: 'bots', component: botsPage,
  search: q => instanceOf('bots')?.search(q) || [],
  commands: () => instanceOf('bots')?.commands() || [],
});
