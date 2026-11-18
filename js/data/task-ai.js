// «Que la haga la IA» (20261212000100_task_ai): reglas, etiquetas y cronómetro de los pedidos a la IA (task_ai_run).
// Funciones puras: las usan la app, la demo (que aplica las mismas reglas y mensajes que la base) y las pruebas.
//   Un pedido: queued (en cola) → working (trabajando) → done (lista) | failed (con problemas), o canceled.
//   Cronómetro: en cola = started − requested · trabajando = finished − started · total = finished − requested · de pedido a «Terminada» = done_at − requested.

/** Estados del pedido, en castellano (los mismos que private.task_ai_status_label). */
export const AI_STATUS = { queued: 'En cola', working: 'Trabajando', done: 'Lista', failed: 'Con problemas', canceled: 'Cancelada' };
export const ACTIVE = ['queued', 'working'];
export const MIN_BRIEF = 20;
// Mensajes: los mismos que la base (request_task_ai / cancel_task_ai)
export const MSG = {
  noManage: 'Solo quien gestiona las tareas puede pedirle a la IA que la trabaje.',
  noCancel: 'Solo quien gestiona las tareas puede cancelar el pedido a la IA.',
  done: 'La tarea ya está terminada.',
  brief: 'Contale a la IA qué tiene que hacer: completá el título o la descripción (al menos 20 caracteres entre los dos).',
  busy: 'La IA ya tiene esta tarea en curso.',
  nothing: 'No hay un pedido a la IA en curso para esta tarea.',
  pickAgent: 'Elegí qué IA la trabaja.',
  noAgent: 'Ese agente de IA no existe o está desactivado.',
};

export const isActive = run => !!run && ACTIVE.includes(run.status);
export const aiLabel = status => AI_STATUS[status] || status || '';

/** El brief que lee la IA: título y descripción (como en request_task_ai). */
export const briefText = task => (String(task?.title ?? '') + ' ' + String(task?.description ?? '')).trim();
/** Por qué no se le puede pedir a la IA (o '' si se puede). `runs` = los pedidos de esa tarea. */
export function requestBlock(task, runs = [], canManage = true) {
  if (!canManage) return MSG.noManage;
  if (!task?.id) return 'Guardá la tarea primero.';
  if (task.status === 'done') return MSG.done;
  if (briefText(task).length < MIN_BRIEF) return MSG.brief;
  if (runs.some(r => r.task_id === task.id && isActive(r))) return MSG.busy;
  return '';
}

// «Más reciente»: el activo si lo hay (hay uno solo y siempre es el último), si no el de requested_at mayor. Igual que en la base.
const newer = (r, b) => !b || isActive(r) > isActive(b) || (isActive(r) === isActive(b) && (r.requested_at > b.requested_at || (r.requested_at === b.requested_at && r.id > b.id)));
/** El pedido más reciente de una tarea (o null). */
export function latestRun(runs = [], taskId) {
  let best = null;
  for (const r of runs) if (r.task_id === taskId && newer(r, best)) best = r;
  return best;
}
/** { taskId: pedido más reciente } para pintar las tarjetas. */
export function latestByTask(runs = []) {
  const out = {};
  for (const r of runs) if (newer(r, out[r.task_id])) out[r.task_id] = r;
  return out;
}

const ms = ts => (ts ? Date.parse(ts) : NaN);
const secs = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b >= a ? Math.floor((b - a) / 1000) : null);
/**
 * Cronómetro de un pedido (en segundos; null si no aplica). `doneAt` = task.done_at; `now` = ms de ahora (para los pedidos en curso).
 * Igual que assistant.ai_run_json en la base.
 */
export function aiTimes(run, doneAt = null, now = Date.now()) {
  if (!run) return null;
  const req = ms(run.requested_at), st = ms(run.started_at), fin = ms(run.finished_at), done = ms(doneAt);
  const end = Number.isFinite(fin) ? fin : now;
  return {
    live: !Number.isFinite(fin),
    queue: secs(req, Number.isFinite(st) ? st : end),
    work: Number.isFinite(st) ? secs(st, end) : null,
    total: secs(req, end),
    toDone: Number.isFinite(done) && done >= req ? secs(req, done) : null,
  };
}

/** «45 s», «12 min», «1 h 20 min», «2 d 3 h» (null o negativo → ''). */
export function fmtDuration(s) {
  if (s == null || !Number.isFinite(s) || s < 0) return '';
  s = Math.floor(s);
  if (s < 60) return s + ' s';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60), mm = m % 60;
  if (h < 24) return h + ' h' + (mm ? ' ' + mm + ' min' : '');
  const d = Math.floor(h / 24), hh = h % 24;
  return d + ' d' + (hh ? ' ' + hh + ' h' : '');
}
/** Reloj en vivo «12:05» / «1:02:05» para un pedido en curso. */
export function fmtClock(s) {
  if (s == null || !Number.isFinite(s) || s < 0) return '';
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60, p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(x)}` : `${m}:${p(x)}`;
}

/** Promedio (en segundos) de lo que tardó la IA en los pedidos terminados (done), o null. */
export function averageTotal(runs = []) {
  const t = runs.filter(r => r.status === 'done').map(r => aiTimes(r)?.total).filter(v => v != null);
  return t.length ? Math.round(t.reduce((a, b) => a + b, 0) / t.length) : null;
}

/**
 * Plantillas de brief (para que la IA, o una persona, tenga todo de entrada y no tenga que preguntar de a una). Se agregan a la descripción.
 */
export const BRIEF_TEMPLATES = [
  { key: 'video', label: 'Video', text: 'Objetivo (anuncio, institucional, redes):\nFormato (Reel 9:16, feed 4:5, horizontal 16:9):\nDuración aproximada:\nMaterial (link con acceso):\nTexto en pantalla / música / voz en off:\nFecha de entrega:' },
  { key: 'ad', label: 'Anuncio', text: 'Objetivo (ventas, mensajes, tráfico, alcance):\nPlataforma (Meta, Google, TikTok):\nPiezas o posteos a usar (links):\nPúblico:\nPresupuesto diario:\nFecha de inicio y de fin:\n¿Lo publico o lo dejo en borrador/pausado?:' },
  { key: 'post', label: 'Posteo / carrusel', text: 'Red (Instagram, Facebook, LinkedIn, TikTok):\nFormato (posteo, carrusel, story, reel):\nTema y mensaje principal:\nMaterial (links):\nTexto / CTA:\nFecha de publicación:' },
  { key: 'design', label: 'Diseño', text: 'Qué pieza (logo, flyer, banner, presentación):\nMedidas y formatos de entrega:\nTextos que lleva:\nReferencias o estilo (links):\nMarca: colores, tipografías, logo (links):\nFecha de entrega:' },
  { key: 'copy', label: 'Texto / copy', text: 'Para qué es (web, mail, anuncio, posteo):\nTono:\nLargo aproximado:\nPuntos que tiene que incluir:\nCTA:\nFecha de entrega:' },
];
/** Agrega una plantilla al final de la descripción (sin repetirla si ya está). */
export function withBrief(description, key) {
  const t = BRIEF_TEMPLATES.find(x => x.key === key); if (!t) return description || '';
  const cur = String(description || '').trimEnd();
  if (cur.includes(t.text.split('\n')[0])) return cur;
  return (cur ? cur + '\n\n' : '') + t.text;
}
