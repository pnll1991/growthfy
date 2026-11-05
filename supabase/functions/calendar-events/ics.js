// Parser de calendarios iCalendar (RFC 5545) para «Horas desde el calendario». Módulo puro: lo usa la Edge Function calendar-events
// (Deno) y lo prueba tests/ics.test.mjs (Node). Sin dependencias: Intl para las zonas horarias.
//
// Soporta: líneas plegadas, texto escapado, VEVENT con DTSTART/DTEND (UTC «Z», TZID o flotante) o DURATION, eventos de todo el día
// (se ignoran), STATUS:CANCELLED (se ignoran), RRULE FREQ=DAILY/WEEKLY con INTERVAL, COUNT, UNTIL y BYDAY, EXDATE y RECURRENCE-ID
// (la instancia movida reemplaza a la original). Zonas: nombres IANA, nombres de Windows (Outlook) y, si no, el desfase fijo del
// VTIMEZONE. Lo que no entiende (FREQ=MONTHLY/YEARLY, BYMONTHDAY…) no rompe: el evento queda solo con su primera fecha.

const DAY = 864e5;
const WD = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 };   // 0 = lunes
const MAX_EVENTS = 500, MAX_STEPS = 4000;

/** Nombres de zona de Windows (los usa Outlook) → IANA. */
export const WINDOWS_ZONES = {
  'Argentina Standard Time': 'America/Argentina/Buenos_Aires', 'E. South America Standard Time': 'America/Sao_Paulo', 'Montevideo Standard Time': 'America/Montevideo',
  'Pacific SA Standard Time': 'America/Santiago', 'SA Pacific Standard Time': 'America/Bogota', 'SA Western Standard Time': 'America/La_Paz',
  'Paraguay Standard Time': 'America/Asuncion', 'Central Standard Time (Mexico)': 'America/Mexico_City', 'Venezuela Standard Time': 'America/Caracas',
  'Eastern Standard Time': 'America/New_York', 'Central Standard Time': 'America/Chicago', 'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles', 'GMT Standard Time': 'Europe/London', 'Romance Standard Time': 'Europe/Paris',
  'W. Europe Standard Time': 'Europe/Berlin', 'Central Europe Standard Time': 'Europe/Budapest', 'UTC': 'UTC', 'Coordinated Universal Time': 'UTC',
};

// ---------------------------------------------------------------- lectura
/** Despliega las líneas plegadas (CRLF + espacio o tab). */
export const unfold = text => String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '');
/** Texto de iCal: \n, \, \; y \\. */
export const unescapeText = v => String(v ?? '').replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));

/** «NOMBRE;PARAM=valor;OTRO="a:b":valor» → { name, params, value }. */
export function parseLine(line) {
  let i = 0, quoted = false;
  for (; i < line.length; i++) { const c = line[i]; if (c === '"') quoted = !quoted; else if (c === ':' && !quoted) break; }
  const head = line.slice(0, i), value = line.slice(i + 1), parts = [];
  let cur = ''; quoted = false;
  for (const c of head) { if (c === '"') { quoted = !quoted; continue; } if (c === ';' && !quoted) { parts.push(cur); cur = ''; } else cur += c; }
  parts.push(cur);
  const params = {};
  for (const p of parts.slice(1)) { const k = p.indexOf('='); if (k > 0) params[p.slice(0, k).toUpperCase()] = p.slice(k + 1); }
  return { name: parts[0].toUpperCase(), params, value };
}

/** Fecha u hora de iCal → { y, m, d, h, mi, s, utc, allDay, tzid } o null. */
export function parseDateValue(value, params = {}) {
  const v = String(value ?? '').trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m || params.VALUE === 'DATE') {
    m ||= /^(\d{4})(\d{2})(\d{2})/.exec(v); if (!m) return null;
    return { y: +m[1], m: +m[2], d: +m[3], h: 0, mi: 0, s: 0, utc: false, allDay: true, tzid: null };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i.exec(v);
  if (!m) return null;
  return { y: +m[1], m: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +(m[6] || 0), utc: !!m[7], allDay: false, tzid: m[7] ? null : params.TZID || null };
}
/** DURATION («PT1H30M», «P1D», «-PT15M») → milisegundos o null. */
export function parseDuration(v) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(String(v ?? '').trim());
  if (!m) return null;
  const ms = (((+(m[2] || 0) * 7 + +(m[3] || 0)) * 24 + +(m[4] || 0)) * 60 + +(m[5] || 0)) * 60000 + +(m[6] || 0) * 1000;
  return m[1] === '-' ? -ms : ms;
}
/** «-0300» → -180 (minutos). */
const parseOffset = v => { const m = /^([+-])(\d{2})(\d{2})/.exec(String(v ?? '').trim()); return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) : null; };

/** Lee un calendario: { events: [...], zones: { TZID: desfase fijo en minutos } }. */
export function parseIcs(text) {
  const lines = unfold(text).split('\n'), events = [], zones = {}, stack = [];
  let ev = null, tz = null, sub = null;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const { name, params, value } = parseLine(raw);
    if (name === 'BEGIN') {
      const comp = value.trim().toUpperCase(); stack.push(comp);
      if (comp === 'VEVENT' && stack.length <= 2) ev = { exdates: [], params: {} };
      else if (comp === 'VTIMEZONE') tz = { id: null, std: null, any: null };
      else if (tz && (comp === 'STANDARD' || comp === 'DAYLIGHT')) sub = comp;
      continue;
    }
    if (name === 'END') {
      const comp = value.trim().toUpperCase(); stack.pop();
      if (comp === 'VEVENT' && ev) { events.push(ev); ev = null; }
      else if (comp === 'VTIMEZONE' && tz) { if (tz.id) { const off = tz.std ?? tz.any; if (off != null) zones[tz.id] = off; } tz = null; }
      else if (comp === 'STANDARD' || comp === 'DAYLIGHT') sub = null;
      continue;
    }
    const top = stack[stack.length - 1];
    if (tz && top !== 'VEVENT') {
      if (name === 'TZID' && !sub) tz.id = value.trim();
      if (name === 'TZOFFSETTO' && sub) { const o = parseOffset(value); if (sub === 'STANDARD') tz.std = o; else tz.any ??= o; }
      continue;
    }
    if (!ev || top !== 'VEVENT') continue;   // propiedades de un VALARM u otro componente anidado
    switch (name) {
      case 'UID': ev.uid = value.trim(); break;
      case 'SUMMARY': ev.title = unescapeText(value).trim(); break;
      case 'STATUS': ev.status = value.trim().toUpperCase(); break;
      case 'DTSTART': ev.start = parseDateValue(value, params); break;
      case 'DTEND': ev.end = parseDateValue(value, params); break;
      case 'DURATION': ev.duration = parseDuration(value); break;
      case 'RRULE': ev.rrule = parseRrule(value); break;
      case 'RECURRENCE-ID': ev.recurrenceId = parseDateValue(value, params); break;
      case 'EXDATE': for (const x of value.split(',')) { const d = parseDateValue(x, params); if (d) ev.exdates.push(d); } break;
      default: break;
    }
  }
  return { events, zones };
}

/** RRULE → { freq, interval, count, until, byday: [0..6] } (sin entender: { freq: 'OTHER' }). */
export function parseRrule(v) {
  const r = {}; for (const p of String(v ?? '').split(';')) { const k = p.indexOf('='); if (k > 0) r[p.slice(0, k).toUpperCase()] = p.slice(k + 1).trim(); }
  const freq = (r.FREQ || '').toUpperCase();
  const byday = r.BYDAY ? r.BYDAY.split(',').map(x => WD[x.trim().toUpperCase().replace(/^[+-]?\d+/, '')]).filter(x => x != null) : null;
  return {
    freq: freq === 'DAILY' || freq === 'WEEKLY' ? freq : 'OTHER',
    interval: Math.max(1, parseInt(r.INTERVAL, 10) || 1),
    count: r.COUNT ? Math.max(0, parseInt(r.COUNT, 10) || 0) : null,
    until: r.UNTIL ? parseDateValue(r.UNTIL, {}) : null,
    byday: byday && byday.length ? [...new Set(byday)].sort((a, b) => a - b) : null,
    unsupported: !!(r.BYMONTHDAY || r.BYMONTH || r.BYSETPOS || r.BYYEARDAY || r.BYWEEKNO || r.BYHOUR || r.BYMINUTE),
  };
}

// ---------------------------------------------------------------- zonas horarias
const validZone = z => { try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return true; } catch (_) { return false; } };
const fmtCache = new Map();
const partsFmt = tz => {
  if (!fmtCache.has(tz)) fmtCache.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  return fmtCache.get(tz);
};
/** Desfase (ms) de una zona en un instante. */
function tzOffsetMs(ms, tz) {
  const p = Object.fromEntries(partsFmt(tz).formatToParts(new Date(ms)).filter(x => x.type !== 'literal').map(x => [x.type, +x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
/** Hora local de una zona → instante (ms UTC). Maneja los cambios de horario. */
export function zonedToUtc(f, tz) {
  const guess = Date.UTC(f.y, f.m - 1, f.d, f.h, f.mi, f.s);
  const o1 = tzOffsetMs(guess, tz), t = guess - o1, o2 = tzOffsetMs(t, tz);
  return o1 === o2 ? t : guess - o2;
}
/** Día (AAAA-MM-DD) de un instante en una zona. */
export const dateIn = (ms, tz) => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(ms)); } catch (_) { return new Date(ms).toISOString().slice(0, 10); } };

/** Qué zona usar para un TZID: IANA, Windows, desfase fijo del VTIMEZONE o la de la agencia. → { tz } o { offset } */
export function resolveZone(tzid, zones, fallbackTz) {
  if (!tzid) return { tz: fallbackTz };
  const id = String(tzid).replace(/^"|"$/g, '').trim();
  if (validZone(id)) return { tz: id };
  if (WINDOWS_ZONES[id]) return { tz: WINDOWS_ZONES[id] };
  const tail = /([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)$/.exec(id);   // «/mozilla.org/…/America/New_York»
  if (tail && validZone(tail[1])) return { tz: tail[1] };
  if (zones && zones[id] != null) return { offset: zones[id] };
  return { tz: fallbackTz };
}
const toInstant = (f, zone) => (f.utc ? Date.UTC(f.y, f.m - 1, f.d, f.h, f.mi, f.s) : zone.offset != null ? Date.UTC(f.y, f.m - 1, f.d, f.h, f.mi, f.s) - zone.offset * 60000 : zonedToUtc(f, zone.tz));

// ---------------------------------------------------------------- expansión
const dayIndex = f => Date.UTC(f.y, f.m - 1, f.d) / DAY;
const fromIndex = (n, f) => { const d = new Date(n * DAY); return { ...f, y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }; };
const weekday = n => (new Date(n * DAY).getUTCDay() + 6) % 7;   // 0 = lunes

/** Fechas locales (en la zona del evento) de las instancias de una regla, en orden, hasta `stopMs`. */
function* occurrences(start, rule, zone, stopMs) {
  const first = dayIndex(start);
  const untilMs = rule.until ? (rule.until.allDay ? toInstant({ ...rule.until, h: 23, mi: 59, s: 59 }, zone) : toInstant(rule.until, zone)) : Infinity;
  let n = 0, steps = 0;
  const emit = day => { const f = fromIndex(day, start); return { f, ms: toInstant(f, zone) }; };
  if (rule.freq === 'DAILY') {
    for (let day = first; steps++ < MAX_STEPS; day += rule.interval) {
      if (rule.byday && !rule.byday.includes(weekday(day))) continue;
      const o = emit(day); if (o.ms > untilMs || o.ms > stopMs) return;
      if (rule.count != null && n >= rule.count) return;
      n++; yield o;
    }
  } else {
    const days = rule.byday || [weekday(first)], monday0 = first - weekday(first);
    for (let w = 0; steps++ < MAX_STEPS; w += rule.interval) {
      for (const wd of days) {
        const day = monday0 + w * 7 + wd; if (day < first) continue;
        const o = emit(day); if (o.ms > untilMs || o.ms > stopMs) return;
        if (rule.count != null && n >= rule.count) return;
        n++; yield o;
      }
    }
  }
}

/**
 * Eventos con hora (instancias de las repeticiones incluidas) cuyo día de inicio, en la zona de la agencia, cae entre `from` y `to`.
 * → [{ uid, title, date, start, end, minutes }] ordenados por inicio (hasta 500).
 */
export function expandEvents(parsed, { from, to, tz = 'America/Argentina/Buenos_Aires' }) {
  const { events, zones } = parsed, out = [];
  const lo = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10)) - 2 * DAY, hi = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10)) + 2 * DAY;
  const keyOf = (uid, ms) => uid + '@' + ms;
  const moved = new Set();
  for (const e of events) if (e.recurrenceId && e.uid && !e.recurrenceId.allDay) moved.add(keyOf(e.uid, toInstant(e.recurrenceId, resolveZone(e.recurrenceId.tzid, zones, tz))));
  const push = (e, startMs, durMs) => {
    const date = dateIn(startMs, tz), minutes = Math.round(durMs / 60000);
    if (date < from || date > to || minutes <= 0) return;
    out.push({ uid: e.uid || '', title: e.title || '(Sin título)', date, start: new Date(startMs).toISOString(), end: new Date(startMs + durMs).toISOString(), minutes });
  };
  for (const e of events) {
    if (!e.start || e.start.allDay || e.status === 'CANCELLED') continue;
    const zone = resolveZone(e.start.tzid, zones, tz), startMs = toInstant(e.start, zone);
    const durMs = e.end && !e.end.allDay ? toInstant(e.end, resolveZone(e.end.tzid, zones, tz)) - startMs : e.duration != null ? e.duration : 0;
    if (!(durMs > 0)) continue;
    if (!e.rrule || e.recurrenceId || e.rrule.freq === 'OTHER' || e.rrule.unsupported) { if (startMs <= hi && startMs + durMs >= lo) push(e, startMs, durMs); continue; }
    const ex = new Set(), exDays = new Set();
    for (const x of e.exdates) { if (x.allDay) exDays.add(dayIndex(x)); else ex.add(toInstant(x, resolveZone(x.tzid, zones, tz))); }
    for (const o of occurrences(e.start, e.rrule, zone, hi)) {
      if (o.ms + durMs < lo || ex.has(o.ms) || exDays.has(dayIndex(o.f)) || moved.has(keyOf(e.uid, o.ms))) continue;
      push(e, o.ms, durMs);
      if (out.length >= MAX_EVENTS) break;
    }
    if (out.length >= MAX_EVENTS) break;
  }
  return out.sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title)).slice(0, MAX_EVENTS);
}

/** Atajo: texto ICS → eventos del rango. */
export const eventsInRange = (text, opts) => expandEvents(parseIcs(text), opts);

// ---------------------------------------------------------------- dirección
/**
 * ¿Se puede bajar esta dirección? Solo https, sin usuario/contraseña, sin puertos raros, sin IPs ni nombres internos (evita que la función
 * sirva para llegar a la red interna). webcal:// se toma como https://. → { url } o { error }.
 */
export function checkIcsUrl(raw) {
  let s = String(raw ?? '').trim().replace(/^webcals?:\/\//i, 'https://');
  let u; try { u = new URL(s); } catch (_) { return { error: 'La dirección no es válida.' }; }
  if (u.protocol !== 'https:') return { error: 'La dirección tiene que empezar con https:// (o webcal://).' };
  if (u.username || u.password) return { error: 'La dirección no puede llevar usuario ni contraseña.' };
  if (u.port && u.port !== '443') return { error: 'La dirección no puede usar otro puerto.' };
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || h.startsWith('[') || /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(h)) return { error: 'La dirección tiene que ser de un servicio de calendario en internet.' };
  if (s.length > 2000) return { error: 'La dirección es demasiado larga.' };
  return { url: u.toString() };
}
