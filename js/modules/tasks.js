// Módulo Tareas: tablero (arrastrar para cambiar estado y orden), lista y Gantt, panel lateral, filtros y atajos.
// Tareas: cada tarea cuelga de un proyecto (y de su cliente), puede marcarse
// «fuera de alcance» (sobreservicio) y muestra las horas cargadas contra la estimación.
//
// Permisos (la base los vuelve a validar; la demo aplica las mismas reglas y mensajes):
//  * tareas:view → ve todas las tareas; sin él, solo las asignadas a la persona.
//  * tareas:manage → crea, edita y borra cualquier tarea; sin él, solo cambia estado y orden de las suyas.
import { cfg, demo, db, check, store, dayNum, addDays, helpers, register, instanceOf, LABELS, guardDialog, closeGuarded, focusFirstError } from '../core.js';
import { table, requirePerm, delay, fail, deny, demoMeId, demoHas, nowIso } from '../demo/db.js';
import * as A from '../data/agency.js';

const VIEW = 'tareas:view', MANAGE = 'tareas:manage';
const NO_EDIT = 'No tenés permiso para editar esta tarea.';
const RANK = { urgent: 3, high: 2, normal: 1, low: 0 };
export const PRIORITIES = Object.keys(RANK).map(key => ({ key, label: LABELS.priority[key] }));
export const COLUMNS = Object.keys(LABELS.taskStatus).map(key => ({ key, label: LABELS.taskStatus[key] }));
const MODES = ['board', 'list', 'gantt'];
// Gantt: ancho de un día en cada escala y mínimo de días visibles (para que la línea de tiempo llene la pantalla)
const GANTT_ZOOM = { day: { px: 32, min: 42, label: 'Día' }, week: { px: 12, min: 119, label: 'Semana' }, month: { px: 4, min: 365, label: 'Mes' } };
const GANTT_GROUPS = ['project', 'client', 'assignee', 'none'];
const ymd = n => new Date(n * 864e5).toISOString().slice(0, 10);
const utc = n => new Date(n * 864e5);
const dow = n => (n + 4) % 7;                       // 0 = domingo (el día 0 de la época fue jueves)
const monday = n => n - (dow(n) + 6) % 7;
const fmtCache = new Map();
const fmt = (opts, n) => {
  const k = JSON.stringify(opts);
  if (!fmtCache.has(k)) { try { fmtCache.set(k, new Intl.DateTimeFormat(cfg.LOCALE || 'es-AR', { ...opts, timeZone: 'UTC' })); } catch (_) { fmtCache.set(k, new Intl.DateTimeFormat('es-AR', { ...opts, timeZone: 'UTC' })); } }
  return fmtCache.get(k).format(utc(n)).replace(/\./g, '').replace(/ de /g, ' ');
};
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const EMPTY_TASK = { id: null, title: '', description: '', status: 'pending', priority: 'normal', start_date: '', end_date: '', assigned_to: '', project_id: '',
  estimate_minutes: null, out_of_scope: false, position: 0 };
const EMPTY_FILTERS = () => ({ q: '', clients: [], projects: [], assignees: [], priorities: [], statuses: [], oos: false, mine: false, quick: null });

// ---- funciones puras
/** Posición (double precision) para dejar una tarea entre `prev` y `next` (cualquiera puede faltar). */
export function positionBetween(prev, next) {
  const a = prev?.position, b = next?.position;
  if (a == null && b == null) return 0;
  if (a == null) return b - 1;
  if (b == null) return a + 1;
  return (a + b) / 2;
}
/** done_at según el cambio de estado: se fija al pasar a «Terminada» y se limpia si sale de ahí. */
export const doneAtFor = (status, prev) => status === 'done' ? (prev?.status === 'done' && prev.done_at ? prev.done_at : nowIso()) : null;
const WRITABLE = ['title', 'description', 'status', 'priority', 'assigned_to', 'project_id', 'start_date', 'end_date', 'estimate_minutes', 'out_of_scope', 'position'];
const pick = (o, keys) => Object.fromEntries(keys.filter(k => k in o).map(k => [k, o[k]]));

const app = () => Alpine.store('app');
const changed = () => window.dispatchEvent(new CustomEvent('gf:data-changed', { detail: { table: 'task', source: 'tasks' } }));

// ---------------------------------------------------------------------------
// Datos: Supabase real o demo en memoria (misma interfaz y mismos errores)
// ---------------------------------------------------------------------------
const realApi = {
  async board(tid, meId) {
    let tq = db.from('task').select('*').eq('tenant_id', tid).order('position');
    if (!app().has(VIEW)) tq = tq.eq('assigned_to', meId);
    const people = app().has('finanzas:view') || app().has('equipo:manage') ? 'member' : 'member_public';
    const [tasks, members, projects, clients] = await Promise.all([
      tq,
      db.from(people).select('id, name, title, active').eq('tenant_id', tid).order('name'),
      db.from('project').select('id, name, client_id, status, archived_at').eq('tenant_id', tid).order('name'),
      db.from('client').select('id, name, is_internal, archived_at').eq('tenant_id', tid).order('name'),
    ]).then(r => r.map(check));
    return { tasks, members, projects, clients };
  },
  async myOpenCount(tid, meId) {
    const { count, error } = await db.from('task').select('id', { count: 'exact', head: true }).eq('tenant_id', tid).eq('assigned_to', meId).neq('status', 'done');
    if (error) throw error; return count || 0;
  },
  async save(tid, task, prev) {
    const { id } = task, values = pick(task, WRITABLE);
    if ('status' in values) values.done_at = doneAtFor(values.status, prev);
    const q = id ? db.from('task').update(values).eq('tenant_id', tid).eq('id', id)
                 : db.from('task').insert({ ...values, tenant_id: tid, created_by: app().me.id });
    return check(await q.select().single());
  },
  async move(tid, id, { status, position }, prev) {
    return check(await db.from('task').update({ status, position, done_at: doneAtFor(status, prev) }).eq('tenant_id', tid).eq('id', id).select().single());
  },
  async remove(tid, id) { check(await db.from('task').delete().eq('tenant_id', tid).eq('id', id).select('id').single()); },
  /** Minutos cargados en la tarea por todo el equipo (project_usage, con tareas:view o proyectos:view); sin esos permisos, solo los propios. */
  async logged(tid, task) {
    if (!task.project_id) return 0;   // toda hora cuelga de un proyecto: sin proyecto no puede haber horas
    if (app().hasAny(VIEW, 'proyectos:view')) {
      const rows = check(await db.rpc('project_usage', { p_from: '2000-01-01', p_to: addDays(app().today, 366), p_project_ids: [task.project_id] })) || [];
      return A.sum(rows.filter(r => r.task_id === task.id), r => r.minutes);
    }
    const rows = check(await db.from('time_entry').select('id, minutes').eq('tenant_id', tid).eq('task_id', task.id).eq('member_id', app().me.id));
    return A.sum(rows, e => e.minutes);
  },
};

const T = () => table('task');
const demoVisible = t => demoHas(VIEW) || t.assigned_to === demoMeId();
const demoGet = id => { const t = T().get(id); if (!t || !demoVisible(t)) fail('No existe o no tenés acceso.', 'P0002'); return t; };
function demoValidate(t) {
  const title = String(t.title || '').trim();
  if (!title || title.length > 200) fail('El título es obligatorio (hasta 200 caracteres).');
  if (!LABELS.taskStatus[t.status]) fail('Estado de tarea inválido.');
  if (!(t.priority in RANK)) fail('Prioridad inválida.');
  if (t.start_date && t.end_date && t.end_date < t.start_date) fail('La finalización no puede ser anterior al inicio.');
  if (t.estimate_minutes != null && !(Number.isInteger(t.estimate_minutes) && t.estimate_minutes > 0)) fail('La estimación tiene que ser un número de horas mayor a cero.');
  if (t.project_id && !table('project').get(t.project_id)) fail('El proyecto no existe.', 'P0002');
  if (t.assigned_to && !table('member').get(t.assigned_to)) fail('La persona no existe.', 'P0002');
}
const demoApi = {
  async board() {
    await delay(320);
    return {
      tasks: T().list(demoVisible),
      members: table('member').list().map(({ id, name, title, active }) => ({ id, name, title, active })),
      projects: table('project').list().map(({ id, name, client_id, status, archived_at }) => ({ id, name, client_id, status, archived_at })),
      clients: table('client').list().map(({ id, name, is_internal, archived_at }) => ({ id, name, is_internal, archived_at })),
    };
  },
  async myOpenCount() { return T().list(t => t.assigned_to === demoMeId() && t.status !== 'done').length; },
  async save(_, task) {
    await delay();
    requirePerm(MANAGE, NO_EDIT);
    const values = pick(task, WRITABLE);
    const prev = task.id ? demoGet(task.id) : null, next = { ...(prev || EMPTY_TASK), ...values };
    if ('title' in values) next.title = values.title = String(values.title).trim();
    demoValidate(next);
    if ('project_id' in values) values.client_id = values.project_id ? table('project').get(values.project_id).client_id : null;   // trigger de la base
    if ('status' in values) values.done_at = doneAtFor(values.status, prev);
    if (prev) return T().update(task.id, values);
    if (!('position' in values)) values.position = Math.max(0, ...T().list(t => t.status === next.status).map(t => t.position + 1));
    const { id: _id, ...blank } = EMPTY_TASK;
    return T().insert({ ...blank, client_id: null, done_at: null, ...values, created_by: demoMeId() });
  },
  async move(_, id, { status, position }) {
    await delay(150);
    const t = demoGet(id);
    if (!demoHas(MANAGE) && t.assigned_to !== demoMeId()) deny(NO_EDIT);
    if (!LABELS.taskStatus[status] || !Number.isFinite(position)) fail('Estado o posición inválidos.');
    return T().update(id, { status, position, done_at: doneAtFor(status, t) });
  },
  async remove(_, id) {
    await delay(); requirePerm(MANAGE, NO_EDIT); demoGet(id);
    for (const e of table('time_entry').rows()) if (e.task_id === id) e.task_id = null;   // en la base: ON DELETE SET NULL
    T().remove(id);
  },
  async logged(_, task) {
    await delay(120);
    const all = demoHas(VIEW) || demoHas('proyectos:view');   // igual que project_usage; si no, solo las propias
    return A.sum(table('time_entry').list(e => e.task_id === task.id && (all || e.member_id === demoMeId())), e => e.minutes);
  },
};
const api = () => (demo ? demoApi : realApi);

// ---------------------------------------------------------------------------
// Componente
// ---------------------------------------------------------------------------
function tasksPage() {
  return {
    ...helpers, cfg,
    loaded: false, loading: false, busy: false, gen: 0,
    mode: MODES.includes(store.get('gf:taskView')) ? store.get('gf:taskView') : 'board',
    tasks: [], members: [], projects: [], clients: [],
    columns: COLUMNS, priorities: PRIORITIES,
    filters: EMPTY_FILTERS(),
    visible: { pending: 20, in_progress: 20, review: 20, done: 20 }, listVisible: 50,
    sort: { key: 'priority', dir: -1 },
    draft: { ...EMPTY_TASK }, original: { ...EMPTY_TASK }, draftError: '', tried: false, estimateText: '',
    logged: null, loggedFor: null,
    dragId: null, dropCol: null, dropBefore: null, dragJustEnded: false, timer: null,
    // Gantt: escala, agrupación y grupos plegados (se recuerdan); gv es la vista calculada; gDrag, la barra que se está arrastrando
    gantt: { zoom: GANTT_ZOOM[store.get('gf:ganttZoom')] ? store.get('gf:ganttZoom') : 'week',
      group: GANTT_GROUPS.includes(store.get('gf:ganttGroup')) ? store.get('gf:ganttGroup') : 'project', collapsed: {}, mini: store.get('gf:ganttMini') === '1' },
    zooms: Object.entries(GANTT_ZOOM).map(([key, z]) => ({ key, label: z.label })),
    gv: null, gDrag: null, gNudge: {}, openId: null,

    init() {
      const active = () => app().view === 'app' && app().page === 'tasks';
      const maybeLoad = () => { if (active() && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.tasks = []; this.gen++; clearInterval(this.timer);
        if (this.$refs.drawer?.open) this.$refs.drawer.close();
        this.refreshCount(); maybeLoad();
      });
      window.addEventListener('gf:data-changed', e => {
        const t = e.detail?.table;
        if (t === 'time_entry' && this.$refs.drawer?.open && this.draft.id) this.loadLogged(this.draft.id);
        if (e.detail?.source === 'tasks') return;
        if (['task', 'project', 'client', 'member'].includes(t)) this.loaded ? this.refresh(true) : this.refreshCount();
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'tasks' && this.loaded) this.refresh(true); });   // refresco automático del shell
      this.$watch('mode', m => m === 'gantt' && this.ganttAfterRender(() => this.ganttToday(false)));
      if (app().view === 'app') this.refreshCount();
      maybeLoad();
    },

    get me() { return app().me; },
    get isMac() { return app().isMac; },
    get canManage() { return app().has(MANAGE); },
    get canViewAll() { return app().has(VIEW); },
    /** Sin ninguna tarea (y sin filtros): un solo aviso en vez de columnas y métricas vacías. */
    get noTasks() { return this.loaded && !this.loading && !this.tasks.length && !this.activeFilters; },
    canChangeStatus(t) { return this.canManage || (!!t?.id && !!this.me && t.assigned_to === this.me.id); },
    get canLogTime() { return app().has('horas:own') && app().isEnabled('time'); },

    // ---- carga
    async load() {
      this.loaded = true; await this.refresh();
      if (this.mode === 'gantt') this.ganttAfterRender(() => this.ganttToday(false));
    },
    async refresh(quiet = false) {
      if (!app().tenant || !this.me) return;
      const gen = ++this.gen;
      if (!quiet) this.loading = true;
      try {
        const d = await api().board(app().tenant.id, this.me.id);
        if (gen !== this.gen) return;   // respuesta vieja (cambió la persona o hubo otra carga)
        Object.assign(this, { tasks: d.tasks, members: d.members, projects: d.projects, clients: d.clients });
        Alpine.store('counts').tasks = this.myOpenCount || null;
      } catch (e) { if (gen === this.gen && !quiet) app().toast('error', 'No se pudieron cargar las tareas', this.msg(e)); }
      if (gen !== this.gen) return;
      this.loading = false;
      if (this.openId) this.openPending();
    },
    async refreshCount() {
      if (!app().tenant || !this.me) return;
      try { const n = await api().myOpenCount(app().tenant.id, this.me.id); Alpine.store('counts').tasks = n || null; } catch (_) { /* se actualiza al cargar */ }
    },
    openPending() {
      const t = this.tasks.find(x => x.id === this.openId); this.openId = null;
      if (t) { if (!this.$refs.drawer.open) this.openTask(t); }
      else app().toast('info', 'La tarea ya no está', 'Puede que la hayan borrado o que ya no tengas acceso.');
    },

    // ---- datos derivados
    get myOpenCount() { return this.tasks.filter(t => t.status !== 'done' && t.assigned_to === this.me?.id).length; },
    get assignable() { return this.members.filter(m => m.active || m.id === this.draft.assigned_to); },
    get projectChoices() {
      return this.projects.filter(p => (!p.archived_at && !['done', 'cancelled'].includes(p.status)) || p.id === this.draft.project_id)
        .map(p => ({ ...p, label: this.clientName(p.client_id) + ' · ' + p.name }))
        .sort((a, b) => this.isInternal(a.client_id) - this.isInternal(b.client_id) || a.label.localeCompare(b.label));
    },
    get stats() {
      const open = this.tasks.filter(t => t.status !== 'done'), late = open.filter(t => this.isOverdue(t));
      const oldest = late.reduce((m, t) => Math.min(m, dayNum(t.end_date)), Infinity), oos = this.tasks.filter(t => t.out_of_scope);
      return { open: open.length, unassigned: open.filter(t => !t.assigned_to).length, review: open.filter(t => t.status === 'review').length,
        overdue: late.length, oldestLate: late.length ? dayNum(app().today) - oldest : 0, oos: oos.length, oosOpen: oos.filter(t => t.status !== 'done').length };
    },
    get activeFilters() {
      const f = this.filters;
      return !!(f.q || f.clients.length || f.projects.length || f.assignees.length || f.priorities.length || f.statuses.length || f.oos || f.mine || f.quick);
    },
    get filtered() {
      const f = this.filters, q = f.q.trim().toLowerCase();
      return this.tasks.filter(t =>
        (!q || [t.title, t.description, this.projectName(t.project_id), this.clientName(this.clientOf(t)), this.userName(t.assigned_to)].join(' ').toLowerCase().includes(q))
        && (!f.clients.length || f.clients.includes(this.clientOf(t) || ''))
        && (!f.projects.length || f.projects.includes(t.project_id || ''))
        && (!f.assignees.length || f.assignees.includes(t.assigned_to || ''))
        && (!f.priorities.length || f.priorities.includes(t.priority))
        && (!f.statuses.length || f.statuses.includes(t.status))
        && (!f.oos || t.out_of_scope)
        && (!f.mine || t.assigned_to === this.me?.id)
        && (!f.quick || (f.quick === 'open' ? t.status !== 'done' : f.quick === 'overdue' ? this.isOverdue(t) : t.status === f.quick)));
    },
    // En el tablero manda el orden manual (position); a igual posición, la prioridad.
    byStatus(status) { return this.filtered.filter(t => t.status === status).sort((a, b) => (a.position - b.position) || this.cmpTasks(a, b)); },
    cmpTasks(a, b) {
      return (RANK[b.priority] ?? 1) - (RANK[a.priority] ?? 1) || (a.end_date || '').localeCompare(b.end_date || '') || (a.created_at || '').localeCompare(b.created_at || '');
    },
    get sortedList() {
      const { key, dir } = this.sort, st = Object.keys(LABELS.taskStatus);
      const val = t => key === 'title' ? t.title.toLowerCase() : key === 'assignee' ? this.userName(t.assigned_to).toLowerCase() : key === 'due' ? (t.end_date || '')
        : key === 'status' ? st.indexOf(t.status) : key === 'project' ? this.taskWhere(t).toLowerCase() : RANK[t.priority] ?? 1;
      // Las terminadas van al final salvo que se ordene por estado
      const fin = t => key === 'status' ? 0 : t.status === 'done' ? 1 : 0;
      return [...this.filtered].sort((a, b) => { const x = val(a), y = val(b); return fin(a) - fin(b) || (x < y ? -1 : x > y ? 1 : 0) * dir || this.cmpTasks(a, b); });
    },
    openOf(pred) { return this.tasks.filter(t => t.status !== 'done' && pred(t)).length; },
    get clientOptions() {
      // El cliente interno no figura en el filtro de clientes (docs/MODULES.md); sus proyectos siguen en el de proyectos.
      return this.clients.filter(c => !c.is_internal && (!c.archived_at || this.tasks.some(t => this.clientOf(t) === c.id)))
        .map(c => ({ id: c.id, name: c.name, count: this.openOf(t => this.clientOf(t) === c.id) }));
    },
    get projectOptions() {
      const f = this.filters.clients;
      const list = this.projects.filter(p => (!f.length || f.includes(p.client_id)) && (!p.archived_at || this.tasks.some(t => t.project_id === p.id)))
        .map(p => ({ id: p.id, name: p.name, sub: this.clientName(p.client_id), internal: this.isInternal(p.client_id), count: this.openOf(t => t.project_id === p.id) }))
        .sort((a, b) => a.internal - b.internal || a.sub.localeCompare(b.sub) || a.name.localeCompare(b.name));
      return [...list, { id: '', name: 'Sin proyecto', sub: '', count: this.openOf(t => !t.project_id) }];
    },
    get assigneeOptions() {
      return [...this.members.filter(m => m.active || this.tasks.some(t => t.assigned_to === m.id))
        .map(m => ({ id: m.id, name: m.name, count: this.openOf(t => t.assigned_to === m.id) })),
        { id: '', name: 'Sin asignar', count: this.openOf(t => !t.assigned_to) }];
    },
    get statusOptions() { return COLUMNS.map(c => ({ ...c, count: this.tasks.filter(t => t.status === c.key).length })); },
    get dirty() { return JSON.stringify(this.normalize(this.draft)) !== JSON.stringify(this.normalize(this.original)) || this.estimateText.trim() !== this.estimateOrig; },
    get estimateOrig() { return this.original.estimate_minutes ? this.fmtHours(this.original.estimate_minutes) : ''; },
    get canSaveDraft() { return this.draft.id ? this.canChangeStatus(this.original) : this.canManage; },
    get statusOnly() { return !!this.draft.id && !this.canManage; },

    // ---- vista
    isOverdue(t) { return !!t.end_date && t.status !== 'done' && t.end_date < app().today; },
    due(t) {
      if (!t.end_date) return { text: '', cls: '' };
      if (t.status === 'done') return { text: this.fmtShort(t.end_date), cls: '' };
      const d = dayNum(t.end_date) - dayNum(app().today);
      if (d < -1) return { text: `Vencida hace ${-d} días`, cls: 'late' };
      if (d === -1) return { text: 'Venció ayer', cls: 'late' };
      if (d === 0) return { text: 'Vence hoy', cls: 'soon' };
      if (d === 1) return { text: 'Vence mañana', cls: 'soon' };
      if (d < 7) return { text: `En ${d} días`, cls: '' };
      return { text: this.fmtShort(t.end_date), cls: '' };
    },
    priorityLabel(p) { return LABELS.priority[p] || p; },
    statusLabel(s) { return LABELS.taskStatus[s] || s; },
    userName(id) { return this.members.find(u => u.id === id)?.name || 'Sin asignar'; },
    projectName(id) { return this.projects.find(p => p.id === id)?.name || ''; },
    clientOf(t) { return t.client_id || this.projects.find(p => p.id === t.project_id)?.client_id || null; },
    clientName(id) { return this.clients.find(c => c.id === id)?.name || ''; },
    isInternal(id) { return !!this.clients.find(c => c.id === id)?.is_internal; },
    /** «Cliente · Proyecto» (o lo que haya). */
    taskWhere(t) { return [this.clientName(this.clientOf(t)), this.projectName(t.project_id)].filter(Boolean).join(' · '); },
    normalize(t) {
      return { title: (t.title || '').trim(), description: t.description || '', status: t.status, priority: t.priority,
        start_date: t.start_date || null, end_date: t.end_date || null, assigned_to: t.assigned_to || null, project_id: t.project_id || null,
        estimate_minutes: t.estimate_minutes ?? null, out_of_scope: !!t.out_of_scope };
    },
    setMode(m) { this.mode = MODES.includes(m) ? m : 'board'; store.set('gf:taskView', this.mode); },
    toggleQuick(k) { this.filters.quick = this.filters.quick === k ? null : k; },
    toggleIn(list, v) { const i = list.indexOf(v); i < 0 ? list.push(v) : list.splice(i, 1); },
    clearFilters() { Object.assign(this.filters, EMPTY_FILTERS()); },
    sortBy(key) { this.sort = { key, dir: this.sort.key === key ? -this.sort.dir : (key === 'priority' ? -1 : 1) }; },
    endPosition(status, exceptId) { return Math.max(-1, ...this.tasks.filter(t => t.status === status && t.id !== exceptId).map(t => t.position)) + 1; },

    // ---- métodos públicos (docs/MODULES.md)
    /** Abre una tarea por id (o el objeto). Si el tablero no cargó todavía, la abre al terminar. */
    async openTask(idOrTask) {
      const id = typeof idOrTask === 'object' ? idOrTask?.id : idOrTask;
      if (app().page !== 'tasks' && !(await app().go('tasks'))) return;
      if (this.$refs.drawer.open && !(await closeGuarded(this.$refs.drawer))) return;
      const t = this.tasks.find(x => x.id === id);
      if (!t || !this.loaded || this.loading) {
        this.openId = id;
        if (!this.loaded && app().view === 'app') this.load(); else if (this.loaded && !this.loading) this.openPending();
        return;
      }
      this.original = { ...t }; this.draft = { ...t, assigned_to: t.assigned_to || '', project_id: t.project_id || '', description: t.description || '' };
      this.estimateText = this.estimateOrig; this.draftError = ''; this.tried = false;
      this.loadLogged(t.id);
      if (!this.$refs.drawer.open) this.$refs.drawer.showModal();
      guardDialog(this.$refs.drawer, () => this.dirty && this.canSaveDraft);
    },
    /** Abre el panel para crear una tarea, con el proyecto (y estado) elegidos si vienen. */
    async openCreate({ project_id = '', status = 'pending' } = {}) {
      if (app().page !== 'tasks' && !(await app().go('tasks'))) return;
      if (!this.canManage) return app().toast('error', 'Sin permiso', 'No tenés permiso para crear tareas.');
      if (this.$refs.drawer.open && !(await closeGuarded(this.$refs.drawer))) return;
      if (!this.loaded && app().view === 'app') this.load();
      const today = app().today;
      const pid = project_id || (this.filters.projects.length === 1 ? this.filters.projects[0] : '');
      const t = { ...EMPTY_TASK, status: LABELS.taskStatus[status] ? status : 'pending', start_date: today, end_date: addDays(today, 7), project_id: pid || '' };
      this.original = { ...t }; this.draft = { ...t }; this.draftError = ''; this.tried = false; this.estimateText = ''; this.logged = null; this.loggedFor = null;
      if (!this.$refs.drawer.open) this.$refs.drawer.showModal();
      guardDialog(this.$refs.drawer, () => this.dirty && this.canSaveDraft);
      this.$nextTick(() => this.$refs.titleInput?.focus());
    },
    /** Filtra el tablero por cliente y/o proyecto (desde Clientes o Proyectos). */
    async filterBy({ client_id, project_id } = {}) {
      if (app().page !== 'tasks' && !(await app().go('tasks'))) return;
      this.clearFilters();
      if (client_id) this.filters.clients = [client_id];
      if (project_id) this.filters.projects = [project_id];
    },

    // ---- panel de tarea
    async loadLogged(id) {
      this.loggedFor = id; this.logged = null;
      const t = this.tasks.find(x => x.id === id); if (!t) return;
      try { const m = await api().logged(app().tenant.id, t); if (this.loggedFor === id) this.logged = m; } catch (_) { if (this.loggedFor === id) this.logged = null; }
    },
    get timeInfo() {
      const est = Number(this.original.estimate_minutes) || 0, used = Number(this.logged) || 0, p = est ? used / est : 0;
      return { est, used, pct: est ? Math.min(100, Math.round(p * 100)) : 0, pace: !est ? '' : p > 1 ? 'pace-over' : p >= 0.8 ? 'pace-warn' : 'pace-ok',
        text: est ? (used > est ? 'Pasada por ' + this.hoursText(used - est) : 'Quedan ' + this.hoursText(est - used)) : 'Sin estimación' };
    },
    async logHours() {
      const t = this.original;
      if (await app().go('time')) setTimeout(() => instanceOf('time')?.openLog?.({ project_id: t.project_id, task_id: t.id }), 50);   // go() pregunta si hay cambios sin guardar
    },
    startTimer() {
      const t = this.original, time = instanceOf('time');
      if (!time?.startTimer) return app().toast('error', 'No se pudo iniciar el cronómetro', 'El módulo Horas no está disponible.');
      time.startTimer({ project_id: t.project_id, task_id: t.id });
    },
    /** Solo lectura = ni siquiera puede cambiar el estado. */
    get readOnly() { return !!this.draft.id && !this.canChangeStatus(this.original); },
    /** Errores por campo (después de intentar guardar). */
    get errs() {
      if (!this.tried || this.statusOnly) return {};
      const d = this.normalize(this.draft), e = {};
      if (!d.title) e.title = 'Escribí un título para la tarea.';
      if (!d.start_date) e.start_date = 'Elegí la fecha de inicio.';
      if (!d.end_date) e.end_date = 'Elegí la fecha de finalización.';
      else if (d.start_date && d.end_date < d.start_date) e.end_date = 'La finalización no puede ser anterior al inicio.';
      const txt = this.estimateText.trim();
      if (txt) { const m = A.parseDuration(txt); if (m == null || m <= 0) e.estimate = 'No entendí la estimación: escribila como 1:30, 1,5 o 90m.'; }
      return e;
    },
    get errCount() { return Object.keys(this.errs).length; },
    get saveHint() { return this.draft.id && !this.dirty ? 'Sin cambios' : ''; },
    closeDrawer() { return closeGuarded(this.$refs.drawer); },
    focusErr() { focusFirstError(this.$refs.drawer); },
    async saveDraft() {
      if (this.busy) return;   // un segundo clic o Ctrl+Enter mantenido no duplica la tarea
      const d = this.normalize(this.draft);
      this.tried = true;
      if (this.statusOnly) {
        if (!this.canChangeStatus(this.original)) return (this.draftError = NO_EDIT);
      } else {
        if (this.errCount) { this.draftError = ''; this.$nextTick(() => this.focusErr()); return; }
        const txt = this.estimateText.trim();
        d.estimate_minutes = txt ? A.parseDuration(txt) : null;
      }
      this.busy = true; this.draftError = '';
      try {
        const tid = app().tenant.id, prev = this.original, isNew = !this.draft.id;
        let row;
        if (this.statusOnly) {
          if (d.status !== prev.status) row = await api().move(tid, prev.id, { status: d.status, position: this.endPosition(d.status, prev.id) }, prev);
        } else {
          if (isNew || d.status !== prev.status) d.position = this.endPosition(d.status, prev.id);
          row = await api().save(tid, isNew ? d : { id: prev.id, ...d }, prev);
        }
        if (row) { const i = this.tasks.findIndex(x => x.id === row.id); i < 0 ? this.tasks.push(row) : (this.tasks[i] = row); }
        app().toast('success', isNew ? 'Tarea creada' : 'Cambios guardados', d.title || prev.title);
        this.$refs.drawer.close(); changed(); await this.refresh(true);
      } catch (e) { this.draftError = this.msg(e); app().toast('error', 'No se pudo guardar', this.msg(e)); }
      this.busy = false;
    },
    askDelete() { this.$refs.confirm.showModal(); },
    async confirmDelete() {
      this.busy = true;
      try {
        await api().remove(app().tenant.id, this.original.id);
        this.$refs.confirm.close(); this.$refs.drawer.close();
        app().toast('success', 'Tarea eliminada', this.original.title); changed(); await this.refresh(true);
      } catch (e) { this.$refs.confirm.close(); this.draftError = this.msg(e); }
      this.busy = false;
    },

    // ---- arrastre en el tablero (eventos de puntero: funciona igual en todos los navegadores y desde cualquier punto de la tarjeta)
    // Soltar sobre una columna cambia el estado; la altura donde se suelta define el orden (position) dentro de la columna.
    dragStart(e, t) {
      this.dragJustEnded = false;
      if (e.button !== 0 || e.pointerType === 'touch' || !this.canChangeStatus(t)) return;
      const card = e.currentTarget, sx = e.clientX, sy = e.clientY;
      let ghost = null, dx = 0, dy = 0;
      const at = (x, y) => {
        const col = document.elementFromPoint(x, y)?.closest('[data-col]');
        if (!col) return { col: null, before: null };
        const cards = [...col.querySelectorAll('.card-task[data-id]')].filter(c => c.dataset.id !== t.id);
        const next = cards.find(c => { const r = c.getBoundingClientRect(); return y < r.top + r.height / 2; });
        return { col: col.dataset.col, before: next?.dataset.id || null };
      };
      const move = ev => {
        if (!ghost) {
          if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return; // umbral: por debajo es un clic
          const r = card.getBoundingClientRect(); dx = sx - r.left; dy = sy - r.top;
          ghost = card.cloneNode(true); ghost.classList.add('card-ghost'); ghost.classList.remove('dragging');
          ghost.removeAttribute('tabindex'); ghost.removeAttribute('data-id'); ghost.style.width = r.width + 'px';
          ghost.setAttribute('x-ignore', '');   // copia estática: que Alpine no intente inicializar sus directivas
          document.body.append(ghost); document.body.classList.add('is-dragging');
          this.dragId = t.id;
        }
        ev.preventDefault();
        ghost.style.left = (ev.clientX - dx) + 'px'; ghost.style.top = (ev.clientY - dy) + 'px';
        const p = at(ev.clientX, ev.clientY); this.dropCol = p.col; this.dropBefore = p.before;
      };
      const end = (ev, cancel) => {
        window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', abort); window.removeEventListener('keydown', esc, true);
        if (!ghost) return;
        ghost.remove(); document.body.classList.remove('is-dragging');
        this.dragJustEnded = true; // el clic que puede seguir al soltar no abre la tarea (se limpia en el próximo pointerdown)
        const p = cancel ? { col: null } : at(ev.clientX, ev.clientY);
        if (p.col) this.dropOn(p.col, p.before); else { this.dragId = null; this.dropCol = null; this.dropBefore = null; }
      };
      const up = ev => end(ev, false), abort = ev => end(ev, true);
      const esc = ev => { if (ev.key === 'Escape') { ev.stopPropagation(); end(ev, true); } };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', abort); window.addEventListener('keydown', esc, true);
    },
    /** Mueve la tarea arrastrada (o `id`) a la columna `status`, antes de la tarjeta `beforeId` (null = al final). */
    async dropOn(status, beforeId = null, id = this.dragId) {
      const t = this.tasks.find(x => x.id === id); this.dropCol = null; this.dragId = null; this.dropBefore = null;
      if (!t || !LABELS.taskStatus[status]) return;
      if (!this.canChangeStatus(t)) return app().toast('error', 'Sin permiso', NO_EDIT);
      const list = this.byStatus(status).filter(x => x.id !== t.id);
      const i = beforeId ? list.findIndex(x => x.id === beforeId) : -1, idx = i < 0 ? list.length : i;
      if (t.status === status && this.byStatus(status).indexOf(t) === idx) return;   // mismo lugar
      const position = positionBetween(list[idx - 1], list[idx]);
      const prev = { ...t };
      Object.assign(t, { status, position }); // optimista
      try {
        Object.assign(t, await api().move(app().tenant.id, t.id, { status, position }, prev));
        Alpine.store('counts').tasks = this.myOpenCount || null; changed();
      } catch (e) { Object.assign(t, { status: prev.status, position: prev.position }); app().toast('error', 'No se pudo mover la tarea', this.msg(e)); }
    },

    // ---- Gantt
    /** Lo llama un x-effect. La vista se asigna en un microtask: si se escribe mientras Alpine vacía su cola de efectos, el x-if que la muestra no se entera. */
    ganttRebuild() {
      if (this.mode !== 'gantt') return;
      const v = this.buildGantt();
      queueMicrotask(() => { this.gv = v; });
    },
    /** Arma la vista completa (rango, encabezados, líneas y filas). Se recalcula solo cuando cambian las tareas, los filtros, la escala o la agrupación. */
    buildGantt() {
      const zoom = GANTT_ZOOM[this.gantt.zoom] ? this.gantt.zoom : 'week', { px, min } = GANTT_ZOOM[zoom];
      const today = dayNum(app().today), list = this.filtered.filter(t => t.start_date && t.end_date);
      let from = today - 14, to = today + 28;
      for (const t of list) { from = Math.min(from, dayNum(t.start_date)); to = Math.max(to, dayNum(t.end_date)); }
      from -= 7; to = Math.max(to + 14, from + min - 1);
      if (zoom === 'month') { const a = utc(from), b = utc(to); from = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), 1) / 864e5; to = Date.UTC(b.getUTCFullYear(), b.getUTCMonth() + 1, 0) / 864e5; }
      else { from = monday(from); to = monday(to) + 6; }

      // Encabezado en dos filas y líneas verticales de la cuadrícula
      const top = [], bottom = [], lines = [];
      const seg = (arr, key, n, make) => { const last = arr[arr.length - 1]; if (last?.key === key) last.w += px; else arr.push({ key, x: (n - from) * px, w: px, ...make() }); };
      for (let n = from; n <= to; n++) {
        const d = utc(n), y = d.getUTCFullYear(), m = d.getUTCMonth(), dd = d.getUTCDate(), x = (n - from) * px;
        if (zoom === 'month') {
          seg(top, y, n, () => ({ label: String(y) }));
          seg(bottom, y * 12 + m, n, () => ({ label: cap(fmt({ month: 'short' }, n)), today: false }));
          if (dd === 1 && n > from) lines.push({ x, strong: m === 0 });
        } else {
          seg(top, y * 12 + m, n, () => ({ label: cap(fmt({ month: 'long', year: 'numeric' }, n)) }));
          if (zoom === 'day') {
            bottom.push({ key: n, x, w: px, label: String(dd), sub: fmt({ weekday: 'narrow' }, n), weekend: dow(n) % 6 === 0, today: n === today });
            if (n > from) lines.push({ x, strong: dd === 1 });
          } else {
            seg(bottom, monday(n), n, () => ({ label: dd + ' ' + fmt({ month: 'short' }, n), today: false }));
            if (dow(n) === 1 && n > from) lines.push({ x, strong: false });
            if (dd === 1 && n > from) lines.push({ x, strong: true });
          }
        }
      }
      if (zoom !== 'day') { const tx = (today - from) * px; bottom.forEach(b => { b.today = tx >= b.x && tx < b.x + b.w; }); }
      // Tramos angostos de la fila de arriba (p. ej. el mes que queda cortado al principio): etiqueta corta o ninguna, para que no se pise con la siguiente
      if (zoom !== 'month') top.forEach(s => {
        const n = from + s.x / px; s.title = s.label;
        if (s.w < 128) s.label = s.w < 48 ? '' : cap(fmt({ month: 'short' }, n)).replace('.', '') + (s.w >= 72 ? ' ' + String(utc(n).getUTCFullYear()).slice(2) : '');
      });

      // Filas: grupos (con barra resumen) y tareas, ordenadas por inicio
      const sortT = (a, b) => a.start_date.localeCompare(b.start_date) || a.end_date.localeCompare(b.end_date) || this.cmpTasks(a, b);
      const g = GANTT_GROUPS.includes(this.gantt.group) ? this.gantt.group : 'project', rows = [];
      if (g === 'none') list.sort(sortT).forEach(t => rows.push({ kind: 'task', key: t.id, t }));
      else {
        const keyOf = t => (g === 'project' ? t.project_id : g === 'client' ? this.clientOf(t) : t.assigned_to) || '';
        const label = k => g === 'project' ? (k ? this.projectName(k) : 'Sin proyecto') : g === 'client' ? (this.clientName(k) || 'Sin cliente') : this.userName(k);
        const sub = k => g === 'project' && k ? this.clientName(this.projects.find(p => p.id === k)?.client_id) : '';
        const map = new Map();
        for (const t of list) { const k = keyOf(t); map.has(k) ? map.get(k).push(t) : map.set(k, [t]); }
        [...map].map(([k, ts]) => ({ k, ts, label: label(k), sub: sub(k) }))
          .sort((a, b) => (a.k === '') - (b.k === '') || a.sub.localeCompare(b.sub) || a.label.localeCompare(b.label))
          .forEach(({ k, ts, label, sub }) => {
            ts.sort(sortT);
            const s = Math.min(...ts.map(t => dayNum(t.start_date))), e = Math.max(...ts.map(t => dayNum(t.end_date)));
            const id = g + ':' + k, collapsed = !!this.gantt.collapsed[id], done = ts.filter(t => t.status === 'done').length;
            rows.push({ kind: 'group', key: 'g-' + id, id, gid: k, group: g, label, sub, count: ts.length, done, late: ts.filter(t => this.isOverdue(t)).length,
              collapsed, x: (s - from) * px, w: (e - s + 1) * px, range: this.fmtShort(ymd(s)) + ' – ' + this.fmtShort(ymd(e)) });
            if (!collapsed) ts.forEach(t => rows.push({ kind: 'task', key: t.id, t }));
          });
      }
      const sat = (6 - dow(from) + 7) % 7;
      return { zoom, px, from, to, range: this.fmtShort(ymd(from), true) + ' – ' + this.fmtShort(ymd(to), true), width: (to - from + 1) * px, todayX: (today - from) * px + px / 2, top, bottom, lines, rows, count: list.length,
        weekend: zoom === 'month' ? 'none' : `repeating-linear-gradient(90deg, var(--g-weekend) 0 ${2 * px}px, transparent ${2 * px}px ${7 * px}px) ${sat * px}px 0 / auto` };
    },
    /** Geometría de la barra de una tarea (con las fechas provisorias si se está arrastrando). */
    bar(t) {
      const v = this.gv, d = this.gDrag?.id === t.id ? this.gDrag : t;
      const s = dayNum(d.start_date), e = dayNum(d.end_date), today = dayNum(app().today), w = (e - s + 1) * v.px;
      const late = t.status !== 'done' && e < today;
      const over = late ? (today - e) * v.px + v.px / 2 : 0;
      return { x: (s - v.from) * v.px, w, over, late, narrow: w < 96, days: e - s + 1, ds: d.start_date, de: d.end_date };
    },
    barLabel(t) {
      const b = this.bar(t), late = b.late ? ` · vencida hace ${this.plural(dayNum(app().today) - dayNum(b.de), 'día', 'días')}` : '';
      return `${t.title}. ${this.statusLabel(t.status)}, del ${this.fmtShort(b.ds)} al ${this.fmtShort(b.de)} (${this.plural(b.days, 'día', 'días')})${late}. ${this.userName(t.assigned_to)}.`;
    },
    dragTip() { const d = this.gDrag; return d ? `${this.fmtShort(d.start_date)} → ${this.fmtShort(d.end_date)} · ${this.plural(dayNum(d.end_date) - dayNum(d.start_date) + 1, 'día', 'días')}` : ''; },
    setZoom(z) {
      if (!GANTT_ZOOM[z] || z === this.gantt.zoom) return;
      const sc = this.$refs.gscroll, v = this.gv, side = this.ganttSide();
      const center = sc && v ? v.from + (sc.scrollLeft + (sc.clientWidth - side) / 2) / v.px : null;   // se conserva el día del centro
      this.gantt.zoom = z; store.set('gf:ganttZoom', z);
      if (center != null) this.ganttAfterRender(() => { sc.scrollLeft = (center - this.gv.from) * this.gv.px - (sc.clientWidth - side) / 2; });
    },
    setGroup(g) { this.gantt.group = g; store.set('gf:ganttGroup', g); },
    // columna de tareas angosta (solo íconos): el título se lee en la barra, que lo mantiene visible al desplazar
    toggleGanttSide() { this.gantt.mini = !this.gantt.mini; store.set('gf:ganttMini', this.gantt.mini ? '1' : ''); },
    toggleGroup(id) { this.gantt.collapsed[id] = !this.gantt.collapsed[id]; },
    get allCollapsed() { return this.gv?.rows.filter(r => r.kind === 'group').every(r => r.collapsed) ?? false; },
    toggleAllGroups() {
      const fold = !this.allCollapsed;
      this.gv.rows.filter(r => r.kind === 'group').forEach(r => { this.gantt.collapsed[r.id] = fold; });
    },
    ganttSide() { return this.$refs.gscroll?.querySelector('.g-corner')?.offsetWidth || 0; },
    ganttAfterRender(fn) { this.$nextTick(() => requestAnimationFrame(() => this.gv && this.$refs.gscroll && fn())); },
    ganttToday(smooth = true) {
      const sc = this.$refs.gscroll; if (!sc || !this.gv) return;
      sc.scrollTo({ left: Math.max(0, this.gv.todayX - (sc.clientWidth - this.ganttSide()) / 3), behavior: smooth ? 'smooth' : 'auto' });
    },
    ganttPage(dir) { const sc = this.$refs.gscroll; sc?.scrollBy({ left: dir * (sc.clientWidth - this.ganttSide()) * 0.8, behavior: 'smooth' }); },
    /** Lleva la vista a una tarea (por ejemplo, la que quedó fuera de pantalla). */
    ganttReveal(t) {
      const sc = this.$refs.gscroll, b = this.bar(t), side = this.ganttSide();
      if (b.x < sc.scrollLeft || b.x + Math.min(b.w, 200) > sc.scrollLeft + sc.clientWidth - side) sc.scrollTo({ left: Math.max(0, b.x - 48), behavior: 'smooth' });
    },

    // Arrastre de barras: el cuerpo mueve la tarea; los bordes cambian el inicio o el fin. Solo con tareas:manage (la base lo vuelve a validar).
    barDown(e, t) {
      this.dragJustEnded = false;
      if (e.button !== 0 || e.pointerType === 'touch' || !this.canManage) return;   // en pantallas táctiles, tocar abre la tarea y arrastrar desplaza
      const part = e.target.closest('[data-edge]')?.dataset.edge || 'move', sc = this.$refs.gscroll, px = this.gv.px;
      const sx = e.clientX, sl0 = sc.scrollLeft, s0 = dayNum(t.start_date), e0 = dayNum(t.end_date);
      let moved = false, raf = 0, lastX = sx;
      const apply = () => {
        const dd = Math.round((lastX - sx + sc.scrollLeft - sl0) / px);
        let s = s0, en = e0;
        if (part === 'start') s = Math.min(s0 + dd, e0); else if (part === 'end') en = Math.max(e0 + dd, s0); else { s += dd; en += dd; }
        this.gDrag = { id: t.id, part, start_date: ymd(s), end_date: ymd(en) };
      };
      const edgeScroll = () => {   // cerca de los bordes, la línea de tiempo se desplaza sola
        const r = sc.getBoundingClientRect(), left = r.left + this.ganttSide(), step = lastX < left + 40 ? -14 : lastX > r.right - 40 ? 14 : 0;
        if (step) { sc.scrollLeft += step; apply(); }
        raf = requestAnimationFrame(edgeScroll);
      };
      const move = ev => {
        lastX = ev.clientX;
        if (!moved) {
          if (Math.abs(ev.clientX - sx) < 4) return;   // umbral: por debajo es un clic
          moved = true; document.body.classList.add(part === 'move' ? 'is-dragging' : 'is-resizing'); raf = requestAnimationFrame(edgeScroll);
        }
        ev.preventDefault(); apply();
      };
      const end = cancel => {
        window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', abort); window.removeEventListener('keydown', esc, true);
        cancelAnimationFrame(raf); document.body.classList.remove('is-dragging', 'is-resizing');
        if (!moved) return;
        this.dragJustEnded = true;
        const d = this.gDrag; this.gDrag = null;
        if (!cancel && d) this.commitDates(t, d.start_date, d.end_date);
      };
      const up = () => end(false), abort = () => end(true);
      const esc = ev => { if (ev.key === 'Escape') { ev.stopPropagation(); end(true); } };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', abort); window.addEventListener('keydown', esc, true);
    },
    async commitDates(t, start, end, prev = [t.start_date, t.end_date]) {
      if (start === prev[0] && end === prev[1]) { [t.start_date, t.end_date] = prev; return; }
      [t.start_date, t.end_date] = [start, end];   // optimista
      try { Object.assign(t, await api().save(app().tenant.id, { id: t.id, start_date: start, end_date: end }, t)); changed(); }
      catch (e) { [t.start_date, t.end_date] = prev; app().toast('error', 'No se pudieron cambiar las fechas', this.msg(e)); }
    },
    /** Teclado sobre una barra: ←/→ mueve un día; Mayús+←/→ cambia la finalización. Se guarda al dejar de tocar las flechas. */
    barKey(e, t) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); return this.openTask(t); }
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key) || !this.canManage) return;
      e.preventDefault();
      const d = e.key === 'ArrowLeft' ? -1 : 1, s = e.shiftKey ? t.start_date : addDays(t.start_date, d), en = addDays(t.end_date, d);
      if (en < s) return;
      const p = this.gNudge[t.id] ||= { prev: [t.start_date, t.end_date] };
      [t.start_date, t.end_date] = [s, en];
      clearTimeout(p.timer);
      p.timer = setTimeout(() => { delete this.gNudge[t.id]; this.commitDates(t, s, en, p.prev); }, 700);
      this.$nextTick(() => { const el = this.$refs.gscroll?.querySelector(`[data-bar="${t.id}"]`); if (el && document.activeElement !== el) el.focus({ preventScroll: true }); });
    },

    // ---- atajos y búsqueda global
    onKey(e) {
      if (app().page !== 'tasks') return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && this.$refs.drawer.open) { e.preventDefault(); if (this.dirty && this.canSaveDraft && !this.busy) this.saveDraft(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]') || e.target.closest?.('input, textarea, select, [contenteditable]')) return;
      if (e.key === '/') { e.preventDefault(); this.$refs.search.focus(); }
      else if (e.key.toLowerCase() === 'c' && this.canManage) { e.preventDefault(); this.openCreate(); }
      else if (e.key.toLowerCase() === 'v') this.setMode(MODES[(MODES.indexOf(this.mode) + 1) % MODES.length]);
    },
    search(q) {
      if (!this.loaded && app().view === 'app') { this.load(); return []; }
      const list = q ? this.tasks.filter(t => (t.title + ' ' + this.taskWhere(t)).toLowerCase().includes(q))
                     : this.tasks.filter(t => t.status !== 'done' && t.assigned_to === this.me?.id);
      return list.sort((a, b) => this.cmpTasks(a, b)).map(t => ({
        label: t.title, sub: this.taskWhere(t), icon: 'st-' + t.status, cls: 'st-' + t.status,
        run: () => this.openTask(t.id) }));
    },
    commands() {
      const go = fn => async () => { if (await app().go('tasks')) fn(); };
      return [
        this.canManage && { label: 'Crear tarea', icon: 'plus', key: 'C', run: () => this.openCreate() },
        { label: 'Ver tareas como tablero', icon: 'board', run: go(() => this.setMode('board')) },
        { label: 'Ver tareas como lista', icon: 'list', run: go(() => this.setMode('list')) },
        { label: 'Ver tareas como Gantt', icon: 'gantt', run: go(() => this.setMode('gantt')) },
        { label: 'Mis tareas', icon: 'user', run: go(() => { this.clearFilters(); this.filters.mine = true; }) },
        { label: 'Tareas vencidas', icon: 'alert', run: go(() => { this.clearFilters(); this.filters.quick = 'overdue'; }) },
        { label: 'Tareas fuera de alcance', icon: 'target', run: go(() => { this.clearFilters(); this.filters.oos = true; }) },
      ].filter(Boolean);
    },
  };
}

register({
  id: 'tasks', path: 'tareas', label: 'Tareas', icon: 'tasks', group: 'Operación', order: 40,
  permission: ['tareas:view', 'tareas:manage', 'horas:own'], template: '/views/tasks.html', component: tasksPage,
  badge: () => Alpine.store('counts').tasks,
  search: q => instanceOf('tasks')?.search(q) || [],
  commands: () => instanceOf('tasks')?.commands() || [],
});
