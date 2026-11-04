// Cronómetro de Horas: funciones puras compartidas por el módulo Horas y por la pastilla global del shell.
// El estado vive en localStorage (`timerKey`); nadie más escribe ahí que no sea el módulo Horas.
/** Milisegundos → «1:02:03». Siempre con horas («0:42:01»), para que no se lea «42:01» como 42 horas. */
export function fmtClock(ms) {
  const s = Math.max(0, Math.floor(Number(ms) / 1000) || 0), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60, p = n => String(n).padStart(2, '0');
  return `${h}:${p(m)}:${p(x)}`;
}
export const timerKey = (tenantId, memberId) => `gf:timer:${tenantId}:${memberId}`;
/** Lee el cronómetro guardado (o null si no hay o está roto). `label` (proyecto · tarea) lo guarda Horas para que el shell no consulte datos. */
export function parseTimer(raw) {
  try {
    const t = JSON.parse(raw);
    if (!(t && t.project_id && Number.isFinite(Number(t.started_at)))) return null;
    const out = { project_id: t.project_id, task_id: t.task_id || null, note: t.note || '', started_at: Number(t.started_at) };
    if (t.label) out.label = String(t.label);
    return out;
  } catch (_) { return null; }
}
/** Lee el cronómetro de una persona directo de localStorage. */
export function readStoredTimer(tenantId, memberId) {
  if (!tenantId || !memberId) return null;
  try { return parseTimer(localStorage.getItem(timerKey(tenantId, memberId))); } catch (_) { return null; }
}
/** Texto para lectores de pantalla: «Cronómetro: 42 minutos» / «1 hora 5 minutos». */
export function clockAria(ms) {
  const min = Math.max(0, Math.floor(Number(ms) / 60000) || 0), h = Math.floor(min / 60), m = min % 60;
  const parts = [h && `${h} ${h === 1 ? 'hora' : 'horas'}`, (m || !h) && `${m} ${m === 1 ? 'minuto' : 'minutos'}`].filter(Boolean);
  return 'Cronómetro: ' + parts.join(' ');
}
/** Título de la pestaña: «▶ 0:42:01 · Growthfy». */
export const titleWithTimer = (ms, appName) => `▶ ${fmtClock(ms)} · ${appName}`;
