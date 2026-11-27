// Módulo Capacidad: planificación semanal del equipo (allocation) contra la capacidad de cada persona, por proyecto,
// con lo cargado de verdad (time_entry) para las semanas pasadas y la actual.
// Reglas (las mismas que la base, docs/DATA-MODEL.md → allocation): week_start siempre lunes, minutes 0–10080,
// único (member_id, project_id, week_start) → upsert. Ver con equipo:view (o la propia), editar con capacidad:manage.
import { app, emitChange, demo, db, check, helpers, register, instanceOf, store, guardDialog, closeGuarded, focusFirstError, shortcutBlocked } from '../core.js';
import { demoDb, table, requirePerm, delay, fail, demoMeId, demoHas } from '../demo/db.js';
import * as A from '../data/agency.js';

const P = { VIEW: 'equipo:view', MANAGE: 'capacidad:manage', H_ALL: 'horas:view_all', H_OWN: 'horas:own' };
export const MAX_WEEK_MIN = 10080;
const COLS = 'id, member_id, project_id, week_start, minutes, note';
const MSG = { noPerm: 'No tenés permiso para planificar.' };

// ================================================================ funciones puras (tests/capacity.test.mjs)
export const akey = (member_id, project_id, week_start) => member_id + '|' + project_id + '|' + week_start;

/** Estado de una celda persona × semana: free (< 70 %), ok (70–94 %), full (95–100 %), over (> capacidad). */
export function cellState(planned, capacity) {
  const p = Number(planned) || 0, c = Number(capacity) || 0;
  if (p > c) return 'over';
  if (!c || !p) return 'free';
  const pct = (p / c) * 100;
  return pct >= 95 ? 'full' : pct >= 70 ? 'ok' : 'free';
}

/** Valida una fila como la base. Devuelve el mensaje de error o null. */
export function validateAllocation(a) {
  if (!a?.member_id) return 'Elegí una persona.';
  if (!a.project_id) return 'Elegí un proyecto.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.week_start || '')) return 'Elegí la semana.';
  if (A.weekStart(a.week_start) !== a.week_start) return 'La semana tiene que empezar un lunes.';
  if (!Number.isInteger(a.minutes) || a.minutes < 0 || a.minutes > MAX_WEEK_MIN) return 'Las horas de una semana van de 0 a 168.';
  return null;
}

/** Qué hacer al escribir en una celda: minutes 0 / vacío = borrar. → 'none' | 'upsert' | 'delete' */
export function planCell(existing, minutes) {
  const m = Number(minutes) || 0, cur = existing ? Number(existing.minutes) || 0 : 0;
  if (m === cur && (existing || !m)) return 'none';
  if (!m) return existing ? 'delete' : 'none';
  return 'upsert';
}

/** Copia la planificación de una semana a otra (por defecto, de todos). Devuelve filas para hacer upsert. */
export function copyWeekPlan(allocations, fromWeek, toWeek, memberIds = null) {
  const only = memberIds ? new Set(memberIds) : null;
  return allocations.filter(a => a.week_start === fromWeek && a.minutes > 0 && (!only || only.has(a.member_id)))
    .map(a => ({ member_id: a.member_id, project_id: a.project_id, week_start: toWeek, minutes: a.minutes }));
}

/** Lunes desde `from` hasta `until` (inclusive), máximo 52. */
export function weeksUntil(from, until) {
  const out = []; let w = A.weekStart(from); const end = A.weekStart(until);
  while (w <= end && out.length < 52) { out.push(w); w = A.addDays(w, 7); }
  return out;
}
/** «Repetir hasta»: la misma asignación en cada semana desde `from` hasta `until`. */
export const repeatPlan = ({ member_id, project_id, minutes }, from, until) => weeksUntil(from, until).map(week_start => ({ member_id, project_id, week_start, minutes }));

/** Semanas (lunes) que caen en un mes, según su lunes. */
export const weeksOfMonth = period => A.weeksFrom(A.addDays(period, 6), 6).filter(w => A.periodOf(w) === period);

/**
 * Reparte `total` minutos entre semanas × personas en bloques de 15 minutos, sin perder minutos (el resto va a las primeras celdas).
 * Devuelve filas { member_id, project_id, week_start, minutes } (solo las que tienen minutos).
 */
export function distribute(total, weeks, memberIds, project_id) {
  const cells = weeks.flatMap(w => memberIds.map(m => ({ member_id: m, project_id, week_start: w, minutes: 0 })));
  if (!cells.length || !(total > 0)) return [];
  const units = Math.floor(total / 15), extra = total - units * 15, base = Math.floor(units / cells.length), rest = units % cells.length;
  cells.forEach((c, i) => { c.minutes = (base + (i < rest ? 1 : 0)) * 15; });
  cells[0].minutes += extra;
  return cells.filter(c => c.minutes > 0);
}

/** Planificado de un proyecto en un mes (semanas cuyo lunes cae en el mes) contra las horas incluidas del retainer. */
export function retainerMonthCheck(project, allocations, period) {
  const planned = A.sum(allocations.filter(a => a.project_id === project.id && A.periodOf(a.week_start) === period), a => a.minutes);
  const included = Number(project.hours_budget_minutes) || 0;
  return { period, planned, included, over: planned > included, pct: included ? (planned / included) * 100 : null };
}

/** Horas cargadas por persona y semana: { 'member|week': minutos }. */
export function realByMemberWeek(entries) {
  const out = {};
  for (const e of entries || []) { const k = e.member_id + '|' + A.weekStart(e.date); out[k] = (out[k] || 0) + (Number(e.minutes) || 0); }
  return out;
}

/** Proyectos donde se puede planificar en una semana: activos, sin archivar y que no terminaron antes. */
export const plannable = (p, week) => !!p && !p.archived_at && p.status === 'active' && (!p.end_on || p.end_on >= week) && (!p.start_on || p.start_on <= A.addDays(week, 6));

/** Texto de horas para planificar (decimal, como se planifica): «32» o «28,5». Sin la «h»: el que lo usa la agrega. */
export const hText = min => helpers.num((Math.round(Number(min) || 0)) / 60, 2);

// ================================================================ datos
const realApi = {
  async refs(tid) {
    const [members, clients, projects] = await Promise.all([
      db.from(app().memberTable).select('id, name, title, weekly_capacity_minutes, active, auth_user_id').eq('tenant_id', tid).eq('kind', 'human').order('name').then(check),   // sin los agentes de IA
      db.from('client').select('id, name, is_internal').eq('tenant_id', tid).order('name').then(check),
      db.from('project').select('id, client_id, name, kind, status, archived_at, hours_budget_minutes, start_on, end_on').eq('tenant_id', tid).order('name').then(check),
    ]);
    return { members, clients, projects };
  },
  async allocations(tid, from, to) {
    return check(await db.from('allocation').select(COLS).eq('tenant_id', tid).gte('week_start', from).lte('week_start', to).limit(10000));
  },
  /** Horas reales: solo columnas explícitas (las de tarifa no se pueden leer). La RLS deja ver todas con horas:view_all o las propias. */
  async entries(tid, from, to) {
    if (!app().has(P.H_ALL) && !app().has(P.H_OWN)) return null;
    return check(await db.from('time_entry').select('member_id, project_id, date, minutes').eq('tenant_id', tid).gte('date', from).lte('date', to).limit(20000));
  },
  async apply(ops) {
    const tid = app().tenant.id, up = ops.filter(o => o.minutes > 0), del = ops.filter(o => !(o.minutes > 0));
    let saved = [];
    if (up.length) saved = check(await db.from('allocation').upsert(up.map(o => ({ tenant_id: tid, member_id: o.member_id, project_id: o.project_id, week_start: o.week_start, minutes: o.minutes })),
      { onConflict: 'member_id,project_id,week_start' }).select(COLS));
    for (const o of del) check(await db.from('allocation').delete().eq('tenant_id', tid).eq('member_id', o.member_id).eq('project_id', o.project_id).eq('week_start', o.week_start).select('id'));
    return { saved, deleted: del.map(o => akey(o.member_id, o.project_id, o.week_start)) };
  },
};

const demoCanSee = memberId => demoHas(P.VIEW) || memberId === demoMeId();
const demoApi = {
  async refs() {
    await delay(160);
    return {
      members: table('member').list(m => m.kind !== 'ai').map(({ id, name, title, weekly_capacity_minutes, active, auth_user_id }) => ({ id, name, title, weekly_capacity_minutes, active, auth_user_id })),
      clients: table('client').list().map(({ id, name, is_internal }) => ({ id, name, is_internal })),
      projects: table('project').list().map(({ id, client_id, name, kind, status, archived_at, hours_budget_minutes, start_on, end_on }) =>
        ({ id, client_id, name, kind, status, archived_at, hours_budget_minutes, start_on, end_on })),
    };
  },
  async allocations(_, from, to) {
    await delay(180);
    return table('allocation').list(a => a.week_start >= from && a.week_start <= to && demoCanSee(a.member_id)).map(({ id, member_id, project_id, week_start, minutes, note }) => ({ id, member_id, project_id, week_start, minutes, note }));
  },
  async entries(_, from, to) {
    await delay(120);
    const all = demoHas(P.H_ALL); if (!all && !demoHas(P.H_OWN)) return null;
    const me = demoMeId();
    return demoDb.time_entry.filter(e => e.date >= from && e.date <= to && (all || e.member_id === me)).map(({ member_id, project_id, date, minutes }) => ({ member_id, project_id, date, minutes }));
  },
  /** Todo o nada: se valida todo antes de tocar la tabla. */
  async apply(ops) {
    await delay();
    requirePerm(P.MANAGE, MSG.noPerm);
    for (const o of ops) {
      const err = validateAllocation({ ...o, minutes: o.minutes || 0 }); if (err) fail(err);
      if (!table('member').get(o.member_id)) fail('La persona no existe o no tenés acceso.', 'P0002');
      const p = table('project').get(o.project_id); if (!p) fail('El proyecto no existe o no tenés acceso.', 'P0002');
      if (o.minutes > 0 && (p.archived_at || p.status === 'cancelled')) fail('No se puede planificar en un proyecto archivado o cancelado.');
    }
    const rows = table('allocation').rows(), saved = [], deleted = [];
    for (const o of ops) {
      const i = rows.findIndex(a => a.member_id === o.member_id && a.project_id === o.project_id && a.week_start === o.week_start);
      if (o.minutes > 0) {
        if (i >= 0) { rows[i].minutes = o.minutes; saved.push({ ...rows[i] }); }
        else saved.push(table('allocation').insert({ member_id: o.member_id, project_id: o.project_id, week_start: o.week_start, minutes: o.minutes, note: null }));
      } else if (i >= 0) { rows.splice(i, 1); deleted.push(akey(o.member_id, o.project_id, o.week_start)); }
    }
    return { saved: saved.map(({ id, member_id, project_id, week_start, minutes, note }) => ({ id, member_id, project_id, week_start, minutes, note })), deleted };
  },
};
const api = () => (demo ? demoApi : realApi);

// ================================================================ componente
const SPANS = [4, 6, 8];
const STATE_TEXT = { free: 'Con lugar', ok: 'Bien ocupada', full: 'Completa', over: 'Sobreasignada' };
// Ícono por estado, de la misma familia circular y todos de trazo (Lucide): ◌ con lugar · ✓ en círculo bien ocupada · ◎ completa · ⚠ sobreasignada
const CAP_ICON = { free: 'circle-dashed', ok: 'circle-check', full: 'target', over: 'alert' };
/** Tono del .state de cada celda: Con lugar va sin tono (gris). */
const STATE_TONE = { free: null, ok: 'ok', full: 'info', over: 'over' };
const blankTool = () => ({ kind: 'copy', scope: 'all', member_id: '', target: '', project_id: '', from: '', until: '', hours: '', period: '', people: [], error: '', errs: {}, busy: false });

function capacityPage() {
  return {
    ...helpers, SPANS, STATE_TEXT, STATE_TONE, CAP_ICON, hText,
    addWeek(w, n) { return w ? A.addDays(w, 7 * n) : ''; },
    weekCount(a, b) { return weeksUntil(a, b).length; },
    loaded: false, loading: false, loadError: '', busy: false, gen: 0,
    tab: ['team', 'projects'].includes(store.get('capTab')) ? store.get('capTab') : 'team',
    span: SPANS.includes(Number(store.get('capSpan'))) ? Number(store.get('capSpan')) : 6,
    start: '', mWeek: 0, showReal: store.get('capReal', '1') === '1',
    members: [], clients: [], projects: [], allocs: [], real: null,
    byKey: {}, cap: {}, psum: {}, extra: {}, expanded: {}, addSel: {}, savingKey: '', flash: '',
    tool: blankTool(), toolSnap: '',

    init() {
      this.start = A.weekStart(app().today);
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'capacity' && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => { this.loaded = false; this.allocs = []; this.real = null; this.extra = {}; this.expanded = {}; this.reindex(); maybeLoad(); });
      window.addEventListener('gf:data-changed', e => {
        const t = e.detail?.table; if (e.detail?.source === 'capacity') return;
        if (['allocation', 'member', 'project', 'client', 'time_entry'].includes(t)) { if (app().page === 'capacity' && this.loaded) this.load(true); else this.loaded = false; }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'capacity' && this.loaded) this.load(true); });   // refresco automático del shell
      this.$watch('tab', t => store.set('capTab', t));
      this.$watch('span', n => { store.set('capSpan', String(n)); if (this.mWeek >= n) this.mWeek = 0; this.loaded && this.loadPlan(); });
      this.$watch('start', () => this.loaded && this.loadPlan());
      this.$watch('showReal', v => store.set('capReal', v ? '1' : '0'));
      maybeLoad();
    },

    // ---------------------------------------------------------------- permisos
    get meId() { return app().me?.id; },
    get canManage() { return app().has(P.MANAGE); },
    get canViewTeam() { return app().has(P.VIEW); },

    // ---------------------------------------------------------------- semanas
    get weeks() { return A.weeksFrom(this.start || A.weekStart(app().today), this.span); },
    get thisWeek() { return A.weekStart(app().today); },
    get isTodayVisible() { return this.weeks.includes(this.thisWeek); },
    get rangeLabel() { const w = this.weeks; return w.length ? this.fmtShort(w[0]) + ' – ' + this.fmtShort(A.addDays(w[w.length - 1], 6)) : ''; },
    get months() { return [...new Set(this.weeks.map(A.periodOf))]; },
    weekHead(w) { return this.fmtShort(w); },
    weekSub(w) { return w === this.thisWeek ? 'Esta semana' : w < this.thisWeek ? 'Pasada' : ''; },
    isPast(w) { return w <= this.thisWeek; },
    goWeek(n) { this.start = n === 0 ? this.thisWeek : A.addDays(this.start, 7 * n); if (n === 0) this.mWeek = 0; },
    get mW() { return this.weeks[this.mWeek] || this.weeks[0]; },

    // ---------------------------------------------------------------- carga
    async load(silent = false) {
      this.loaded = true; if (!silent) this.loading = true; this.loadError = '';
      try {
        Object.assign(this, await api().refs(app().tenant.id)); this.projects = A.withClientArchive(this.projects, this.clients);
        await this.loadPlan();
      } catch (e) { this.loadError = 'No se pudo cargar la capacidad: ' + this.msg(e); }
      this.loading = false;
    },
    async loadPlan() {
      const g = ++this.gen, w = this.weeks, tid = app().tenant?.id; if (!tid) return;
      // meses completos: el chequeo «planificado del mes vs incluido» usa todas las semanas del mes
      const from = A.weekStart(A.periodOf(w[0])), to = A.periodEnd(A.periodOf(w[w.length - 1]));
      const realTo = A.addDays(w[w.length - 1], 6) < app().today ? A.addDays(w[w.length - 1], 6) : app().today;
      this.busy = true;
      try {
        const [allocs, real] = await Promise.all([api().allocations(tid, from, to), !app().hoursOn ? Promise.resolve(null) : w[0] <= app().today ? api().entries(tid, w[0], realTo).catch(() => null) : Promise.resolve([])]);   // sin el módulo Horas no hay «real» que superponer
        if (g !== this.gen) return;
        this.allocs = allocs; this.real = real ? realByMemberWeek(real) : null; this.realAll = app().has(P.H_ALL);
        this.reindex();
      } catch (e) { if (g === this.gen) this.loadError = 'No se pudo cargar la planificación: ' + this.msg(e); }
      if (g === this.gen) this.busy = false;
    },
    reindex() {
      const byKey = {}, psum = {};
      for (const a of this.allocs) {
        byKey[akey(a.member_id, a.project_id, a.week_start)] = a;
        psum[a.project_id + '|' + a.week_start] = (psum[a.project_id + '|' + a.week_start] || 0) + a.minutes;
      }
      const grid = A.capacityGrid(this.rows, this.allocs, this.weeks), cap = {};
      for (const [mid, row] of grid) cap[mid] = Object.fromEntries(row);
      this.byKey = byKey; this.psum = psum; this.cap = cap;
    },

    // ---------------------------------------------------------------- referencias
    memberById(id) { return this.members.find(m => m.id === id); },
    projectById(id) { return this.projects.find(p => p.id === id); },
    clientOf(p) { return p && this.clients.find(c => c.id === p.client_id); },
    isInternal(p) { return !!this.clientOf(p)?.is_internal; },
    projectName(id) { return this.projectById(id)?.name || 'Proyecto'; },
    clientLabel(id) { const p = this.projectById(id), c = this.clientOf(p); return c?.is_internal ? 'Interno' : c?.name || ''; },
    sortProjects(list) { return [...list].sort((a, b) => this.isInternal(a) - this.isInternal(b) || (this.clientOf(a)?.name || '').localeCompare(this.clientOf(b)?.name || '', 'es') || a.name.localeCompare(b.name, 'es')); },
    /** Personas que se ven: activas y con la invitación aceptada; sin equipo:view, solo la propia. */
    get rows() {
      const list = A.capacityMembers(this.members).filter(m => this.canViewTeam || m.id === this.meId);
      return list.sort((a, b) => a.name.localeCompare(b.name, 'es'));
    },
    get onlyOwn() { return !this.canViewTeam; },
    get planProjects() { return this.sortProjects(this.projects.filter(p => plannable(p, this.weeks[0]) || this.weeks.some(w => plannable(p, w)))); },
    get projectGroups() {
      const groups = [];
      for (const p of this.planProjects) {
        const label = this.clientLabel(p.id) || 'Sin cliente'; let g = groups.find(x => x.label === label);
        if (!g) groups.push(g = { label, projects: [] }); g.projects.push(p);
      }
      return groups;
    },
    isMonthlyP(p) { return p.kind === 'retainer'; },
    get retainers() { return this.planProjects.filter(p => p.kind === 'retainer' && !this.isInternal(p)); },

    // ---------------------------------------------------------------- celdas persona × semana
    c(mid, w) { return this.cap[mid]?.[w] || { planned: 0, capacity: Number(this.memberById(mid)?.weekly_capacity_minutes) || 0, free: 0, over: false }; },
    st(mid, w) { const x = this.c(mid, w); return cellState(x.planned, x.capacity); },
    fill(mid, w) { const x = this.c(mid, w); return x.capacity ? Math.min(100, (x.planned / x.capacity) * 100) : x.planned ? 100 : 0; },
    realMin(mid, w) { return this.real && this.isPast(w) && (this.realAll || mid === this.meId) ? this.real[mid + '|' + w] || 0 : null; },
    hasReal(mid, w) { return this.showReal && this.realMin(mid, w) != null; },
    realPos(mid, w) { const x = this.c(mid, w), r = this.realMin(mid, w) || 0; return x.capacity ? Math.min(100, (r / x.capacity) * 100) : 0; },
    cellTitle(mid, w) {
      const x = this.c(mid, w), m = this.memberById(mid), r = this.realMin(mid, w);
      return `${m?.name || ''}, semana del ${this.fmtShort(w)}: ${this.hoursText(x.planned)} planificadas de ${this.hoursText(x.capacity)} (${STATE_TEXT[this.st(mid, w)].toLowerCase()})`
        + (r != null ? `. Cargadas: ${this.hoursText(r)}` : '');
    },
    freeText(mid, w) { const x = this.c(mid, w); return x.over ? this.hoursText(x.planned - x.capacity) + ' de más' : this.hoursText(x.capacity - x.planned) + ' libres'; },
    overCount(w) { return this.rows.filter(m => this.c(m.id, w).over).length; },
    total(w) {
      const capacity = A.sum(this.rows, m => this.c(m.id, w).capacity), planned = A.sum(this.rows, m => this.c(m.id, w).planned);
      return { capacity, planned, free: capacity - planned, pct: capacity ? Math.round((planned / capacity) * 100) : 0 };
    },
    get kpi() { const w = this.weeks.includes(this.thisWeek) ? this.thisWeek : this.weeks[0]; return { week: w, ...this.total(w), over: this.overCount(w) }; },

    // ---------------------------------------------------------------- filas por proyecto (al expandir)
    toggle(mid) { this.expanded = { ...this.expanded, [mid]: !this.expanded[mid] }; },
    memberProjects(mid) {
      const ids = new Set(this.extra[mid] || []);
      for (const a of this.allocs) if (a.member_id === mid && this.weeks.includes(a.week_start)) ids.add(a.project_id);
      return this.sortProjects([...ids].map(id => this.projectById(id)).filter(Boolean));
    },
    rowTotal(mid, pid) { return A.sum(this.weeks, w => this.byKey[akey(mid, pid, w)]?.minutes || 0); },
    addOptions(mid) { const have = new Set(this.memberProjects(mid).map(p => p.id)); return this.projectGroups.map(g => ({ ...g, projects: g.projects.filter(p => !have.has(p.id)) })).filter(g => g.projects.length); },
    addProjectRow(mid) {
      const pid = this.addSel[mid]; if (!pid) return;
      this.extra = { ...this.extra, [mid]: [...new Set([...(this.extra[mid] || []), pid])] };
      this.addSel = { ...this.addSel, [mid]: '' };
      this.$nextTick(() => document.querySelector(`[data-module="capacity"] [data-grid]:not([hidden]) input[data-m="${mid}"][data-p="${pid}"]:not(:disabled)`)?.focus());
    },
    removeExtra(mid, pid) { this.extra = { ...this.extra, [mid]: (this.extra[mid] || []).filter(x => x !== pid) }; },
    isExtra(mid, pid) { return !this.rowTotal(mid, pid) && (this.extra[mid] || []).includes(pid); },
    cellVal(mid, pid, w) { const a = this.byKey[akey(mid, pid, w)]; return a?.minutes ? hText(a.minutes) : ''; },
    cellAria(mid, pid, w) { return `${this.memberById(mid)?.name || ''}, ${this.projectName(pid)}, semana del ${this.fmtShort(w)}`; },
    async editCell(mid, pid, w, el) {
      const raw = el.value.trim(), key = akey(mid, pid, w), cur = this.byKey[key];
      if (!this.canManage) { el.value = this.cellVal(mid, pid, w); return app().toast('error', 'Solo lectura', MSG.noPerm); }
      const min = raw === '' ? 0 : A.parseDuration(raw);
      if (min == null || min > MAX_WEEK_MIN) {
        el.value = this.cellVal(mid, pid, w);
        return app().toast('error', min == null ? 'No entendí «' + raw + '»' : 'Demasiadas horas para una semana', 'Escribí las horas de la semana: 8, 7:30 o 12,5 (máximo 168 h).');
      }
      const action = planCell(cur, min);
      if (action === 'none') { el.value = this.cellVal(mid, pid, w); return; }
      this.savingKey = key;
      const ok = await this.applyOps([{ member_id: mid, project_id: pid, week_start: w, minutes: action === 'delete' ? 0 : min }]);
      if (!ok) el.value = this.cellVal(mid, pid, w);
      this.savingKey = '';
    },
    cellKey(ev) {
      const el = ev.target;
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); el.value = el.dataset.orig ?? el.value; el.blur(); return; }
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const scope = el.closest('[data-grid]'), all = [...scope.querySelectorAll('input.cap-in:not(:disabled)')], same = all.filter(x => x.dataset.w === el.dataset.w);
        const next = same[same.indexOf(el) + 1]; next ? next.focus() : el.blur();
      }
    },

    /** Escribe y actualiza la grilla con lo que devolvió la base. */
    async applyOps(ops) {
      if (!ops.length) return true;
      try {
        const { saved, deleted } = await api().apply(ops);
        const gone = new Set(deleted), touched = new Set(saved.map(a => akey(a.member_id, a.project_id, a.week_start)));
        this.allocs = [...this.allocs.filter(a => { const k = akey(a.member_id, a.project_id, a.week_start); return !gone.has(k) && !touched.has(k); }), ...saved];
        this.reindex(); emitChange('allocation', 'capacity');
        return true;
      } catch (e) { app().toast('error', 'No se pudo guardar la planificación', this.msg(e)); if (this.$refs.toolDlg?.open) this.tool.error = this.msg(e); return false; }
    },

    // ---------------------------------------------------------------- proyectos × semanas
    get projectRows() { return this.planProjects.filter(p => this.weeks.some(w => this.psum[p.id + '|' + w]) || (p.kind === 'retainer' && !this.isInternal(p))); },
    pw(pid, w) { return this.psum[pid + '|' + w] || 0; },
    prow(pid) { return A.sum(this.weeks, w => this.pw(pid, w)); },
    monthChecks(p) {
      if (p.kind !== 'retainer' || this.isInternal(p) || !p.hours_budget_minutes) return [];
      return this.months.filter(per => A.retainerRunsIn(p, per)).map(per => retainerMonthCheck(p, this.allocs, per));
    },
    monthName(per) { return new Intl.DateTimeFormat('es-AR', { month: 'short', timeZone: 'UTC' }).format(A.dayNum(per) * 864e5).replace('.', ''); },
    peopleOn(pid, w) { return this.rows.filter(m => this.byKey[akey(m.id, pid, w)]).map(m => `${m.name}: ${this.hoursText(this.byKey[akey(m.id, pid, w)].minutes)}`).join('\n'); },
    get overRetainers() { return this.retainers.filter(p => this.monthChecks(p).some(x => x.over)).length; },

    // ---------------------------------------------------------------- foco desde las alertas
    async focusMember(member_id) {
      if (app().page !== 'capacity') app().go('capacity');
      this.tab = 'team';
      if (!this.loaded) await this.load(); else if (this.loading) await new Promise(r => { const t = setInterval(() => { if (!this.loading) { clearInterval(t); r(); } }, 50); });
      if (!this.isTodayVisible) { this.start = this.thisWeek; await this.loadPlan(); }
      const overIdx = this.weeks.findIndex(w => this.c(member_id, w).over);
      this.mWeek = overIdx >= 0 ? overIdx : Math.max(0, this.weeks.indexOf(this.thisWeek));
      this.expanded = { ...this.expanded, [member_id]: true };
      this.flash = member_id;
      await this.$nextTick();
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-module="capacity"] [data-grid]:not([hidden]) [data-member="${member_id}"]`);
        if (el && el.offsetParent !== null) el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        else document.querySelectorAll(`[data-module="capacity"] [data-member="${member_id}"]`).forEach(x => x.offsetParent && x.scrollIntoView({ block: 'center' }));
      });
      clearTimeout(this._flashT); this._flashT = setTimeout(() => { this.flash = ''; }, 2400);
      if (!this.memberById(member_id) || !this.rows.some(m => m.id === member_id)) app().toast('info', 'No ves a esa persona', 'Está inactiva o no tenés permiso para ver su planificación.');
    },

    // ---------------------------------------------------------------- herramientas
    openTool(kind, preset = {}) {
      if (!this.canManage) return app().toast('error', 'Solo lectura', MSG.noPerm);
      const t = blankTool(), w0 = this.isTodayVisible ? this.thisWeek : this.weeks[0];
      Object.assign(t, { kind, target: A.addDays(w0, 7), from: w0, until: A.addDays(w0, 7 * 7), period: A.periodOf(A.addDays(w0, 6)) }, preset);
      if (kind === 'retainer') { t.project_id ||= this.retainers[0]?.id || ''; this.fillRetainer(t); }
      this.tool = t; this.toolSnap = this.toolKey;
      this.$refs.toolDlg.showModal();
      guardDialog(this.$refs.toolDlg, () => this.toolKey !== this.toolSnap);
    },
    get toolKey() { const t = this.tool; return JSON.stringify([t.scope, t.member_id, t.target, t.project_id, t.from, t.until, t.hours, t.period, t.people]); },
    closeTool() { return closeGuarded(this.$refs.toolDlg); },
    focusToolErr() { focusFirstError(this.$refs.toolDlg); },
    get toolErrCount() { return Object.keys(this.tool.errs || {}).length; },
    /** Marca los campos con error, lleva el foco al primero y corta. */
    toolFail(errs) { this.tool.errs = errs; this.$nextTick(() => this.focusToolErr()); return false; },
    fillRetainer(t = this.tool) {
      const p = this.projectById(t.project_id);
      t.hours = p?.hours_budget_minutes ? hText(p.hours_budget_minutes) : '';
      // por defecto, quienes ya tienen horas planificadas en ese proyecto en el mes
      const weeks = weeksOfMonth(t.period), ids = new Set(this.allocs.filter(a => a.project_id === t.project_id && weeks.includes(a.week_start)).map(a => a.member_id));
      t.people = this.rows.filter(m => ids.has(m.id)).map(m => m.id);
    },
    get toolWeeks() { const out = []; for (let i = -8; i <= 26; i++) out.push(A.addDays(this.thisWeek, i * 7)); return out; },
    get toolPeriods() { const p = A.periodOf(app().today); return [-1, 0, 1, 2, 3].map(n => A.addMonths(p, n)); },
    periodLabel(per) { return new Intl.DateTimeFormat('es-AR', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(A.dayNum(per) * 864e5); },
    togglePerson(id) { const t = this.tool; t.people = t.people.includes(id) ? t.people.filter(x => x !== id) : [...t.people, id]; },
    get retainerPreview() {
      const t = this.tool, min = A.parseDuration(t.hours), weeks = weeksOfMonth(t.period);
      if (!t.project_id || !min || !t.people.length) return { weeks, rows: [], min: min || 0, others: 0 };
      const rows = distribute(min, weeks, t.people, t.project_id);
      const others = A.sum(this.allocs.filter(a => a.project_id === t.project_id && weeks.includes(a.week_start) && !t.people.includes(a.member_id)), a => a.minutes);
      return { weeks, rows, min, others, per: Object.fromEntries(t.people.map(id => [id, A.sum(rows.filter(r => r.member_id === id), r => r.minutes)])) };
    },
    async runTool() {
      const t = this.tool; t.error = ''; t.errs = {};
      let ops = [];
      try {
        if (t.kind === 'copy') {
          if (!t.target) return this.toolFail({ target: 'Elegí la semana a completar.' });
          if (t.scope === 'member' && !t.member_id) return this.toolFail({ member_id: 'Elegí la persona.' });
          const prev = A.addDays(t.target, -7), ids = t.scope === 'member' ? [t.member_id] : this.rows.map(m => m.id);
          t.busy = true;
          const src = await api().allocations(app().tenant.id, prev, prev);
          ops = copyWeekPlan(src, prev, t.target, ids).filter(o => plannable(this.projectById(o.project_id), t.target));
          if (!ops.length) { t.busy = false; return (t.error = 'La semana del ' + this.fmtShort(prev) + ' no tiene horas planificadas para copiar.'); }
        } else if (t.kind === 'repeat') {
          const min = A.parseDuration(t.hours);
          const errs = {};
          if (!t.member_id) errs.member_id = 'Elegí la persona.';
          if (!t.project_id) errs.project_id = 'Elegí el proyecto.';
          if (min == null || min < 1 || min > MAX_WEEK_MIN) errs.hours = 'Escribí las horas por semana: 8, 7:30 o 12,5 (máximo 168 h).';
          if (!t.until || t.until < t.from) errs.until = '«Hasta» tiene que ser igual o posterior a «Desde».';
          else if (A.dayNum(t.until) - A.dayNum(t.from) >= 52 * 7) errs.until = 'Se puede repetir hasta 52 semanas por vez.';
          if (Object.keys(errs).length) return this.toolFail(errs);
          ops = repeatPlan({ member_id: t.member_id, project_id: t.project_id, minutes: min }, t.from, t.until);
          const p = this.projectById(t.project_id); if (p?.end_on) ops = ops.filter(o => o.week_start <= p.end_on);
          if (!ops.length) return (t.error = 'El proyecto termina antes de esa semana.');
        } else {
          const pv = this.retainerPreview;
          const errs = {};
          if (!t.project_id) errs.project_id = 'Elegí el proyecto mensual.';
          if (!pv.min) errs.hours = 'Escribí las horas del mes a repartir: 40 o 37:30.';
          if (!t.people.length) errs.people = 'Elegí al menos una persona.';
          if (Object.keys(errs).length) return this.toolFail(errs);
          // quienes se eligieron quedan con exactamente lo repartido (las semanas sin horas se borran)
          const have = new Set(pv.rows.map(r => akey(r.member_id, r.project_id, r.week_start)));
          ops = [...pv.rows, ...this.allocs.filter(a => a.project_id === t.project_id && pv.weeks.includes(a.week_start) && t.people.includes(a.member_id) && !have.has(akey(a.member_id, a.project_id, a.week_start)))
            .map(a => ({ member_id: a.member_id, project_id: a.project_id, week_start: a.week_start, minutes: 0 }))];
        }
        t.busy = true;
        const ok = await this.applyOps(ops);
        t.busy = false;
        if (!ok) return;
        this.$refs.toolDlg.close();
        const n = ops.filter(o => o.minutes > 0).length;
        app().toast('success', t.kind === 'copy' ? 'Semana copiada' : t.kind === 'repeat' ? 'Asignación repetida' : 'Proyecto mensual planificado',
          this.plural(n, 'asignación guardada', 'asignaciones guardadas') + '.');
        if (t.kind === 'copy' && !this.weeks.includes(t.target)) this.start = t.target;
      } catch (e) { t.busy = false; t.error = this.msg(e); app().toast('error', 'No se pudo guardar la planificación', this.msg(e)); }
    },

    // ---------------------------------------------------------------- atajos y paleta
    onKey(e) {
      if (app().page !== 'capacity' || !this.loaded) return;
      if (shortcutBlocked(e)) return;
      if (e.key === '[') { e.preventDefault(); this.goWeek(-1); }
      else if (e.key === ']') { e.preventDefault(); this.goWeek(1); }
    },
    commands() {
      const go = fn => () => { app().go('capacity'); requestAnimationFrame(() => setTimeout(fn, this.loaded ? 0 : 400)); };
      const list = [{ label: 'Planificar capacidad', icon: 'gauge', run: go(() => { this.tab = 'team'; }) }];
      if (app().has(P.MANAGE)) list.push(
        { label: 'Copiar la semana anterior (capacidad)', icon: 'copy', run: go(() => this.openTool('copy')) },
        { label: 'Planificar un proyecto mensual', icon: 'repeat', run: go(() => this.openTool('retainer')) });
      return list;
    },
  };
}

register({
  id: 'capacity', path: 'capacidad', label: 'Capacidad', icon: 'gauge', group: 'Operación', order: 55,
  permission: ['equipo:view', 'capacidad:manage'], template: '/views/capacity.html', component: capacityPage,
  commands: () => instanceOf('capacity')?.commands() || [{ label: 'Planificar capacidad', icon: 'gauge', run: () => Alpine.store('app').go('capacity') }],
});
