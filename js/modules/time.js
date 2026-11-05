// Módulo Horas: cronómetro, carga rápida, planilla semanal, lista con filtros y CSV, y utilización del equipo.
// Reglas (las mismas que la base, docs/DATA-MODEL.md → time_entry): 1–1440 minutos por entrada, fecha ≤ hoy, proyecto obligatorio y activo
// (ni archivado ni cancelado), sin horas:manage_all solo las propias, las horas facturadas (invoice_id) no se tocan.
// Los snapshots de costo y tarifa los pone un trigger en la base; en la demo se copian de la persona. El cronómetro vive en localStorage.
// Semanas (timesheet): «Enviar semana», aprobar / rechazar (horas:manage_all) y semanas bloqueadas (js/data/timesheets.js, los mismos textos
// que la base). «Del calendario»: eventos de la dirección iCal de cada persona (Edge Function calendar-events). «Proponer mi semana».
import { demo, db, check, helpers, register, instanceOf, store, dayIn, guardDialog, closeGuarded, focusFirstError } from '../core.js';
import { demoDb, table, requirePerm, delay, fail, deny, demoMeId, demoHas, clone, nowIso } from '../demo/db.js';
import * as A from '../data/agency.js';
import { fmtClock, timerKey, parseTimer } from '../data/timer.js';
import { weekLock, weekLockMessage, sheetState, SHEET_STATUS, suggestProject, proposeWeek, alertSnippet } from '../data/timesheets.js';

const app = () => Alpine.store('app');
const P = { OWN: 'horas:own', ALL: 'horas:view_all', MANAGE: 'horas:manage_all' };
export const LONG_TIMER_MIN = 600;            // > 10 h: se pide confirmar antes de guardar
export const MAX_MIN = 1440;
const COLS = 'id, member_id, project_id, task_id, date, minutes, billable, note, invoice_id, created_at';
const MSG = {
  own: 'Solo podés cargar y editar tus propias horas.',
  invoiced: 'Esta hora ya se facturó.',
  noPerm: 'No tenés permiso para cargar horas.',
};

// ================================================================ funciones puras (tests/time.test.mjs)
/** Lunes de la semana de una fecha. */
export function weekStart(d) { const w = new Date(A.dayNum(d) * 864e5).getUTCDay(); return A.addDays(d, -((w + 6) % 7)); }
/** Las 7 fechas (lunes a domingo) de la semana que empieza en `monday`. */
export const weekDays = monday => Array.from({ length: 7 }, (_, i) => A.addDays(monday, i));
export const rowKey = (project_id, task_id) => project_id + '|' + (task_id || '');

/**
 * Planilla semanal: una fila por proyecto + tarea, 7 celdas con sus entradas, totales por fila, por día y de la semana.
 * `extra`: filas sin horas que la persona agregó a mano ([{ project_id, task_id }]).
 */
export function buildWeekGrid(entries, monday, extra = []) {
  const days = weekDays(monday), idx = new Map(days.map((d, i) => [d, i])), rows = new Map();
  const ensure = (project_id, task_id) => {
    const k = rowKey(project_id, task_id);
    if (!rows.has(k)) rows.set(k, { key: k, project_id, task_id: task_id || null, cells: days.map(date => ({ date, minutes: 0, entries: [] })), total: 0 });
    return rows.get(k);
  };
  for (const e of entries) {
    const i = idx.get(e.date); if (i == null) continue;
    const r = ensure(e.project_id, e.task_id), c = r.cells[i];
    c.entries.push(e); c.minutes += e.minutes; r.total += e.minutes;
  }
  for (const x of extra) ensure(x.project_id, x.task_id);
  const list = [...rows.values()];
  const dayTotals = days.map((_, i) => A.sum(list, r => r.cells[i].minutes));
  return { days, rows: list, dayTotals, total: A.sum(dayTotals) };
}

/**
 * Qué hacer al editar el total de una celda de la planilla.
 * minutes: lo que se escribió (0 = vaciar). Con varias entradas no se adivina: se abren para editarlas una por una.
 * → { action: 'none' | 'create' | 'update' | 'delete' | 'open', entry? }
 */
export function planCellEdit(cellEntries, minutes) {
  const list = cellEntries || [], m = Number(minutes) || 0;
  if (list.length > 1) return { action: 'open' };
  if (!list.length) return m > 0 ? { action: 'create' } : { action: 'none' };
  const e = list[0];
  if (m === e.minutes) return { action: 'none', entry: e };
  return m > 0 ? { action: 'update', entry: e } : { action: 'delete', entry: e };
}

/** Minutos de un cronómetro: redondeado al minuto, mínimo 1. */
export const timerMinutes = (startedAt, now) => Math.max(1, Math.round((Number(now) - Number(startedAt)) / 60000));
export { fmtClock, timerKey, parseTimer };

/** Rango de fechas de un período con nombre. week/month/last_month: calendario; *_todate: hasta hoy (para utilización). */
export function rangeFor(key, today) {
  const mon = weekStart(today), per = A.periodOf(today);
  switch (key) {
    case 'week': return { from: mon, to: A.addDays(mon, 6) };
    case 'week_todate': return { from: mon, to: today };
    case 'month': return { from: per, to: A.periodEnd(per) };
    case 'month_todate': return { from: per, to: today };
    case 'last_month': { const p = A.addMonths(per, -1); return { from: p, to: A.periodEnd(p) }; }
    case 'last30': return { from: A.addDays(today, -29), to: today };
    default: return null;
  }
}

/** Valida una entrada como la base. Devuelve el mensaje de error o null. ctx = { today, project, task, checkProject } */
export function validateEntry(e, { today, project, task, checkProject = true } = {}) {
  if (!e.project_id) return 'Elegí un proyecto.';
  if (checkProject) {
    if (!project) return 'El proyecto no existe o no tenés acceso.';
    if (project.archived_at || project.status === 'cancelled') return 'No se pueden cargar horas en un proyecto archivado o cancelado.';
  }
  if (e.task_id && task && task.project_id !== e.project_id) return 'Esa tarea no es de ese proyecto.';
  if (!Number.isInteger(e.minutes) || e.minutes < 1 || e.minutes > MAX_MIN) return 'La duración tiene que ser de 1 minuto a 24 horas.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date || '')) return 'Elegí la fecha.';
  if (today && e.date > today) return 'No se pueden cargar horas en una fecha futura.';
  if (e.note && String(e.note).length > 1000) return 'La nota es demasiado larga (máximo 1000 caracteres).';
  return null;
}
/** Proyectos donde se pueden cargar horas. */
export const loggable = p => !!p && !p.archived_at && p.status !== 'cancelled';

/** Proyectos agrupados por cliente (los internos al final, como «Interno»). */
export function projectGroups(projects, clients, { include } = {}) {
  const byId = new Map(clients.map(c => [c.id, c])), groups = new Map();
  for (const p of projects) {
    if (!loggable(p) && p.id !== include) continue;
    const c = byId.get(p.client_id), internal = !!c?.is_internal, k = internal ? '~internal' : (c?.id || '~none');
    if (!groups.has(k)) groups.set(k, { key: k, label: internal ? 'Interno' : c?.name || 'Sin cliente', internal, projects: [] });
    groups.get(k).projects.push(p);
  }
  const order = g => (g.internal ? 2 : g.key === '~none' ? 1 : 0);
  return [...groups.values()].sort((a, b) => order(a) - order(b) || a.label.localeCompare(b.label, 'es'))
    .map(g => ({ ...g, projects: g.projects.sort((a, b) => a.name.localeCompare(b.name, 'es')) }));
}

/** CSV separado por punto y coma (Excel en es-AR), con BOM para que abra bien los acentos. */
export function toCsv(header, rows) {
  const cell = v => { const s = v == null ? '' : String(v); return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return '﻿' + [header, ...rows].map(r => r.map(cell).join(';')).join('\r\n') + '\r\n';
}
/** Minutos → horas decimales con coma («1,5»), para planillas. */
export const decimalHours = min => (Math.round(((Number(min) || 0) / 60) * 100) / 100).toString().replace('.', ',');

/** Totales de una lista: minutos, facturables y % facturable. */
export function listTotals(entries) {
  const minutes = A.sum(entries, e => e.minutes), billable = A.sum(entries.filter(e => e.billable !== false), e => e.minutes);
  return { count: entries.length, minutes, billable, billable_pct: minutes ? (billable / minutes) * 100 : null };
}

// ================================================================ datos
const strip = e => { if (!e) return e; const { cost_rate_cents, bill_rate_cents, rate_currency, tenant_id, ...rest } = e; return rest; };
const byDateDesc = (a, b) => b.date.localeCompare(a.date) || String(b.created_at || '').localeCompare(String(a.created_at || '')) || String(b.id).localeCompare(String(a.id));

const realApi = {
  async refs(tid) {
    const memberTable = app().has('finanzas:view') || app().has('equipo:manage') ? 'member' : 'member_public';
    const [members, clients, projects, tasks] = await Promise.all([
      db.from(memberTable).select('id, name, title, weekly_capacity_minutes, active, auth_user_id').eq('tenant_id', tid).order('name').then(check),
      db.from('client').select('id, name, is_internal, archived_at').eq('tenant_id', tid).order('name').then(check),
      db.from('project').select('id, client_id, name, kind, status, archived_at').eq('tenant_id', tid).order('name').then(check),
      db.from('task').select('id, project_id, title, status, assigned_to').eq('tenant_id', tid).not('project_id', 'is', null).order('title').then(check),
    ]);
    return { members, clients, projects, tasks };
  },
  async entries(tid, { from, to, member_id }) {
    let q = db.from('time_entry').select(COLS).eq('tenant_id', tid).gte('date', from).lte('date', to);
    if (member_id) q = q.eq('member_id', member_id);
    return check(await q.order('date', { ascending: false }).order('created_at', { ascending: false }).limit(10000));
  },
  // Los snapshots de costo y tarifa los pone el trigger: no se mandan.
  async create(row) {
    const { member_id, project_id, task_id, date, minutes, billable, note } = row;
    return check(await db.from('time_entry').insert({ tenant_id: app().tenant.id, member_id, project_id, task_id: task_id || null, date, minutes, billable, note: note || null }).select(COLS).single());
  },
  async update(id, patch) {
    const { project_id, task_id, date, minutes, billable, note } = patch;
    const rows = check(await db.from('time_entry').update({ project_id, task_id: task_id || null, date, minutes, billable, note: note || null }).eq('id', id).select(COLS));
    if (!rows?.length) fail('No existe o no tenés acceso.', 'P0002');
    return rows[0];
  },
  async remove(id) {
    const rows = check(await db.from('time_entry').delete().eq('id', id).select('id'));
    if (!rows?.length) fail('No existe o no tenés acceso.', 'P0002');
  },
  // ---- semanas
  async sheets(tid, { from, to, member_id, status, id } = {}) {
    let q = db.from('timesheet').select('*').eq('tenant_id', tid);
    if (id) q = q.eq('id', id);
    if (from) q = q.gte('week_start', from);
    if (to) q = q.lte('week_start', to);
    if (member_id) q = q.eq('member_id', member_id);
    if (status) q = q.eq('status', status);
    return check(await q.order('week_start').limit(2000));
  },
  async submitWeek(week) { return check(await db.rpc('submit_timesheet', { p_week: week })); },
  async reopenWeek(week, member_id) { check(await db.rpc('reopen_timesheet', { p_week: week, p_member_id: member_id || null })); },
  async reviewWeek(id, approve, note) { return check(await db.rpc('review_timesheet', { p_id: id, p_approve: approve, p_note: note || null })); },
  // ---- calendario (la dirección la ve solo la persona: RLS)
  async calendar() {
    const row = check(await db.from('member_calendar').select('ics_url, updated_at').eq('member_id', app().me.id).maybeSingle());
    return { configured: !!row, url: row?.ics_url || '' };
  },
  async saveCalendar(url) {
    check(await db.from('member_calendar').upsert({ member_id: app().me.id, tenant_id: app().tenant.id, ics_url: url }, { onConflict: 'member_id' }).select('member_id').single());
  },
  async removeCalendar() { check(await db.from('member_calendar').delete().eq('member_id', app().me.id)); },
  async calendarEvents(from, to) {
    const { data, error } = await db.functions.invoke('calendar-events', { body: { from, to } });
    if (error) {
      let m = ''; try { m = (await error.context?.json?.())?.error || ''; } catch (_) { /* sin detalle */ }
      if (error.context?.status === 404) m = 'Falta desplegar la función calendar-events en Supabase (ver supabase/functions/README.md).';
      fail(m || 'No se pudo leer tu calendario. Probá de nuevo en un rato.');
    }
    return data || { configured: false, events: [] };
  },
};

// Demo: las mismas reglas y mensajes que la base (RLS + triggers).
const demoCtx = row => {
  const project = table('project').get(row.project_id), client = project && table('client').get(project.client_id);
  const task = row.task_id ? table('task').get(row.task_id) : null;
  return { project, task, internal: !!client?.is_internal };
};
const demoCanWrite = memberId => { requirePerm(P.OWN, MSG.noPerm); if (memberId !== demoMeId() && !demoHas(P.MANAGE)) deny(MSG.own); };
/** Semana bloqueada (disparador c_time_entry_week_lock): sin horas:manage_all no se toca una semana enviada, aprobada o cerrada. */
const demoLock = (memberId, date) => {
  if (demoHas(P.MANAGE) || !memberId || !date) return;
  const week = weekStart(date), sheet = demoDb.timesheet.find(s => s.member_id === memberId && s.week_start === week);
  const reason = weekLock({ status: sheet?.status, week, today: app().today, lockDays: demoDb.settings.timesheet_lock_days ?? null });
  if (reason) fail(weekLockMessage(reason, week));
};
const demoSheetVisible = s => s.member_id === demoMeId() || demoHas(P.ALL) || demoHas(P.MANAGE);
/** Eventos ficticios del calendario de la demo (lo que devolvería calendar-events). */
export function demoCalendarEvents(from, to) {
  const slots = [   // [día de la semana 1–5 (0 = todos los hábiles), inicio, fin, título]
    [0, '09:30', '09:45', 'Daily del equipo'], [1, '15:00', '16:00', 'Reunión de planificación semanal'], [2, '11:00', '12:00', 'Reunión con Panadería López'],
    [3, '10:00', '10:30', 'Llamada con Clínica Sonrisa'], [3, '16:00', '16:50', 'Revisión de campaña FitBox'], [4, '12:00', '13:00', 'Kickoff de canales con TechNova'],
    [5, '11:30', '12:15', 'Resultados del mes: Vinos del Sur'],
  ];
  const out = [];
  for (let d = from; d <= to; d = A.addDays(d, 1)) {
    const dow = new Date(A.dayNum(d) * 864e5).getUTCDay(); if (!dow || dow === 6) continue;
    for (const [w, a, b, title] of slots) {
      if (w && w !== dow) continue;
      const start = new Date(`${d}T${a}:00-03:00`), end = new Date(`${d}T${b}:00-03:00`);
      out.push({ uid: `demo-${title}-${d}`, title, date: d, start: start.toISOString(), end: end.toISOString(), minutes: Math.round((end - start) / 60000) });
    }
  }
  return out;
}
const demoApi = {
  async refs() {
    await delay(160);
    return {
      members: table('member').list().map(({ id, name, title, weekly_capacity_minutes, active, auth_user_id }) => ({ id, name, title, weekly_capacity_minutes, active, auth_user_id })),
      clients: table('client').list().map(({ id, name, is_internal, archived_at }) => ({ id, name, is_internal, archived_at })),
      projects: table('project').list().map(({ id, client_id, name, kind, status, archived_at }) => ({ id, client_id, name, kind, status, archived_at })),
      tasks: table('task').list(t => t.project_id).map(({ id, project_id, title, status, assigned_to }) => ({ id, project_id, title, status, assigned_to })),
    };
  },
  async entries(_, { from, to, member_id }) {
    await delay(200);
    if (!demoHas(P.OWN) && !demoHas(P.ALL)) deny('No tenés permiso para ver horas.');
    const me = demoMeId(), all = demoHas(P.ALL);
    return table('time_entry').list(e => e.date >= from && e.date <= to && (!member_id || e.member_id === member_id) && (all || e.member_id === me)).map(strip).sort(byDateDesc);
  },
  async create(row) {
    await delay();
    const member_id = row.member_id || demoMeId();
    demoCanWrite(member_id);
    const c = demoCtx(row), r = { ...row, member_id, task_id: row.task_id || null, note: (row.note || '').trim() || null, billable: c.internal ? false : row.billable !== false };
    const err = validateEntry(r, { today: app().today, project: c.project, task: c.task }); if (err) fail(err);
    const mem = demoDb.members.find(m => m.id === member_id); if (!mem) fail('Esa persona no existe.', 'P0002');
    demoLock(member_id, r.date);
    return strip(table('time_entry').insert({ member_id, project_id: r.project_id, task_id: r.task_id, date: r.date, minutes: r.minutes, billable: r.billable, note: r.note,
      cost_rate_cents: mem.cost_rate_cents, bill_rate_cents: mem.bill_rate_cents, rate_currency: mem.rate_currency, invoice_id: null }));
  },
  async update(id, patch) {
    await delay();
    const cur = table('time_entry').get(id); if (!cur) fail('No existe o no tenés acceso.', 'P0002');
    if (!demoHas(P.ALL) && cur.member_id !== demoMeId()) fail('No existe o no tenés acceso.', 'P0002');
    demoCanWrite(cur.member_id);
    if (cur.invoice_id) fail(MSG.invoiced);
    const next = { ...cur, ...patch, member_id: cur.member_id };
    next.task_id = next.task_id || null; next.note = (next.note || '').trim() || null;
    const c = demoCtx(next); if (c.internal) next.billable = false;
    const err = validateEntry(next, { today: app().today, project: c.project, task: c.task, checkProject: next.project_id !== cur.project_id }); if (err) fail(err);
    demoLock(cur.member_id, cur.date); demoLock(next.member_id, next.date);
    return strip(table('time_entry').update(id, { project_id: next.project_id, task_id: next.task_id, date: next.date, minutes: next.minutes, billable: next.billable !== false, note: next.note }));
  },
  async remove(id) {
    await delay();
    const cur = table('time_entry').get(id); if (!cur || (!demoHas(P.ALL) && cur.member_id !== demoMeId())) fail('No existe o no tenés acceso.', 'P0002');
    demoCanWrite(cur.member_id);
    if (cur.invoice_id) fail(MSG.invoiced);
    demoLock(cur.member_id, cur.date);
    table('time_entry').remove(id);
  },
  // ---- semanas (submit_timesheet, reopen_timesheet, review_timesheet: mismas reglas y mensajes)
  async sheets(_, { from, to, member_id, status, id } = {}) {
    await delay(120);
    return table('timesheet').list(s => demoSheetVisible(s) && (!id || s.id === id) && (!from || s.week_start >= from) && (!to || s.week_start <= to)
      && (!member_id || s.member_id === member_id) && (!status || s.status === status)).sort((a, b) => a.week_start.localeCompare(b.week_start));
  },
  async submitWeek(week) {
    await delay();
    requirePerm(P.OWN, MSG.noPerm);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(week || '') || weekStart(week) !== week) fail('La semana tiene que empezar un lunes.', '22023');
    if (week > weekStart(app().today)) fail('No se puede enviar una semana que todavía no empezó.');
    const me = demoMeId(), cur = table('timesheet').find(s => s.member_id === me && s.week_start === week);
    if (cur?.status === 'submitted') fail('Esta semana ya está enviada.');
    if (cur?.status === 'approved') fail('Esta semana ya está aprobada.');
    const v = { status: 'submitted', submitted_at: nowIso(), reviewed_by: null, reviewed_at: null, review_note: null };
    return cur ? table('timesheet').update(cur.id, v) : table('timesheet').insert({ member_id: me, week_start: week, ...v });
  },
  async reopenWeek(week, member_id) {
    await delay();
    const me = demoMeId(), mid = member_id || me, cur = table('timesheet').find(s => s.member_id === mid && s.week_start === week);
    if (!demoHas(P.MANAGE)) {
      if (mid !== me) deny('No tenés permiso para reabrir la semana de otra persona.');
      if (cur?.status === 'approved') deny('La semana ya está aprobada. Si hace falta corregirla, pedile a quien aprueba las horas que la reabra.');
    }
    if (!cur) fail('Esta semana no está enviada.', 'P0002');
    table('timesheet').remove(cur.id);
  },
  async reviewWeek(id, approve, note) {
    await delay();
    requirePerm(P.MANAGE, 'No tenés permiso para aprobar horas.');
    const cur = table('timesheet').get(id); if (!cur) fail('No existe o no tenés acceso.', 'P0002');
    if (cur.status !== 'submitted') fail('Esta semana no está esperando aprobación.');
    const n = String(note ?? '').trim() || null;
    if (!approve && (n || '').length < 3) fail('Escribí por qué la rechazás (al menos 3 caracteres).', '22023');
    if (n && n.length > 1000) fail('La nota puede tener hasta 1000 caracteres.', '22023');
    return table('timesheet').update(id, { status: approve ? 'approved' : 'rejected', reviewed_by: demoMeId(), reviewed_at: nowIso(), review_note: n });
  },
  // ---- calendario: en la demo, eventos ficticios
  async calendar() { await delay(80); const r = demoDb.member_calendar.find(c => c.member_id === demoMeId()); return { configured: !!r, url: r?.ics_url || '' }; },
  async saveCalendar(url) {
    await delay();
    const u = String(url || '').trim().replace(/^webcals?:\/\//i, 'https://');
    if (!/^https:\/\/[^\s/]+\.[^\s/]+\/\S*$/.test(u) || u.length > 2000) fail('La dirección tiene que empezar con https:// (o webcal://).', '22023');
    const r = demoDb.member_calendar.find(c => c.member_id === demoMeId());
    if (r) Object.assign(r, { ics_url: u, updated_at: nowIso() }); else demoDb.member_calendar.push({ tenant_id: 'demo', member_id: demoMeId(), ics_url: u, updated_at: nowIso(), created_at: nowIso() });
  },
  async removeCalendar() { await delay(); demoDb.member_calendar = demoDb.member_calendar.filter(c => c.member_id !== demoMeId()); },
  async calendarEvents(from, to) {
    await delay(350);
    return demoDb.member_calendar.some(c => c.member_id === demoMeId()) ? { configured: true, events: demoCalendarEvents(from, to) } : { configured: false, events: [] };
  },
};
const api = () => (demo ? demoApi : realApi);
const changed = () => window.dispatchEvent(new CustomEvent('gf:data-changed', { detail: { table: 'time_entry', source: 'time' } }));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const TABS = ['week', 'list', 'team'];
const RANGES = [['week', 'Esta semana'], ['month', 'Este mes'], ['last_month', 'Mes pasado'], ['custom', 'Personalizado…']];
const TEAM_RANGES = [['week_todate', 'Esta semana'], ['month_todate', 'Este mes'], ['last30', 'Últimos 30 días']];
const DOW = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const DEFAULT_F = { member: 'me', client: '', project: '', billable: '', q: '', range: 'week', from: '', to: '' };
const blankLog = () => ({ id: null, member_id: '', date: '', project_id: '', task_id: '', duration: '', billable: true, note: '', invoice_id: null });

// ================================================================ componente
function timePage() {
  return {
    ...helpers, RANGES, TEAM_RANGES, DOW,
    loaded: false, loading: false, loadError: '', busy: false,
    tab: TABS.includes(store.get('timeTab')) ? store.get('timeTab') : 'week',
    members: [], clients: [], projects: [], tasks: [],
    // semana
    week: '', weekMember: '', weekEntries: [], weekLoading: false, weekError: '', extraRows: [], addRow: { project_id: '', task_id: '' }, savingCell: '', mDay: 0,
    // lista
    f: { ...DEFAULT_F }, listEntries: [], listLoading: false, listError: '', listLimit: 200, showFilters: false,
    // equipo
    teamRange: 'week_todate', teamEntries: [], teamLoading: false, teamError: '',
    // cronómetro
    timer: null, now: Date.now(), tick: null, tm: { project_id: '', task_id: '', note: '', editing: false, error: '' }, pendingStart: null, longMin: 0,
    // carga rápida y edición
    log: blankLog(), logError: '', logSaved: '', logCount: 0, logTried: false, logSnap: '', day: null, del: null, lastProject: '',
    gen: { week: 0, list: 0, team: 0, cal: 0, queue: 0 },
    // semanas (timesheet), cola «Para aprobar» y rechazo con nota
    sheets: [], queue: [], queueEntries: [], queueLoading: false, queueError: '', rej: { sheet: null, note: '', tried: false, error: '' },
    // «Del calendario» y «Proponer mi semana»
    cal: { open: false, loading: false, configured: null, error: '', events: [], busy: false },
    calForm: { url: '', current: '', configured: false, error: '', busy: false, tried: false },
    prop: { items: [], loading: false, busy: false, notes: [] },

    init() {
      this.week = weekStart(app().today); this.mDay = this.todayIdx;
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'time' && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => {
        this.loaded = false; this.weekEntries = []; this.listEntries = []; this.teamEntries = []; this.extraRows = []; this.weekMember = '';
        this.sheets = []; this.queue = []; this.cal = { open: false, loading: false, configured: null, error: '', events: [], busy: false };
        this.f = { ...DEFAULT_F }; this.readTimer(); maybeLoad();
      });
      window.addEventListener('gf:data-changed', e => {
        const t = e.detail?.table; if (e.detail?.source === 'time') return;
        if (['project', 'task', 'client', 'member'].includes(t) || t === 'time_entry') { if (app().page === 'time' && this.loaded) this.refresh(['project', 'task', 'client', 'member'].includes(t)); else this.loaded = false; }
      });
      window.addEventListener('gf:key', e => this.onKey(e.detail));
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'time' && this.loaded) this.refresh(); });   // refresco automático del shell
      window.addEventListener('storage', e => { if (e.key === this.timerStoreKey) this.readTimer(); });   // otra pestaña arrancó o paró el cronómetro
      this.$watch('tab', t => { if (t === 'team' && !this.canViewAll) { this.tab = 'week'; return; } store.set('timeTab', t); this.loadTab(); });
      this.$watch('f.member', () => this.loaded && this.tab === 'list' && this.loadList());
      this.$watch('f.range', () => this.loaded && this.tab === 'list' && this.loadList());
      this.$watch('f.from', () => this.loaded && this.f.range === 'custom' && this.loadList());
      this.$watch('f.to', () => this.loaded && this.f.range === 'custom' && this.loadList());
      this.$watch('f.client', () => { if (this.f.project && this.projectById(this.f.project)?.client_id !== this.f.client && this.f.client) this.f.project = ''; this.listLimit = 200; });
      this.$watch('teamRange', () => this.loaded && this.tab === 'team' && this.loadTeam());
      window.addEventListener('gf:data-changed', e => { if (e.detail?.table === 'tenant_settings' && this.loaded) this.loadTab(); });
      this.readTimer();
      maybeLoad();
    },
    destroy() { clearInterval(this.tick); },

    // ---------------------------------------------------------------- permisos
    get meId() { return app().me?.id; },
    get canOwn() { return app().has(P.OWN); },
    get canViewAll() { return app().has(P.ALL); },
    get canManageAll() { return app().has(P.MANAGE); },
    canEdit(e) { return !!e && !e.invoice_id && this.canOwn && (e.member_id === this.meId || this.canManageAll) && (this.canManageAll || !this.lockFor(e.member_id, e.date)); },
    get weekEditable() { return this.canOwn && (this.weekMember === this.meId || this.canManageAll) && (this.canManageAll || !this.weekLockReason); },

    // ---------------------------------------------------------------- semanas (enviar, aprobar, bloqueo)
    get tsCfg() { return app().settings || {}; },
    get approvalOn() { return !!this.tsCfg.timesheet_approval; },
    get lockDays() { return this.tsCfg.timesheet_lock_days ?? null; },
    sheetOf(memberId, week) { return this.sheets.find(x => x.member_id === memberId && x.week_start === week) || null; },
    /** Por qué no se pueden tocar las horas de esa persona en esa fecha ('approved' | 'submitted' | 'closed' | null). */
    lockFor(memberId, date) { const w = weekStart(date); return weekLock({ status: this.sheetOf(memberId, w)?.status, week: w, today: app().today, lockDays: this.lockDays }); },
    putSheet(row) { this.sheets = [...this.sheets.filter(x => x.id !== row.id && !(x.member_id === row.member_id && x.week_start === row.week_start)), row]; },
    dropSheet(memberId, week) { this.sheets = this.sheets.filter(x => !(x.member_id === memberId && x.week_start === week)); },
    async loadSheets(q) {
      try {
        const rows = await api().sheets(app().tenant.id, q);
        const inScope = x => (!q.member_id || x.member_id === q.member_id) && (!q.from || x.week_start >= q.from) && (!q.to || x.week_start <= q.to);
        this.sheets = [...this.sheets.filter(x => !inScope(x)), ...rows];
      } catch (_) { /* sin la migración de semanas: todo abierto (la base vuelve a validar) */ }
    },
    get weekWho() { return this.weekMember || this.meId; },
    get weekSheet() { return this.sheetOf(this.weekWho, this.week); },
    get weekLockReason() { return this.week ? this.lockFor(this.weekWho, this.week) : null; },
    get weekState() { return sheetState(this.weekSheet, { week: this.week, today: app().today, lockDays: this.lockDays }); },
    get weekStateText() { return SHEET_STATUS[this.weekState] || ''; },
    get weekStateNote() {
      const s = this.weekSheet, st = this.weekState, mine = this.weekWho === this.meId;
      if (st === 'submitted') return this.approvalOn ? 'Enviada ' + this.relTime(s.submitted_at) + '. Espera que la aprueben.' : 'Enviada ' + this.relTime(s.submitted_at) + '. Para cambiar algo, ' + (mine ? 'retirá el envío.' : 'reabrila.');
      if (st === 'approved') return 'Aprobada' + (s.reviewed_by ? ' por ' + this.memberName(s.reviewed_by) : '') + ' ' + this.relTime(s.reviewed_at) + '.';
      if (st === 'rejected') return 'Rechazada' + (s.reviewed_by ? ' por ' + this.memberName(s.reviewed_by) : '') + '. Corregila y volvé a enviarla.';
      if (st === 'closed') return 'Se cerró sola ' + this.plural(this.lockDays, 'día', 'días') + ' después del domingo.';
      if (this.isFuture(this.week)) return '';
      return mine ? (this.approvalOn ? 'Cuando termines, enviala para que la aprueben.' : 'Cuando termines, enviala: queda cerrada.') : 'Todavía no la envió.';
    },
    get canSendWeek() { return this.canOwn && this.weekWho === this.meId && !this.isFuture(this.week) && ['open', 'rejected', 'closed'].includes(this.weekState) && !(this.weekState === 'closed' && this.weekSheet); },
    get canWithdraw() { return this.weekWho === this.meId && this.weekSheet?.status === 'submitted'; },
    get canReopen() { return this.canManageAll && !!this.weekSheet && !(this.weekWho === this.meId && this.weekSheet.status === 'submitted'); },
    get canReview() { return this.canManageAll && this.weekSheet?.status === 'submitted'; },
    sheetChanged() { window.dispatchEvent(new CustomEvent('gf:data-changed', { detail: { table: 'timesheet', source: 'time' } })); },
    askSendWeek() { this.$refs.sendDlg.showModal(); },
    async sendWeek() {
      if (this.busy) return;
      this.busy = true;
      try {
        this.putSheet(await api().submitWeek(this.week)); this.$refs.sendDlg.close(); this.sheetChanged();
        app().toast('success', 'Semana enviada', this.weekLabel + ' · ' + this.hoursText(this.grid.total) + (this.approvalOn ? '. Te avisamos si la rechazan.' : ''));
      } catch (e) { app().toast('error', 'No se pudo enviar la semana', this.msg(e)); }
      this.busy = false;
    },
    async reopenWeek() {
      if (this.busy) return;
      const who = this.weekWho, week = this.week; this.busy = true;
      try {
        await api().reopenWeek(week, who === this.meId ? null : who); this.dropSheet(who, week); this.sheetChanged();
        app().toast('success', who === this.meId && !this.canManageAll ? 'Envío retirado' : 'Semana reabierta', 'Ya se pueden cambiar las horas de la semana.');
      } catch (e) { app().toast('error', 'No se pudo reabrir la semana', this.msg(e)); }
      this.busy = false;
    },
    async approveSheet(sheet) {
      if (this.busy || !sheet) return;
      this.busy = true;
      try {
        const row = await api().reviewWeek(sheet.id, true, null); this.putSheet(row); this.queue = this.queue.filter(x => x.id !== sheet.id); this.sheetChanged();
        app().toast('success', 'Semana aprobada', this.memberName(row.member_id) + ' · ' + this.weekRange(row.week_start));
      } catch (e) { app().toast('error', 'No se pudo aprobar', this.msg(e)); }
      this.busy = false;
    },
    openReject(sheet) { this.rej = { sheet, note: '', tried: false, error: '' }; this.$refs.rejDlg.showModal(); requestAnimationFrame(() => this.$refs.rejNote?.focus()); },
    get rejErr() { const n = this.rej.note.trim(); return !this.rej.tried ? '' : n.length < 3 ? 'Escribí por qué la rechazás (al menos 3 caracteres).' : n.length > 1000 ? 'La nota puede tener hasta 1000 caracteres.' : ''; },
    async confirmReject() {
      if (this.busy) return;
      this.rej.tried = true; this.rej.error = '';
      if (this.rejErr) return this.$refs.rejNote?.focus();
      this.busy = true;
      try {
        const row = await api().reviewWeek(this.rej.sheet.id, false, this.rej.note.trim()); this.putSheet(row); this.queue = this.queue.filter(x => x.id !== row.id);
        this.$refs.rejDlg.close(); this.sheetChanged();
        app().toast('success', 'Semana rechazada', this.memberName(row.member_id) + ' recibe el aviso con tu nota.');
      } catch (e) { this.rej.error = this.msg(e); app().toast('error', 'No se pudo rechazar', this.msg(e)); }
      this.busy = false;
    },
    weekRange(w) { const b = A.addDays(w, 6); return (w.slice(0, 7) === b.slice(0, 7) ? Number(w.slice(8)) : this.fmtShort(w)) + ' – ' + this.fmtShort(b, w.slice(0, 4) !== app().today.slice(0, 4)); },
    /** Cola «Para aprobar» (Horas → Equipo). */
    async loadQueue() {
      if (!this.canManageAll || !this.approvalOn) { this.queue = []; return; }
      const g = ++this.gen.queue; this.queueLoading = true; this.queueError = '';
      try {
        const rows = await api().sheets(app().tenant.id, { status: 'submitted' });
        let entries = [];
        if (rows.length && this.canViewAll) {
          const from = rows.reduce((m, x) => (x.week_start < m ? x.week_start : m), rows[0].week_start), to = A.addDays(rows.reduce((m, x) => (x.week_start > m ? x.week_start : m), rows[0].week_start), 6);
          entries = await api().entries(app().tenant.id, { from, to });
        }
        if (g !== this.gen.queue) return;
        this.queue = rows; this.queueEntries = entries; rows.forEach(r => this.putSheet(r));
      } catch (e) { if (g === this.gen.queue) this.queueError = 'No se pudo cargar lo que hay para aprobar: ' + this.msg(e); }
      if (g === this.gen.queue) this.queueLoading = false;
    },
    get queueRows() {
      return this.queue.map(x => ({ sheet: x, name: this.memberName(x.member_id), range: this.weekRange(x.week_start),
        minutes: this.canViewAll ? A.sum(this.queueEntries.filter(e => e.member_id === x.member_id && e.date >= x.week_start && e.date <= A.addDays(x.week_start, 6)), e => e.minutes) : null }))
        .sort((a, b) => a.sheet.week_start.localeCompare(b.sheet.week_start) || a.name.localeCompare(b.name, 'es'));
    },
    viewSheet(x) { this.weekMember = x.member_id; this.week = x.week_start; this.extraRows = []; this.mDay = 0; if (this.tab !== 'week') this.tab = 'week'; else this.loadWeek(); },
    /** Público (alertas): abre la semana de una fila de timesheet. */
    async openTimesheet(id) {
      if (!this.loaded) await this.load();
      try {
        const [row] = await api().sheets(app().tenant.id, { id });
        if (!row) return app().toast('info', 'La semana ya no está', 'Puede que la hayan reabierto.');
        this.putSheet(row);
        if (row.member_id !== this.meId && !this.canViewAll) return;
        this.viewSheet(row);
      } catch (e) { app().toast('error', 'No se pudo abrir la semana', this.msg(e)); }
    },

    // ---------------------------------------------------------------- «Del calendario»
    get calPanelAvailable() { return this.canOwn && this.weekWho === this.meId; },
    toggleCal() { this.cal.open = !this.cal.open; if (this.cal.open) this.loadCal(); },
    async loadCal() {
      if (!this.cal.open || !this.calPanelAvailable) return;
      const g = ++this.gen.cal; Object.assign(this.cal, { loading: true, error: '' });
      try {
        const r = await api().calendarEvents(this.week, A.addDays(this.week, 6));
        if (g !== this.gen.cal) return;
        this.cal.configured = !!r.configured;
        this.cal.events = (r.events || []).map(ev => {
          const sug = suggestProject(ev.title, this.projects, this.clients), loaded = this.evLoaded(ev);
          return { ...ev, project_id: sug?.project_id || '', suggested: !!sug, picked: !!sug && !loaded && ev.date <= app().today };
        });
      } catch (e) { if (g === this.gen.cal) { this.cal.error = this.msg(e); this.cal.events = []; } }
      if (g === this.gen.cal) this.cal.loading = false;
    },
    /** «Lun 2 nov». */
    dayTitle(d) { return DOW[(new Date(A.dayNum(d) * 864e5).getUTCDay() + 6) % 7] + ' ' + this.fmtShort(d); },
    evLoaded(ev) { return this.weekEntries.some(e => e.member_id === this.meId && e.date === ev.date && (e.note || '') === ev.title); },
    evTime(ev) { const f = d => new Date(d).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: app().cfg.TIMEZONE || undefined }); return f(ev.start) + '–' + f(ev.end); },
    evCanPick(ev) { return ev.date <= app().today && !this.evLoaded(ev) && !!ev.project_id && !this.lockFor(this.meId, ev.date); },
    get calDays() {
      const days = []; for (const ev of this.cal.events) { let d = days.find(x => x.date === ev.date); if (!d) days.push(d = { date: ev.date, events: [] }); d.events.push(ev); }
      return days;
    },
    get calPicked() { return this.cal.events.filter(ev => ev.picked && this.evCanPick(ev)); },
    get calPickedMinutes() { return A.sum(this.calPicked, ev => Math.min(MAX_MIN, ev.minutes)); },
    async loadCalPicked() {
      const list = this.calPicked; if (!list.length || this.cal.busy) return;
      this.cal.busy = true; let n = 0;
      try {
        for (const ev of list) {
          this.merge(await api().create({ member_id: this.meId, project_id: ev.project_id, task_id: null, date: ev.date, minutes: Math.min(MAX_MIN, ev.minutes), billable: !this.isInternal(ev.project_id), note: ev.title.slice(0, 1000) }));
          ev.picked = false; n++;
        }
        app().toast('success', 'Cargaste ' + this.plural(n, 'evento', 'eventos'), this.hoursText(A.sum(list, ev => Math.min(MAX_MIN, ev.minutes))) + ' desde tu calendario.');
      } catch (e) { app().toast('error', n ? `Se cargaron ${n} de ${list.length}` : 'No se pudo cargar', this.msg(e)); }
      if (n) changed();
      this.cal.busy = false;
    },
    async openCalSettings() {
      this.calForm = { url: '', current: '', configured: false, error: '', busy: false, tried: false };
      this.$refs.calDlg.showModal();
      try { const r = await api().calendar(); this.calForm.configured = r.configured; this.calForm.current = r.url; } catch (e) { this.calForm.error = this.msg(e); }
      requestAnimationFrame(() => this.$refs.calUrl?.focus());
    },
    /** La dirección es una llave: se muestra recortada. */
    maskUrl(u) { try { const x = new URL(u); return x.host + '/…' + x.pathname.slice(-12); } catch (_) { return '…'; } },
    get calUrlErr() {
      const v = this.calForm.url.trim(); if (!this.calForm.tried) return '';
      if (!v) return 'Pegá la dirección secreta de tu calendario.';
      return /^(https|webcals?):\/\/[^\s/]+\.[^\s/]+\/\S*$/i.test(v) && v.length <= 2000 ? '' : 'Tiene que ser la dirección iCal completa: empieza con https:// (o webcal://) y suele terminar en .ics.';
    },
    async saveCal() {
      if (this.calForm.busy) return;
      this.calForm.tried = true; this.calForm.error = '';
      if (this.calUrlErr) return this.$refs.calUrl?.focus();
      this.calForm.busy = true;
      try {
        await api().saveCalendar(this.calForm.url.trim()); this.$refs.calDlg.close();
        app().toast('success', 'Calendario conectado', 'Tus eventos aparecen en Horas → Semana, en «Del calendario».');
        this.cal.open = true; this.loadCal();
      } catch (e) { this.calForm.error = /member_calendar_url|check constraint/i.test(e?.message || '') ? 'Tiene que ser la dirección iCal completa: empieza con https://.' : this.msg(e); }
      this.calForm.busy = false;
    },
    async removeCal() {
      if (this.calForm.busy) return;
      this.calForm.busy = true;
      try { await api().removeCalendar(); this.$refs.calDlg.close(); this.cal.configured = false; this.cal.events = []; app().toast('success', 'Calendario desconectado', 'Borramos la dirección.'); }
      catch (e) { this.calForm.error = this.msg(e); }
      this.calForm.busy = false;
    },

    // ---------------------------------------------------------------- «Proponer mi semana»
    async openPropose() {
      if (this.prop.loading || !this.weekEditable || this.weekWho !== this.meId) return;
      this.prop.loading = true; const notes = [];
      try {
        const week = this.week, prev = A.addDays(week, -7);
        const [lastWeek, calR] = await Promise.all([
          api().entries(app().tenant.id, { from: prev, to: A.addDays(prev, 6), member_id: this.meId }),
          api().calendarEvents(week, A.addDays(week, 6)).catch(e => { notes.push('No se pudo leer tu calendario: ' + this.msg(e)); return { configured: true, events: [] }; }),
        ]);
        if (!calR.configured) notes.push('Conectá tu calendario para sumar tus reuniones.');
        const events = (calR.events || []).map(ev => ({ ...ev, project_id: suggestProject(ev.title, this.projects, this.clients)?.project_id || null })).filter(ev => !this.evLoaded(ev));
        const tasks = this.tasks.filter(t => t.assigned_to === this.meId && t.status === 'in_progress');
        const daily = Math.round((this.capacity || 2400) / 5);
        const items = proposeWeek({ week, today: app().today, entries: this.weekEntries.filter(e => e.member_id === this.meId), events, tasks, lastWeek, dailyMinutes: daily,
          loggable: id => loggable(this.projectById(id)) });
        if (!items.length) { this.prop.loading = false; return app().toast('info', 'No hay nada para proponer', 'Los días hábiles hasta hoy ya tienen horas, o no hay reuniones, tareas en curso ni semana anterior para usar de base.'); }
        this.prop.items = items.map(x => ({ ...x, picked: true, dur: this.fmtHours(x.minutes) }));
        this.prop.notes = notes;
        this.$refs.propDlg.showModal();
      } catch (e) { app().toast('error', 'No se pudo armar la propuesta', this.msg(e)); }
      this.prop.loading = false;
    },
    propMinutes(x) { const m = A.parseDuration(x.dur); return m && m >= 1 && m <= MAX_MIN ? m : null; },
    get propPicked() { return this.prop.items.filter(x => x.picked); },
    get propBad() { return this.propPicked.filter(x => this.propMinutes(x) == null).length; },
    get propTotal() { return A.sum(this.propPicked, x => this.propMinutes(x) || 0); },
    get propDays() {
      const days = []; for (const x of this.prop.items) { let d = days.find(y => y.date === x.date); if (!d) days.push(d = { date: x.date, items: [] }); d.items.push(x); }
      return days;
    },
    propSource(x) { return { calendar: 'Calendario', pattern: 'Semana pasada', task: 'Tarea en curso' }[x.source] || ''; },
    async confirmPropose() {
      if (this.prop.busy || this.propBad || !this.propPicked.length) return;
      const list = this.propPicked; this.prop.busy = true; let n = 0;
      try {
        for (const x of list) {
          this.merge(await api().create({ member_id: this.meId, project_id: x.project_id, task_id: x.task_id || null, date: x.date, minutes: this.propMinutes(x), billable: !this.isInternal(x.project_id), note: x.note ? x.note.slice(0, 1000) : null }));
          x.picked = false; n++;
        }
        this.$refs.propDlg.close();
        app().toast('success', 'Cargaste ' + this.plural(n, 'entrada', 'entradas'), this.hoursText(A.sum(list, x => this.propMinutes(x) || 0)) + '. Revisalas en la planilla.');
      } catch (e) { app().toast('error', n ? `Se cargaron ${n} de ${list.length}` : 'No se pudo cargar', this.msg(e)); }
      if (n) { changed(); if (this.cal.open) this.loadCal(); }
      this.prop.busy = false;
    },

    /** Público (Tareas, «¿Cuánto te llevó?»): carga una entrada con las reglas de siempre y la devuelve. Lanza el error de la base. */
    async quickLog({ member_id = '', project_id, task_id = null, minutes, date = '', note = null } = {}) {
      if (!this.loaded) await this.load();
      const row = { member_id: member_id || this.meId, project_id, task_id: task_id || null, date: date || app().today, minutes, billable: !this.isInternal(project_id), note };
      const task = row.task_id ? this.tasks.find(t => t.id === row.task_id) : null;
      const err = validateEntry(row, { today: app().today, project: this.projectById(project_id), task }); if (err) fail(err);
      const saved = await api().create(row);
      this.merge(saved); changed();
      return saved;
    },

    // ---------------------------------------------------------------- carga
    async load() {
      this.loaded = true; this.loading = true; this.loadError = '';
      if (!this.canViewAll && this.tab === 'team') this.tab = 'week';
      this.week ||= weekStart(app().today); this.weekMember ||= this.meId;
      try {
        Object.assign(this, await api().refs(app().tenant.id));
        await this.loadTab();
      } catch (e) { this.loadError = 'No se pudieron cargar las horas: ' + this.msg(e); }
      this.loading = false;
    },
    async refresh(refs = false) {
      try { if (refs) Object.assign(this, await api().refs(app().tenant.id)); } catch (_) {}
      await this.loadTab();
    },
    loadTab() { if (!this.loaded || !app().tenant) return; return this.tab === 'list' ? this.loadList() : this.tab === 'team' ? this.loadTeam() : this.loadWeek(); },
    async loadWeek() {
      if (!this.week) return;
      const g = ++this.gen.week; this.weekLoading = true; this.weekError = '';
      try {
        const who = this.weekMember || this.meId;
        const [rows] = await Promise.all([api().entries(app().tenant.id, { from: this.week, to: A.addDays(this.week, 6), member_id: who }),
          this.loadSheets({ from: this.week, to: this.week, member_id: who })]);
        if (g !== this.gen.week) return;
        this.weekEntries = rows;
        if (this.cal.open) this.loadCal();
      } catch (e) { if (g === this.gen.week) this.weekError = 'No se pudo cargar la semana: ' + this.msg(e); }
      if (g === this.gen.week) this.weekLoading = false;
    },
    async loadList() {
      const r = this.listRange; if (!r) return;
      const g = ++this.gen.list; this.listLoading = true; this.listError = ''; this.listLimit = 200;
      if (r.from > r.to) { this.listEntries = []; this.listLoading = false; this.listError = 'La fecha «Desde» no puede ser posterior a «Hasta».'; return; }
      try {
        const member_id = !this.canViewAll || this.f.member === 'me' ? this.meId : this.f.member || null;
        const [rows] = await Promise.all([api().entries(app().tenant.id, { from: r.from, to: r.to, member_id }), this.loadSheets({ from: weekStart(r.from), to: r.to, member_id: member_id || undefined })]);
        if (g !== this.gen.list) return;
        this.listEntries = rows;
      } catch (e) { if (g === this.gen.list) this.listError = 'No se pudieron cargar las horas: ' + this.msg(e); }
      if (g === this.gen.list) this.listLoading = false;
    },
    async loadTeam() {
      if (!this.canViewAll) return;
      this.loadQueue();
      const r = rangeFor(this.teamRange, app().today), g = ++this.gen.team; this.teamLoading = true; this.teamError = '';
      try {
        const rows = await api().entries(app().tenant.id, { from: r.from, to: r.to });
        if (g !== this.gen.team) return;
        this.teamEntries = rows;
      } catch (e) { if (g === this.gen.team) this.teamError = 'No se pudo cargar el equipo: ' + this.msg(e); }
      if (g === this.gen.team) this.teamLoading = false;
    },

    // ---------------------------------------------------------------- referencias
    projectById(id) { return this.projects.find(p => p.id === id); },
    clientOf(p) { return p && this.clients.find(c => c.id === p.client_id); },
    isInternal(projectId) { return !!this.clientOf(this.projectById(projectId))?.is_internal; },
    projectName(id) { return this.projectById(id)?.name || 'Proyecto sin acceso'; },
    clientLabel(projectId) { const c = this.clientOf(this.projectById(projectId)); return c?.is_internal ? 'Interno' : c?.name || ''; },
    taskTitle(id) { return id ? this.tasks.find(t => t.id === id)?.title || 'Tarea' : ''; },
    memberName(id) { return this.members.find(m => m.id === id)?.name || '—'; },
    get activeMembers() { return this.members.filter(m => m.active !== false && !A.isPendingMember(m)); },
    groupsFor(include) { return projectGroups(this.projects, this.clients, { include }); },
    tasksFor(projectId, include) { return this.tasks.filter(t => t.project_id === projectId && (t.status !== 'done' || t.id === include)); },
    get listClients() { return this.clients.filter(c => !c.archived_at).sort((a, b) => (a.is_internal - b.is_internal) || a.name.localeCompare(b.name, 'es')); },
    get listProjects() { return this.projects.filter(p => !this.f.client || p.client_id === this.f.client).sort((a, b) => a.name.localeCompare(b.name, 'es')); },
    get noProjects() { return this.loaded && !this.loading && !this.projects.some(loggable); },

    // ---------------------------------------------------------------- cronómetro
    get timerStoreKey() { return app().tenant && this.meId ? timerKey(app().tenant.id, this.meId) : ''; },
    readTimer() {
      this.timer = this.timerStoreKey ? parseTimer(store.get(this.timerStoreKey, '')) : null;
      clearInterval(this.tick); this.tick = null;
      if (this.timer) { this.now = Date.now(); this.tick = setInterval(() => { this.now = Date.now(); }, 1000); }
    },
    writeTimer(t) {
      const k = this.timerStoreKey; if (!k) return;
      if (t) store.set(k, JSON.stringify({ ...t, label: [this.projectName(t.project_id), this.taskTitle(t.task_id)].filter(Boolean).join(' · ') })); else try { localStorage.removeItem(k); } catch (_) {}
      this.readTimer();
      window.dispatchEvent(new CustomEvent('gf:timer'));   // la pastilla del shell se actualiza al instante
    },
    get clock() { return this.timer ? fmtClock(this.now - this.timer.started_at) : '0:00:00'; },
    get timerLabel() { const t = this.timer; return t ? [this.projectName(t.project_id), this.taskTitle(t.task_id)].filter(Boolean).join(' · ') : ''; },
    get timerSub() { const t = this.timer; return t ? this.clientLabel(t.project_id) + ' · desde las ' + new Date(t.started_at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: app().cfg.TIMEZONE || undefined }) : ''; },

    /** Público: arranca el cronómetro. Sin proyecto, pide elegirlo. Si ya hay uno corriendo, pregunta qué hacer. */
    async startTimer({ project_id = '', task_id = '' } = {}) {
      if (!this.canOwn) return app().toast('error', 'No podés cargar horas', MSG.noPerm);
      if (!this.loaded) await this.load();
      if (this.timer) { this.pendingStart = { project_id, task_id }; this.$refs.conflict.showModal(); return; }
      if (project_id) {
        const p = this.projectById(project_id);
        if (!loggable(p)) return app().toast('error', 'No se puede iniciar el cronómetro', 'No se pueden cargar horas en un proyecto archivado o cancelado.');
        this.writeTimer({ project_id, task_id: task_id || null, note: '', started_at: Date.now() });
        app().toast('success', 'Cronómetro en marcha', this.timerLabel);
        return;
      }
      this.openTimerDialog(false, { project_id, task_id });
    },
    openTimerDialog(editing, preset = {}) {
      const t = editing ? this.timer : null;
      this.tm = { project_id: t?.project_id || preset.project_id || this.lastProject || '', task_id: t?.task_id || preset.task_id || '', note: t?.note || '', editing: !!editing, error: '' };
      this.$refs.timerDlg.showModal();
      requestAnimationFrame(() => (this.tm.project_id ? this.$refs.tmNote : this.$refs.tmProject)?.focus());
    },
    submitTimer() {
      const t = this.tm; t.error = '';
      if (!t.project_id) { t.error = 'Elegí un proyecto.'; this.$refs.tmProject?.focus(); return; }
      if (!loggable(this.projectById(t.project_id))) return (t.error = 'No se pueden cargar horas en un proyecto archivado o cancelado.');
      if (t.note.length > 1000) return (t.error = 'La nota es demasiado larga (máximo 1000 caracteres).');
      const started_at = t.editing && this.timer ? this.timer.started_at : Date.now();
      this.writeTimer({ project_id: t.project_id, task_id: t.task_id || null, note: t.note.trim(), started_at });
      this.lastProject = t.project_id;
      this.$refs.timerDlg.close();
      if (!t.editing) app().toast('success', 'Cronómetro en marcha', this.timerLabel);
    },
    discardTimer() { this.writeTimer(null); app().toast('info', 'Cronómetro descartado', 'No se guardó ninguna hora.'); },
    /** Para el cronómetro y guarda la entrada. Más de 10 h: pide confirmar. */
    async stopTimer(force = false) {
      const t = this.timer; if (!t) return false;
      if (!this.loaded) await this.load();   // se puede parar desde otra pantalla, antes de abrir Horas
      const minutes = timerMinutes(t.started_at, Date.now());
      if (!force && minutes > LONG_TIMER_MIN) { this.longMin = minutes; this.$refs.longDlg.showModal(); return false; }
      const date = dayIn(t.started_at, app().cfg.TIMEZONE) || app().today;
      if (minutes > MAX_MIN) { this.$refs.longDlg.close(); this.editTimerEntry(); return false; }
      this.busy = true;
      try {
        const row = await api().create({ member_id: this.meId, project_id: t.project_id, task_id: t.task_id, date, minutes, billable: !this.isInternal(t.project_id), note: t.note });
        this.writeTimer(null); this.$refs.longDlg?.close();
        this.merge(row); changed();
        app().toast('success', 'Guardaste ' + this.fmtHours(minutes) + ' h', this.projectName(row.project_id));
        this.busy = false; return true;
      } catch (e) { app().toast('error', 'No se pudo guardar el cronómetro', this.msg(e)); }
      this.busy = false; return false;
    },
    /** Cronómetro largo: lo pasa a la carga rápida para corregir la duración antes de guardar. */
    editTimerEntry() {
      const t = this.timer; if (!t) return;
      this.$refs.longDlg.close();
      const minutes = Math.min(MAX_MIN, timerMinutes(t.started_at, Date.now()));
      this.openLog({ project_id: t.project_id, task_id: t.task_id, date: dayIn(t.started_at, app().cfg.TIMEZONE), duration: this.fmtHours(minutes), note: t.note, fromTimer: true });
    },
    async resolveConflict(mode) {
      const next = this.pendingStart || {}; this.$refs.conflict.close();
      if (mode === 'save') { if (!(await this.stopTimer())) return; }
      else if (mode === 'replace') this.writeTimer(null);
      else return;
      this.pendingStart = null;
      this.startTimer(next);
    },
    toggleTimer() { return this.timer ? this.stopTimer() : this.startTimer({}); },

    // ---------------------------------------------------------------- carga rápida / edición
    /** Público: abre el formulario de carga con eso elegido. */
    async openLog({ project_id = '', task_id = '', date = '', duration = '', note = '', member_id = '', fromTimer = false } = {}) {
      if (!this.canOwn) return app().toast('error', 'No podés cargar horas', MSG.noPerm);
      if (!this.loaded) await this.load();
      const pid = project_id || this.lastProject || '';
      this.log = { ...blankLog(), member_id: member_id || (this.canManageAll && this.tab === 'week' ? this.weekMember : '') || this.meId,
        date: date || app().today, project_id: loggable(this.projectById(pid)) ? pid : '', task_id: task_id || '', duration, note, fromTimer };
      this.log.billable = !this.isInternal(this.log.project_id);
      this.logError = ''; this.logSaved = ''; this.logCount = 0; this.logTried = false; this.logSnap = this.logKey;
      this.$refs.logDrawer.showModal(); this.guardLog();
      requestAnimationFrame(() => (this.log.project_id ? this.$refs.logDuration : this.$refs.logProject)?.focus());
    },
    openEdit(e) {
      if (!e) return;
      this.day && this.$refs.dayDlg.close();
      this.log = { id: e.id, member_id: e.member_id, date: e.date, project_id: e.project_id, task_id: e.task_id || '', duration: this.fmtHours(e.minutes),
        billable: e.billable !== false, note: e.note || '', invoice_id: e.invoice_id, orig: e };
      this.logError = ''; this.logSaved = ''; this.logTried = false; this.logSnap = this.logKey;
      this.$refs.logDrawer.showModal(); this.guardLog();
      requestAnimationFrame(() => this.$refs.logDuration?.focus());
    },
    get logKey() { const l = this.log; return JSON.stringify([l.member_id, l.project_id, l.task_id, l.date, l.duration.trim(), !!l.billable, l.note.trim()]); },
    get logDirty() { return this.logKey !== this.logSnap; },
    guardLog() { guardDialog(this.$refs.logDrawer, () => !this.logReadonly && this.logDirty); },
    closeLog() { return closeGuarded(this.$refs.logDrawer); },
    focusLogErr() { focusFirstError(this.$refs.logDrawer); },
    /** Por qué es de solo lectura (aviso neutro, no un error). */
    get logWhy() {
      const o = this.log.orig, lock = o && !this.canManageAll ? this.lockFor(o.member_id, o.date) : null;
      return o?.invoice_id ? MSG.invoiced + ' Para corregirla, anulá o ajustá la factura.' : lock ? weekLockMessage(lock, weekStart(o.date)) : MSG.own;
    },
    /** Errores por campo, en el orden de la pantalla (solo después de intentar guardar). */
    get logErrs() {
      if (!this.logTried || this.logReadonly) return {};
      const l = this.log, e = {}, m = this.logMinutes;
      if (!l.project_id) e.project = 'Elegí un proyecto.';
      if (!l.date) e.date = 'Elegí la fecha.'; else if (l.date > app().today) e.date = 'No se pueden cargar horas en una fecha futura.';
      if (!l.duration.trim() || m == null) e.duration = l.duration.trim() ? 'No entendí la duración. Probá con 1:30, 1,5, 90m o 2h.' : 'Escribí la duración: 1:30, 1,5, 90m o 2h.';
      else if (m < 1 || m > MAX_MIN) e.duration = 'La duración tiene que ser de 1 minuto a 24 horas.';
      return e;
    },
    get logErrCount() { return Object.keys(this.logErrs).length; },
    get logReadonly() { return !!this.log.id && !this.canEdit(this.log.orig); },
    get logMinutes() { return A.parseDuration(this.log.duration); },
    get logInternal() { return this.isInternal(this.log.project_id); },
    get logHint() {
      const s = this.log.duration.trim(); if (!s) return 'Por ejemplo 1:30, 1,5, 90m o 2h';
      const m = this.logMinutes; if (m == null) return 'No entendí la duración. Probá con 1:30, 1,5, 90m o 2h.';
      if (m < 1 || m > MAX_MIN) return 'Tiene que ser de 1 minuto a 24 horas.';
      return '= ' + this.fmtHours(m) + ' h (' + this.hoursText(m, 2) + ')';
    },
    get logHintBad() { const s = this.log.duration.trim(), m = this.logMinutes; return !!s && (m == null || m < 1 || m > MAX_MIN); },
    onLogProject() { this.log.task_id = ''; this.log.billable = !this.logInternal; },
    setDuration(v) { this.log.duration = v; this.$refs.logDuration?.focus(); },
    onLogKey(e) {
      if (e.key !== 'Enter' || e.isComposing || !e.target.matches('input')) return;
      e.preventDefault(); this.saveLog(!(e.metaKey || e.ctrlKey) && !this.log.id);
    },
    async saveLog(another = false) {
      if (this.busy || this.logReadonly) return;
      const l = this.log, minutes = this.logMinutes;
      this.logError = ''; this.logSaved = '';
      this.logTried = true;
      if (this.logErrCount) { this.$nextTick(() => this.focusLogErr()); return; }
      const row = { member_id: l.member_id || this.meId, project_id: l.project_id, task_id: l.task_id || null, date: l.date, minutes, billable: this.logInternal ? false : !!l.billable, note: l.note.trim() || null };
      const project = this.projectById(row.project_id), task = row.task_id ? this.tasks.find(t => t.id === row.task_id) : null;
      const err = validateEntry(row, { today: app().today, project, task, checkProject: !l.id || l.orig?.project_id !== row.project_id });
      if (err) { this.logError = err; return; }
      this.busy = true;
      try {
        const saved = l.id ? await api().update(l.id, row) : await api().create(row);
        this.merge(saved); changed();
        this.lastProject = row.project_id;
        if (l.fromTimer) this.writeTimer(null);
        const what = this.fmtHours(minutes) + ' h en ' + this.projectName(row.project_id);
        if (another) {
          this.logCount++; this.logSaved = 'Guardado: ' + what + '. Cargá la siguiente.';
          Object.assign(this.log, { id: null, duration: '', note: '', fromTimer: false }); this.logTried = false; this.logSnap = this.logKey;
          requestAnimationFrame(() => this.$refs.logDuration?.focus());
        } else {
          this.$refs.logDrawer.close();
          app().toast('success', l.id ? 'Horas actualizadas' : 'Horas cargadas', what);
        }
      } catch (e) { this.logError = this.msg(e); app().toast('error', 'No se pudo guardar', this.msg(e)); }
      this.busy = false;
    },
    /** Pone una entrada nueva o editada en las listas cargadas, sin volver a pedir todo. */
    merge(row) {
      const put = (list, keep) => { const i = list.findIndex(x => x.id === row.id); if (i >= 0) keep ? list.splice(i, 1, row) : list.splice(i, 1); else if (keep) list.push(row); };
      const inWeek = this.week && row.date >= this.week && row.date <= A.addDays(this.week, 6) && row.member_id === (this.weekMember || this.meId);
      put(this.weekEntries, inWeek);
      const r = this.listRange, lm = !this.canViewAll || this.f.member === 'me' ? this.meId : this.f.member;
      put(this.listEntries, !!r && row.date >= r.from && row.date <= r.to && (!lm || row.member_id === lm));
      const t = rangeFor(this.teamRange, app().today);
      put(this.teamEntries, row.date >= t.from && row.date <= t.to);
      this.listEntries.sort(byDateDesc);
    },
    drop(id) { for (const k of ['weekEntries', 'listEntries', 'teamEntries']) this[k] = this[k].filter(e => e.id !== id); },
    askDelete(e) { this.del = e; this.day && this.$refs.dayDlg.close(); this.$refs.logDrawer.open && this.$refs.logDrawer.close(); this.$refs.delDlg.showModal(); },
    async confirmDelete() {
      const e = this.del; if (!e || this.busy) return;
      this.busy = true;
      try { await api().remove(e.id); this.drop(e.id); changed(); this.$refs.delDlg.close(); app().toast('success', 'Horas borradas', this.fmtHours(e.minutes) + ' h en ' + this.projectName(e.project_id)); }
      catch (err) { app().toast('error', 'No se pudieron borrar', this.msg(err)); }
      this.busy = false;
    },

    // ---------------------------------------------------------------- semana
    get grid() {
      const g = buildWeekGrid(this.weekEntries, this.week || weekStart(app().today), this.extraRows);
      const name = r => [this.clientOf(this.projectById(r.project_id))?.is_internal ? '~' : '', this.clientLabel(r.project_id), this.projectName(r.project_id), this.taskTitle(r.task_id)].join('\u0001');
      g.rows.sort((a, b) => name(a).localeCompare(name(b), 'es'));
      return g;
    },
    get weekLabel() {
      const a = this.week, b = A.addDays(a, 6), sameMonth = a.slice(0, 7) === b.slice(0, 7);
      return (sameMonth ? Number(a.slice(8)) : this.fmtShort(a)) + ' – ' + this.fmtShort(b, a.slice(0, 4) !== app().today.slice(0, 4));
    },
    get isThisWeek() { return this.week === weekStart(app().today); },
    get canNextWeek() { return this.week < weekStart(app().today); },
    goWeek(n) {
      const w = n === 0 ? weekStart(app().today) : A.addDays(this.week, 7 * n);
      if (w > weekStart(app().today)) return;
      this.week = w; this.mDay = this.isThisWeek ? this.todayIdx : 0; this.cal.events = []; this.loadWeek();
    },
    get todayIdx() { return Math.max(0, Math.min(6, A.dayNum(app().today) - A.dayNum(this.week))); },
    setWeekMember(id) { this.weekMember = id; this.extraRows = []; if (id !== this.meId) this.cal.open = false; this.loadWeek(); },
    get weekMemberObj() { return this.members.find(m => m.id === this.weekMember) || {}; },
    get capacity() { return Number(this.weekMemberObj.weekly_capacity_minutes) || 0; },
    get capPct() { return this.capacity ? (this.grid.total / this.capacity) * 100 : 0; },
    /** % de la capacidad semanal que «debería» estar cargado a hoy (días hábiles transcurridos). */
    get capExpected() {
      if (this.week > app().today) return 0;
      if (A.addDays(this.week, 6) < app().today) return 100;
      return (A.workdays(this.week, app().today) / 5) * 100;
    },
    get capNote() {
      if (!this.capacity) return 'Esta persona no tiene capacidad semanal cargada (se configura en Equipo).';
      const left = this.capacity - this.grid.total;
      if (left < 0) return 'Pasaste la capacidad semanal por ' + this.hoursText(-left) + '.';
      if (!this.isThisWeek) return 'Faltaron ' + this.hoursText(left) + ' para completar la capacidad.';
      return 'Faltan ' + this.hoursText(left) + '. La marca indica lo esperable a hoy (' + this.hoursText(Math.round(this.capacity * this.capExpected / 100)) + ').';
    },
    A_parse(v) { return A.parseDuration(v); },
    get capPace() { return this.capPct > 100 ? 'over' : this.capExpected && this.capPct < this.capExpected * 0.5 ? 'warn' : 'ok'; },
    isFuture(d) { return d > app().today; },
    isToday(d) { return d === app().today; },
    dayHead(d, i) { return DOW[i] + ' ' + Number(d.slice(8)); },
    cellText(c) { return c.minutes ? this.fmtHours(c.minutes) : ''; },
    cellLocked(c) { return c.entries.length === 1 && !!c.entries[0].invoice_id; },
    cellMulti(c) { return c.entries.length > 1; },
    cellLabel(r, c) { return this.projectName(r.project_id) + (r.task_id ? ', ' + this.taskTitle(r.task_id) : '') + ', ' + this.fmtLong(c.date); },
    async editCell(r, i, el) {
      const c = r.cells[i], raw = el.value.trim(), key = r.key + '@' + i;
      if (!this.weekEditable || this.savingCell === key) return;
      const min = raw === '' ? 0 : A.parseDuration(raw);
      if (min == null || min > MAX_MIN) {
        el.value = this.cellText(c);
        return app().toast('error', min == null ? 'No entendí «' + raw + '»' : 'Demasiadas horas para un día', 'Probá con 1:30, 1,5, 90m o 2h (máximo 24 h).');
      }
      const plan = planCellEdit(c.entries, min);
      if (plan.action === 'none') { el.value = this.cellText(c); return; }
      if (plan.action === 'open') { el.value = this.cellText(c); return this.openDay(r, i); }
      if (plan.entry?.invoice_id) { el.value = this.cellText(c); return app().toast('error', 'No se puede cambiar', MSG.invoiced); }
      this.savingCell = key;
      try {
        if (plan.action === 'create') {
          const inherit = r.cells.flatMap(x => x.entries)[0];
          const billable = this.isInternal(r.project_id) ? false : inherit ? inherit.billable !== false : true;
          this.merge(await api().create({ member_id: this.weekMember || this.meId, project_id: r.project_id, task_id: r.task_id, date: c.date, minutes: min, billable, note: null }));
        } else if (plan.action === 'update') {
          const e = plan.entry;
          this.merge(await api().update(e.id, { project_id: e.project_id, task_id: e.task_id, date: e.date, minutes: min, billable: e.billable, note: e.note }));
        } else {
          await api().remove(plan.entry.id); this.drop(plan.entry.id);
        }
        changed();
      } catch (e) { el.value = this.cellText(c); app().toast('error', 'No se pudo guardar', this.msg(e)); }
      this.savingCell = '';
    },
    cellKey(ev, ri, i) {
      const el = ev.target;
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); el.value = el.defaultValue; el.blur(); return; }
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const scope = el.closest('[data-grid]'), next = scope?.querySelector(`[data-r="${ri + 1}"][data-d="${i}"]`);
        next && !next.disabled ? next.focus() : el.blur();
      }
    },
    openDay(r, i) { const c = r.cells[i]; this.day = { row: r, date: c.date, entries: [...c.entries].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))) }; this.$refs.dayDlg.showModal(); },
    addDayEntry() { const d = this.day; this.$refs.dayDlg.close(); this.openLog({ project_id: d.row.project_id, task_id: d.row.task_id, date: d.date, member_id: this.weekMember }); },
    addGridRow() {
      const { project_id, task_id } = this.addRow; if (!project_id) return;
      if (!this.grid.rows.some(r => r.key === rowKey(project_id, task_id))) this.extraRows.push({ project_id, task_id: task_id || null });
      this.addRow = { project_id: '', task_id: '' };
      this.$nextTick(() => {
        const ri = this.grid.rows.findIndex(r => r.key === rowKey(project_id, task_id)), d = this.isThisWeek ? this.todayIdx : 0;
        document.querySelector(`[data-module="time"] [data-grid]:not([hidden]) [data-r="${ri}"][data-d="${window.matchMedia('(max-width: 40rem)').matches ? this.mDay : d}"]`)?.focus();
      });
    },
    removeExtra(r) { this.extraRows = this.extraRows.filter(x => rowKey(x.project_id, x.task_id) !== r.key); },
    isExtra(r) { return !r.total && this.extraRows.some(x => rowKey(x.project_id, x.task_id) === r.key); },
    /** Filas de la semana anterior (los mismos proyectos y tareas suelen repetirse). */
    async copyLastWeek() {
      try {
        const prev = A.addDays(this.week, -7), rows = await api().entries(app().tenant.id, { from: prev, to: A.addDays(prev, 6), member_id: this.weekMember || this.meId });
        const have = new Set(this.grid.rows.map(r => r.key)); let n = 0;
        for (const e of rows) { const k = rowKey(e.project_id, e.task_id); if (!have.has(k) && loggable(this.projectById(e.project_id))) { have.add(k); this.extraRows.push({ project_id: e.project_id, task_id: e.task_id || null }); n++; } }
        app().toast('info', n ? 'Se agregaron ' + this.plural(n, 'fila', 'filas') : 'No hay filas nuevas', n ? 'Son los proyectos de la semana pasada. Completá las horas.' : 'La semana pasada no tiene otros proyectos.');
      } catch (e) { app().toast('error', 'No se pudo leer la semana pasada', this.msg(e)); }
    },

    // ---------------------------------------------------------------- lista
    get listRange() { const f = this.f; return f.range === 'custom' ? (f.from && f.to ? { from: f.from, to: f.to } : null) : rangeFor(f.range, app().today); },
    get filtered() {
      const f = this.f, q = f.q.trim().toLowerCase();
      return this.listEntries.filter(e => {
        if (f.project && e.project_id !== f.project) return false;
        if (f.client && this.projectById(e.project_id)?.client_id !== f.client) return false;
        if (f.billable === 'yes' && e.billable === false) return false;
        if (f.billable === 'no' && e.billable !== false) return false;
        if (q && !(`${e.note || ''} ${this.projectName(e.project_id)} ${this.taskTitle(e.task_id)} ${this.clientLabel(e.project_id)}`.toLowerCase().includes(q))) return false;
        return true;
      });
    },
    get showPerson() { return this.canViewAll && this.f.member !== 'me'; },
    get shown() { return this.filtered.slice(0, this.listLimit); },
    get totals() { return listTotals(this.filtered); },
    get filterCount() { const f = this.f; return [f.client, f.project, f.billable, this.canViewAll && f.member !== 'me' ? 1 : ''].filter(Boolean).length; },
    get filtersActive() { const f = this.f; return !!(f.client || f.project || f.billable || f.q || f.range !== 'week' || (this.canViewAll && f.member !== 'me')); },
    clearFilters() { this.f = { ...DEFAULT_F }; this.loadList(); },
    /** Texto del chip de persona. */
    get memberChip() { const m = this.f.member; return m === 'me' ? 'Mis horas' : m === '' ? 'Todo el equipo' : this.memberName(m); },
    /** Cierra el popover de una opción de selección única (el de selección múltiple queda abierto). */
    closePop(el) { const b = el.closest('.popover')?.querySelector('.chip-btn'); if (b && b.getAttribute('aria-expanded') === 'true') b.click(); },
    get rangeText() { const r = this.listRange; return r ? this.fmtShort(r.from) + ' – ' + this.fmtShort(r.to) : ''; },
    exportCsv() {
      const list = this.filtered; if (!list.length) return app().toast('info', 'No hay horas para exportar', 'Cambiá los filtros.');
      const header = ['Fecha', 'Persona', 'Cliente', 'Proyecto', 'Tarea', 'Horas', 'Minutos', 'Facturable', 'Facturada', 'Nota'];
      const rows = list.map(e => [e.date, this.memberName(e.member_id), this.clientLabel(e.project_id), this.projectName(e.project_id), this.taskTitle(e.task_id),
        decimalHours(e.minutes), e.minutes, e.billable === false ? 'No' : 'Sí', e.invoice_id ? 'Sí' : 'No', e.note || '']);
      const r = this.listRange, blob = new Blob([toCsv(header, rows)], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `horas_${r.from}_${r.to}.csv`;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      app().toast('success', 'CSV descargado', this.plural(list.length, 'entrada', 'entradas') + ' · ' + this.hoursText(this.totals.minutes));
    },

    // ---------------------------------------------------------------- equipo
    get team() {
      // Capacidad esperable a hoy (días hábiles transcurridos) y capacidad real del período completo: «Sobrecarga» solo si lo cargado supera esta última.
      const r = rangeFor(this.teamRange, app().today), full = rangeFor({ week_todate: 'week', month_todate: 'month' }[this.teamRange] || this.teamRange, app().today);
      const u = A.utilization(this.members, this.teamEntries, r.from, r.to), uf = A.utilization(this.members, this.teamEntries, full.from, full.to);
      const fullCap = new Map(uf.rows.map(x => [x.member_id, x.capacity]));
      const rows = u.rows.map(x => {
        const full_capacity = fullCap.get(x.member_id) ?? x.capacity;
        return { ...x, full_capacity, name: this.memberName(x.member_id), title: this.members.find(m => m.id === x.member_id)?.title || '',
          state: full_capacity && x.logged > full_capacity ? 'over' : x.capacity && x.utilization_pct > 100 ? 'ahead' : x.capacity && x.utilization_pct < 50 ? 'low' : 'ok' };
      }).sort((a, b) => a.utilization_pct - b.utilization_pct);
      const partial = this.teamRange === 'week_todate' || this.teamRange === 'month_todate';
      return { ...u, rows, range: r, full, partial, total: { ...u.total, full_capacity: A.sum(rows, x => x.full_capacity) },
        low: rows.filter(x => x.state === 'low').length, over: rows.filter(x => x.state === 'over').length, ahead: rows.filter(x => x.state === 'ahead').length };
    },
    /** Horas → Equipo con un período ('week_todate' | 'month_todate' | 'last30'). Lo usan Inicio, Capacidad y Reportes (app().openUtilization). */
    openTeam(range = 'last30') { if (!this.canViewAll) return; if (TEAM_RANGES.some(([k]) => k === range)) this.teamRange = range; this.tab = 'team'; },
        teamPace(x) { return x.state === 'over' ? 'pace-over' : x.state === 'low' ? 'pace-warn' : 'pace-ok'; },
    openPerson(id) { this.weekMember = id; this.week = weekStart(app().today); this.extraRows = []; this.tab = 'week'; },
    // ---------------------------------------------------------------- atajos y paleta
    onKey(e) {
      if (app().page !== 'time' || !this.loaded) return;
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]') || e.target.closest?.('input, textarea, select, [contenteditable]')) return;
      const k = e.key.toLowerCase();
      if (k === 't' && this.canOwn) { e.preventDefault(); this.toggleTimer(); }
      else if (k === 'n' && this.canOwn) { e.preventDefault(); this.openLog({}); }
      else if (k === '/' && this.tab === 'list') { e.preventDefault(); this.$refs.search?.focus(); }
      else if (this.tab === 'week' && e.key === 'ArrowLeft') this.goWeek(-1);
      else if (this.tab === 'week' && e.key === 'ArrowRight' && this.canNextWeek) this.goWeek(1);
    },
    commands() {
      if (!app().has(P.OWN)) return [];
      const go = fn => () => { app().go('time'); requestAnimationFrame(fn); };
      return [
        { label: 'Iniciar cronómetro', icon: 'play', run: go(() => this.startTimer({})) },
        ...(this.timer ? [{ label: 'Parar cronómetro y guardar', sub: this.clock, icon: 'stop', run: go(() => this.stopTimer()) }] : []),
        { label: 'Cargar horas', icon: 'timer', run: go(() => this.openLog({})) },
      ];
    },
  };
}

register({
  id: 'time', path: 'horas', label: 'Horas', icon: 'timer', group: 'Operación', order: 50,
  permission: ['horas:own', 'horas:view_all'], template: '/views/time.html', component: timePage,
  commands: () => instanceOf('time')?.commands() || [],
});
