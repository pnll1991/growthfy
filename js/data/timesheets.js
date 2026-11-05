// Horas con menos fricción: funciones puras (tests/timesheets.test.mjs). Las usan Horas, Tareas, la demo y las alertas.
//  * Semanas: cuándo una semana está bloqueada y con qué texto (los mismos que private.week_lock_msg en la base).
//  * Calendario: qué proyecto sugiere el título de un evento.
//  * «Proponer mi semana»: arma horas para los días sin cargar con el calendario, las tareas en curso y la semana anterior.
//  * Menciones en comentarios: qué se está escribiendo después de «@», cómo se inserta y quiénes quedan mencionados.
import * as A from './agency.js';

// ---------------------------------------------------------------- semanas
/** Lunes de la semana de una fecha (AAAA-MM-DD). */
export function mondayOf(d) { const w = new Date(A.dayNum(d) * 864e5).getUTCDay(); return A.addDays(d, -((w + 6) % 7)); }
/** «2/11» (día/mes sin ceros), como en los mensajes de la base. */
export const dayMonth = d => `${Number(d.slice(8, 10))}/${Number(d.slice(5, 7))}`;
/** «02/11», como en el título de las alertas. */
export const ddmm = d => d.split('-').reverse().slice(0, 2).join('/');

export const SHEET_STATUS = { open: 'Abierta', submitted: 'Enviada', approved: 'Aprobada', rejected: 'Rechazada', closed: 'Cerrada' };

/**
 * ¿Está bloqueada la semana? → 'approved' | 'submitted' | 'closed' | null.
 * status: el de su fila de timesheet (o null); lockDays: tenant_settings.timesheet_lock_days (null = sin cierre automático).
 */
export function weekLock({ status = null, week, today, lockDays = null }) {
  if (status === 'approved' || status === 'submitted') return status;
  if (lockDays != null && status !== 'rejected' && week && today && A.dayNum(today) > A.dayNum(week) + 6 + Number(lockDays)) return 'closed';
  return null;
}
/** El mensaje de la base para una semana bloqueada (ver docs/DATA-MODEL.md → timesheet). */
export function weekLockMessage(reason, week) {
  const w = 'La semana del ' + dayMonth(week);
  if (reason === 'approved') return w + ' ya está aprobada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedile a quien aprueba las horas que la reabra.';
  if (reason === 'submitted') return w + ' ya está enviada: no se pueden cargar, cambiar ni borrar horas. Para corregirla, retirá el envío.';
  if (reason === 'closed') return w + ' ya está cerrada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedíselo a quien administra las horas.';
  return '';
}
/** Estado para mostrar: open | submitted | approved | rejected | closed. */
export function sheetState(sheet, { week, today, lockDays = null }) {
  const lock = weekLock({ status: sheet?.status || null, week, today, lockDays });
  return lock || sheet?.status || 'open';
}

/** Texto de una línea, de hasta 140 caracteres, para el detalle de una alerta (private.alert_snippet). */
export function alertSnippet(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim(), chars = [...s];
  return chars.length > 140 ? chars.slice(0, 139).join('') + '…' : s;
}

// ---------------------------------------------------------------- sugerencia de proyecto desde un evento
export const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// palabras que no identifican a un cliente por sí solas
const GENERIC = new Set(['de', 'del', 'la', 'las', 'los', 'el', 'y', 'con', 'para', 'por', 'sa', 'srl', 'sas', 'inc', 'hnos', 'estudio', 'clinica', 'grupo', 'agencia',
  'digital', 'interno', 'gestion', 'proyecto', 'cliente', 'reunion', 'llamada', 'web', 'redes', 'sociales', 'social', 'ads', 'nuevo', 'nueva']);
const has = (hay, needle) => !!needle && (' ' + hay + ' ').includes(' ' + needle + ' ');

/**
 * Proyecto que sugiere el título de un evento: primero un proyecto nombrado tal cual, después un cliente (por su nombre completo o
 * una palabra distintiva) con su proyecto mensual activo o el primero que se pueda cargar. → { project_id, by: 'project' | 'client' } o null.
 * projects: [{ id, name, client_id, kind, status, archived_at }] (solo se usan los que aceptan horas); clients: [{ id, name, is_internal, archived_at }].
 */
export function suggestProject(title, projects, clients) {
  const t = norm(title); if (!t) return null;
  const ok = p => p && !p.archived_at && p.status !== 'cancelled';
  const clientOf = new Map(clients.map(c => [c.id, c]));
  let best = null;
  for (const p of projects) {
    const c = clientOf.get(p.client_id); if (!ok(p) || c?.is_internal || c?.archived_at) continue;
    const n = norm(p.name);
    if (n.length >= 3 && !GENERIC.has(n) && has(t, n) && (!best || n.length > best.len)) best = { project_id: p.id, by: 'project', len: n.length };
  }
  if (best) return { project_id: best.project_id, by: 'project' };
  let hit = null;
  for (const c of clients) {
    if (c.is_internal || c.archived_at) continue;
    const n = norm(c.name), words = n.split(' ').filter(w => w.length >= 4 && !GENERIC.has(w));
    const score = has(t, n) ? 100 + n.length : Math.max(0, ...words.filter(w => has(t, w)).map(w => w.length));
    if (score > 0 && (!hit || score > hit.score)) hit = { c, score };
  }
  if (!hit) return null;
  const list = projects.filter(p => p.client_id === hit.c.id && ok(p))
    .sort((a, b) => (b.kind === 'retainer' && b.status === 'active') - (a.kind === 'retainer' && a.status === 'active') || (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) || a.name.localeCompare(b.name, 'es'));
  return list[0] ? { project_id: list[0].id, by: 'client' } : null;
}

// ---------------------------------------------------------------- proponer mi semana
/** Redondea a múltiplos de `step` minutos (mínimo uno). */
export const roundTo = (min, step = 15) => Math.max(step, Math.round((Number(min) || 0) / step) * step);
/** Redondea hacia arriba a múltiplos de `step` (una reunión de 50 minutos se carga como 1:00). */
export const ceilTo = (min, step = 15) => Math.max(step, Math.ceil((Number(min) || 0) / step) * step);
const isWeekday = d => { const w = new Date(A.dayNum(d) * 864e5).getUTCDay(); return w > 0 && w < 6; };

/**
 * Propuesta de horas para los días hábiles sin nada cargado de la semana (hasta hoy).
 *  week: lunes; today; entries: horas ya cargadas esa semana (de la persona); events: [{ uid, date, title, minutes, project_id }] del calendario
 *  (sin proyecto sugerido no se usan); tasks: tareas en curso asignadas [{ id, project_id }]; lastWeek: horas de la semana anterior;
 *  dailyMinutes: capacidad de un día; loggable(project_id) → bool.
 * Por día: 1) los eventos con proyecto (redondeados hacia arriba al cuarto de hora); 2) lo que falta hasta la capacidad del día, con el patrón del mismo día de la semana anterior
 * (escalado si no entra) o, si ese día no hubo nada, repartido entre hasta 3 tareas en curso. Todo en múltiplos de 15 minutos.
 * → [{ key, date, project_id, task_id, minutes, source: 'calendar' | 'pattern' | 'task', note }]
 */
export function proposeWeek({ week, today, entries = [], events = [], tasks = [], lastWeek = [], dailyMinutes = 480, loggable = () => true }) {
  const out = [], step = 15;
  const loadedOn = d => A.sum(entries.filter(e => e.date === d), e => e.minutes);
  const add = (r) => {
    const k = [r.date, r.project_id, r.task_id || '', r.source, r.note || ''].join('|'), prev = out.find(x => x.key === k);
    if (prev) prev.minutes += r.minutes; else out.push({ key: k, task_id: null, note: null, ...r });
  };
  for (let i = 0; i < 7; i++) {
    const d = A.addDays(week, i);
    if (d > today || !isWeekday(d) || loadedOn(d) > 0) continue;
    let used = 0;
    for (const ev of events.filter(e => e.date === d && e.project_id && loggable(e.project_id) && e.minutes > 0)) {
      const m = ceilTo(Math.min(ev.minutes, 1440), step); used += m;
      add({ date: d, project_id: ev.project_id, task_id: ev.task_id || null, minutes: m, source: 'calendar', note: ev.title || null });
    }
    const left = Math.floor((dailyMinutes - used) / step) * step;
    if (left < 30) continue;
    const prevDay = A.addDays(d, -7), groups = new Map();
    for (const e of lastWeek.filter(e => e.date === prevDay && loggable(e.project_id))) {
      const k = e.project_id + '|' + (e.task_id || ''); groups.set(k, { project_id: e.project_id, task_id: e.task_id || null, minutes: (groups.get(k)?.minutes || 0) + e.minutes });
    }
    const pattern = [...groups.values()], total = A.sum(pattern, g => g.minutes);
    if (total > 0) {
      const f = Math.min(1, left / total); let rest = left;
      for (const g of pattern.sort((a, b) => b.minutes - a.minutes)) {
        const m = Math.min(rest, Math.round((g.minutes * f) / step) * step); if (m < step) continue;
        rest -= m; add({ date: d, project_id: g.project_id, task_id: g.task_id, minutes: m, source: 'pattern' });
      }
    } else {
      const ts = tasks.filter(t => t.project_id && loggable(t.project_id)).slice(0, 3);
      if (!ts.length) continue;
      const each = Math.floor(left / ts.length / step) * step;
      if (each < step) continue;
      for (const t of ts) add({ date: d, project_id: t.project_id, task_id: t.id, minutes: each, source: 'task' });
    }
  }
  return out;
}

// ---------------------------------------------------------------- menciones
/** Lo que se está escribiendo después de «@» hasta el cursor (sin saltos de línea, hasta 3 palabras) → { start, query } o null. */
export function mentionQuery(text, caret) {
  const before = String(text ?? '').slice(0, caret), at = before.lastIndexOf('@');
  if (at < 0 || (at > 0 && !/\s/.test(before[at - 1]))) return null;
  const q = before.slice(at + 1);
  if (/[\n@]/.test(q) || q.length > 40 || q.split(' ').length > 3) return null;
  return { start: at, query: q };
}
/** Personas que coinciden con lo escrito después de «@» (por cualquier palabra del nombre, sin acentos). */
export function mentionMatches(query, members, limit = 6) {
  const q = norm(query);
  return members.filter(m => !q || norm(m.name).split(' ').some((_, i, w) => w.slice(i).join(' ').startsWith(q))).slice(0, limit);
}
/** Reemplaza «@lo escrito» por «@Nombre » → { text, caret }. */
export function insertMention(text, start, caret, name) {
  const s = String(text ?? ''), ins = '@' + name + ' ';
  return { text: s.slice(0, start) + ins + s.slice(caret), caret: start + ins.length };
}
/** Ids de las personas cuyo «@Nombre» sigue en el texto (sin repetir, en el orden de `picked`). */
export function mentionsIn(body, picked) {
  const s = String(body ?? ''), out = [];
  for (const m of picked) if (m?.id && !out.includes(m.id) && s.includes('@' + m.name)) out.push(m.id);
  return out;
}
/** Partes del texto para mostrarlo con las menciones resaltadas → [{ text, mention }]. */
export function splitMentions(body, members) {
  const s = String(body ?? ''), names = [...new Set(members.map(m => m.name).filter(Boolean))].sort((a, b) => b.length - a.length);
  const parts = []; let i = 0, buf = '';
  while (i < s.length) {
    const n = s[i] === '@' && (i === 0 || /\s/.test(s[i - 1])) ? names.find(x => s.startsWith('@' + x, i)) : null;
    if (n) { if (buf) parts.push({ text: buf, mention: false }); parts.push({ text: '@' + n, mention: true }); buf = ''; i += n.length + 1; }
    else { buf += s[i]; i++; }
  }
  if (buf) parts.push({ text: buf, mention: false });
  return parts;
}
