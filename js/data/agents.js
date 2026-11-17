// Agentes de IA (20261214000100_ai_agents): reglas puras que usan la app, la demo y las pruebas. Los mensajes son los mismos que la base.

export const MSG = {
  name: 'El nombre del agente necesita entre 2 y 100 caracteres.',
  owner: 'Elegí de quién es el agente (una persona activa del equipo).',
  role: 'Elegí un rol para el agente (no puede ser el de dueño: un agente no tiene todos los permisos).',
  dup: 'Ya hay alguien del equipo con ese nombre.',
  url: 'La dirección del webhook tiene que empezar con https://.',
  key: 'Pegá la key del webhook completa, tal cual la da el panel de la rutina.',
};

export const isAgent = m => m?.kind === 'ai';

/** Por qué no se puede crear el agente (o ''). form: { name, owner, role }; ctx: { roles, members } (las personas y los agentes, para el nombre). */
export function agentProblem(form, { roles = [], members = [] } = {}) {
  const name = String(form?.name ?? '').trim();
  if (name.length < 2 || name.length > 100) return MSG.name;
  if (!members.some(m => m.id === form.owner && !isAgent(m) && m.active !== false)) return MSG.owner;
  const role = roles.find(r => r.id === form.role);
  if (!role || (role.perms || []).includes('*')) return MSG.role;
  if (members.some(m => String(m.name || '').toLowerCase() === name.toLowerCase())) return MSG.dup;
  return '';
}

/** Por qué no se puede guardar la rutina (o ''). { url, auth }: la URL del webhook de la rutina de su Grok Bot y su key. */
export function endpointProblem(h) {
  const url = String(h?.url ?? '').trim(), key = String(h?.auth ?? '').trim();
  if (!/^https:\/\/\S+$/.test(url) || url.length > 500) return MSG.url;
  if (key.length < 8 || key.length > 2000 || /\s/.test(key.replace(/^Bearer /, ''))) return MSG.key;
  return '';
}

/** «Grok de Ana terminó «Anuncio del Bodegón»» / «… no pudo terminar …». */
export function resultTitle(run, agentName = 'La IA') {
  const t = run?.task?.title ? `«${run.task.title}»` : 'la tarea';
  return run?.status === 'failed' ? `${agentName} no pudo terminar ${t}` : `${agentName} terminó ${t}`;
}

/** Los pedidos terminados para avisar: no vistos ni ya en la fila, del más viejo al más nuevo (así se muestran en orden). */
export function freshResults(rows = [], seen = new Set(), skip = []) {
  const skipSet = new Set(skip.filter(Boolean));
  return rows.filter(r => r?.id && ['done', 'failed'].includes(r.status) && !seen.has(r.id) && !skipSet.has(r.id))
    .sort((a, b) => String(a.finished_at).localeCompare(String(b.finished_at)));
}
