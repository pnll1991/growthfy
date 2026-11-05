// Notificaciones fuera de la app (email y WhatsApp): catálogo y reglas puras que usan la pantalla y la demo.
// Contrato: docs/DATA-MODEL.md → «Notificaciones fuera de la app». La base hace lo mismo en notify_enqueue_due / enqueue_notification
// (migración 20261116000100) y el armado de los mensajes vive en supabase/functions/notify/notify.js.

/** Tipos de aviso que cada persona elige por canal (mismo orden que private.notify_kinds()). `soon`: lo encolan módulos que todavía no existen. */
export const KINDS = [
  { key: 'timesheet_reminder', label: 'Recordatorio de horas', hint: 'Solo si te faltan horas de la semana. Los días y horarios los elige la agencia.' },
  { key: 'weekly_digest', label: 'Resumen semanal', hint: 'Facturas vencidas, proyectos que se pasan, meses sin facturar, contratos por vencer y clientes en riesgo. Si no tenés finanzas, solo lo que tenés a cargo.' },
  { key: 'client_reply', label: 'Respuestas del cliente', hint: 'Cuando un cliente aprueba o pide cambios en un contenido, una propuesta o la estrategia desde su link.' },
  { key: 'mention', label: 'Menciones', hint: 'Cuando alguien te menciona con @ en un comentario.' },
  { key: 'timesheet', label: 'Aprobación de horas', hint: 'Cuando se envía, aprueba o devuelve una semana de horas.' },
];
export const KIND_KEYS = KINDS.map(k => k.key);
export const CHANNELS = [{ key: 'email', label: 'Email' }, { key: 'whatsapp', label: 'WhatsApp' }];

export const DAYS = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];   // ISO: 1 = lunes
export const DEFAULT_SLOTS = [{ dow: 5, time: '16:00' }, { dow: 1, time: '09:00' }];
export const MAX_SLOTS = 4;
export const WINDOW_MIN = 120;      // un horario se envía hasta 2 horas después (el cron corre cada 15 minutos)
export const GAP_MIN = 30;          // «te faltan horas» si esperadas − cargadas > 30 minutos (como «Mi semana» de Inicio)
export const TEST_PER_HOUR = 5;

/** Configuración de la agencia con los valores por defecto (sin fila = esto). */
export function settingsWithDefaults(s) {
  return {
    email_enabled: s?.email_enabled ?? true, whatsapp_enabled: s?.whatsapp_enabled ?? false,
    reminders_enabled: s?.reminders_enabled ?? true, reminder_slots: Array.isArray(s?.reminder_slots) ? s.reminder_slots.map(x => ({ dow: Number(x.dow), time: String(x.time) })) : DEFAULT_SLOTS.map(x => ({ ...x })),
    digest_enabled: s?.digest_enabled ?? true, digest_dow: Number(s?.digest_dow ?? 1), digest_time: String(s?.digest_time ?? '08:30').slice(0, 5),
  };
}
/** Preferencias de una persona con los valores por defecto (sin fila: todo por email, nada por WhatsApp). */
export function prefWithDefaults(p) {
  return {
    email_kinds: Array.isArray(p?.email_kinds) ? [...p.email_kinds] : [...KIND_KEYS], whatsapp_kinds: Array.isArray(p?.whatsapp_kinds) ? [...p.whatsapp_kinds] : [],
    whatsapp_number: p?.whatsapp_number || '', whatsapp_opt_in: !!p?.whatsapp_opt_in, whatsapp_opt_in_at: p?.whatsapp_opt_in_at || null,
  };
}

/** Número de WhatsApp como lo guarda la base (E.164: «+5491122334455»), o '' si no se puede leer. Acepta espacios, guiones y paréntesis. */
export function normalizeWhatsapp(v) {
  const s = String(v ?? '').trim().replace(/[\s().-]/g, '');
  if (!s) return '';
  const n = s.startsWith('+') ? s : s.startsWith('00') ? '+' + s.slice(2) : '+' + s;
  return /^\+[1-9]\d{7,14}$/.test(n) ? n : '';
}
/** Errores de las preferencias por campo ({ whatsapp_number, whatsapp_opt_in }); mismos textos que la demo. */
export function prefErrors(p) {
  const e = {}, raw = String(p?.whatsapp_number ?? '').trim();
  if (raw && !normalizeWhatsapp(raw)) e.whatsapp_number = 'Escribí el número con el código de país, por ejemplo +54 9 11 2233 4455.';
  if (p?.whatsapp_opt_in && !raw) e.whatsapp_number = 'Para recibir avisos por WhatsApp escribí tu número.';
  if ((p?.whatsapp_kinds || []).length && !p?.whatsapp_opt_in) e.whatsapp_opt_in = 'Marcá que aceptás recibir avisos por WhatsApp (o apagá WhatsApp en los avisos).';
  for (const k of [...(p?.email_kinds || []), ...(p?.whatsapp_kinds || [])]) if (!KIND_KEYS.includes(k)) e.kinds = 'Hay un tipo de aviso desconocido.';
  return e;
}
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Errores de la configuración de la agencia ({ slots, digest }). */
export function settingsErrors(s) {
  const e = {}, slots = s?.reminder_slots || [];
  if (slots.length > MAX_SLOTS) e.slots = `Hasta ${MAX_SLOTS} recordatorios.`;
  else if (slots.some(x => !(Number(x.dow) >= 1 && Number(x.dow) <= 7) || !HHMM.test(String(x.time)))) e.slots = 'Cada recordatorio necesita un día y una hora (por ejemplo 16:00).';
  else if (new Set(slots.map(x => x.dow + ' ' + x.time)).size !== slots.length) e.slots = 'Hay dos recordatorios el mismo día a la misma hora.';
  if (!(Number(s?.digest_dow) >= 1 && Number(s?.digest_dow) <= 7) || !HHMM.test(String(s?.digest_time || ''))) e.digest = 'Elegí el día y la hora del resumen.';
  return e;
}

// ---------------------------------------------------------------- cuándo (mismas reglas que notify_enqueue_due)
const mins = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
/** ISO: 1 = lunes … 7 = domingo, de una fecha AAAA-MM-DD. */
export const isoDow = d => { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return w === 0 ? 7 : w; };
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
/** Hora local de la agencia de un instante: { date: 'AAAA-MM-DD', time: 'HH:MM', dow }. */
export function localParts(now, tz = 'America/Argentina/Buenos_Aires') {
  let p;
  try { p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now)); }
  catch (_) { return localParts(now); }
  const g = t => p.find(x => x.type === t)?.value;
  const date = `${g('year')}-${g('month')}-${g('day')}`;
  return { date, time: `${g('hour')}:${g('minute')}`, dow: isoDow(date) };
}
/** ¿Toca enviar el horario `slot` ({ dow, time }) a la hora local `local`? Sí desde esa hora y durante 2 horas, el mismo día. */
export function isSlotDue(slot, local) {
  if (Number(slot.dow) !== local.dow) return false;
  const d = mins(local.time) - mins(slot.time);
  return d >= 0 && d < WINDOW_MIN;
}
/** Próximo envío de una lista de horarios desde la hora local: { dow, time, days } (días que faltan; 0 = hoy) o null. */
export function nextSlot(slots, local) {
  let best = null;
  for (const s of slots || []) {
    let days = (Number(s.dow) - local.dow + 7) % 7;
    if (days === 0 && mins(s.time) <= mins(local.time)) days = 7;
    const key = days * 1440 + mins(s.time);
    if (!best || key < best.key) best = { dow: Number(s.dow), time: s.time, days, key };
  }
  return best && { dow: best.dow, time: best.time, days: best.days };
}
/** «el viernes a las 16:00», «hoy a las 9:00», «mañana a las 8:30». */
export function slotText(s) {
  if (!s) return '';
  const t = String(s.time).replace(/^0(\d)/, '$1');
  return (s.days === 0 ? 'hoy' : s.days === 1 ? 'mañana' : 'el ' + DAYS[s.dow]) + ' a las ' + t;
}
/** «viernes 16:00 y lunes 9:00» (para resúmenes de configuración). */
export const slotsText = slots => (slots || []).map(s => DAYS[s.dow] + ' ' + String(s.time).replace(/^0(\d)/, '$1')).join(' y ');

/** Semana que mira el recordatorio un día dado: el lunes, la anterior completa; otro día, la semana en curso hasta ese día. */
export function reminderWeek(day) {
  const dow = isoDow(day);
  if (dow === 1) return { from: addDays(day, -7), to: addDays(day, -1), closing: true };
  return { from: addDays(day, -(dow - 1)), to: day, closing: false };
}
const workdays = (from, to) => { let n = 0; for (let d = from; d <= to; d = addDays(d, 1)) if (isoDow(d) < 6) n++; return n; };
/** Minutos que faltan cargar (0 si va al día) para una capacidad semanal y lo cargado en la semana del recordatorio. Misma regla que `expectedByToday` de Inicio. */
export function timesheetGap(weeklyCapacity, logged, day) {
  const w = reminderWeek(day), expected = Math.round(Math.min(5, workdays(w.from, w.to)) * (Number(weeklyCapacity) || 0) / 5);
  const missing = Math.max(0, expected - (Number(logged) || 0));
  return { ...w, expected, logged: Number(logged) || 0, missing, remind: missing > GAP_MIN };
}
/** ¿A quién le llega el recordatorio? Persona activa, con la invitación aceptada, capacidad y permiso de cargar horas. */
export const remindable = (m, perms = []) => !!m && m.active !== false && m.auth_user_id !== null && (m.weekly_capacity_minutes || 0) > 0 && perms.includes('horas:own');
/** ¿Recibe resumen? Con finanzas:view, o si tiene clientes/proyectos a cargo. */
export const digestAudience = (perms = [], ownsSomething = false) => perms.includes('finanzas:view') || !!ownsSomething;
/** Reglas de current_alerts que entran en el resumen semanal. */
export const DIGEST_RULES = ['invoice_overdue', 'period_unbilled', 'burn_over', 'burn_warn', 'budget_over', 'contract_ending'];

/** Canales por los que llegaría un tipo de aviso hoy (agencia + preferencias + número con opt-in). */
export function channelsFor(kind, settings, pref, email = 'x') {
  const s = settingsWithDefaults(settings), p = prefWithDefaults(pref), out = [];
  if (s.email_enabled && email && (kind === 'test' || p.email_kinds.includes(kind))) out.push('email');
  if (s.whatsapp_enabled && p.whatsapp_opt_in && p.whatsapp_number && (kind === 'test' || p.whatsapp_kinds.includes(kind))) out.push('whatsapp');
  return out;
}

/** Estado de un envío de la outbox, para mostrar. */
export const STATUS_TEXT = { queued: 'En cola', sent: 'Enviado', failed: 'Falló', skipped: 'No se envió' };
export const KIND_TEXT = { ...Object.fromEntries(KINDS.map(k => [k.key, k.label])), test: 'Prueba' };
