// Agrupación de las alertas de la campana (js/alerts.js): por cliente, o por la entidad cuando no tiene cliente.
// Funciones puras: las reglas y sus textos siguen en js/data/alerts.js (y en current_alerts); acá solo se ordena lo que ya llegó.
// `idx` es un índice de búsqueda armado por el store: { project, invoice, task, deal, proposal, content, client } → Map(id → fila).

const SEV = { critical: 0, warning: 1, info: 2 };
export const sevRank = s => SEV[s] ?? 2;
/** Tablas que hay que mirar para saber de qué cliente es cada tipo de alerta (entity_type → tabla y columnas). */
export const REF_TABLES = {
  project: ['project', 'id, client_id'], invoice: ['invoice', 'id, client_id'], task: ['task', 'id, client_id, project_id'],
  deal: ['deal', 'id, client_id, company_name'], proposal: ['proposal', 'id, client_id, deal_id'], content: ['content_item', 'id, client_id'],
  client: ['client', 'id, name'],
};
export const emptyIndex = () => Object.fromEntries(Object.keys(REF_TABLES).map(k => [k, new Map()]));

/** Cliente de una alerta (o null): directo, o a través del proyecto de la tarea / la oportunidad de la propuesta. */
export function clientIdOf(a, idx) {
  const id = a?.entity_id, get = (k, x) => (x == null ? null : idx[k]?.get(x) || null);
  switch (a?.entity_type) {
    case 'client': return id ?? null;
    case 'project': case 'invoice': case 'content': return get(a.entity_type, id)?.client_id ?? null;
    case 'task': { const t = get('task', id); return t?.client_id ?? get('project', t?.project_id)?.client_id ?? null; }
    case 'deal': return get('deal', id)?.client_id ?? null;
    case 'proposal': { const p = get('proposal', id); return p?.client_id ?? get('deal', p?.deal_id)?.client_id ?? null; }
    default: return null;
  }
}
/** Empresa de una oportunidad o propuesta que todavía no es cliente (para agruparlas igual). */
function companyOf(a, idx) {
  if (a.entity_type === 'deal') return idx.deal.get(a.entity_id)?.company_name || '';
  if (a.entity_type === 'proposal') return idx.deal.get(idx.proposal.get(a.entity_id)?.deal_id)?.company_name || '';
  return '';
}

/** Qué filas faltan en el índice para resolver estas alertas: { tabla: Set(id) } (segunda vuelta: proyectos de tareas, oportunidades de propuestas, nombres de clientes). */
export function missingRefs(items, idx) {
  const need = Object.fromEntries(Object.keys(REF_TABLES).map(k => [k, new Set()]));
  const want = (k, id) => { if (id != null && !idx[k].has(id)) need[k].add(id); };
  for (const a of items) {
    const k = a.entity_type; if (!(k in REF_TABLES)) continue;
    if (k !== 'client') {
      const r = idx[k].get(a.entity_id); if (!r) { want(k, a.entity_id); continue; }
      if (k === 'task' && r.client_id == null) want('project', r.project_id);
      if (k === 'proposal' && r.client_id == null) want('deal', r.deal_id);
    }
    want('client', clientIdOf(a, idx));
  }
  return need;
}

/** Grupo de una alerta: { key, label, kind: client | company | me | team | entity }. */
export function groupOf(a, idx) {
  const cid = clientIdOf(a, idx);
  if (cid != null) return { key: 'client:' + cid, label: idx.client.get(cid)?.name || 'Cliente', kind: 'client' };
  const co = companyOf(a, idx);
  if (co) return { key: 'company:' + co.toLowerCase(), label: co, kind: 'company' };
  if (a.entity_type === 'time') return { key: 'me:time', label: 'Tus horas', kind: 'me' };
  if (a.entity_type === 'capacity') return { key: 'team:capacity', label: 'Capacidad del equipo', kind: 'team' };
  return { key: (a.entity_type || 'alerta') + ':' + (a.entity_id ?? a.event_key), label: a.title, kind: 'entity' };
}

const byAlert = (a, b) => (!!a.read_at - !!b.read_at) || sevRank(a.severity) - sevRank(b.severity);
/**
 * Agrupa las alertas. Dentro de cada grupo: sin leer primero y la más grave arriba (`top`, que da la severidad del grupo). Grupos: los que tienen algo crítico sin leer,
 * después los que tienen algo sin leer, por severidad y por cantidad. Devuelve [{ key, label, kind, items, top, severity, unread, critical }].
 */
export function groupAlerts(items, idx) {
  const map = new Map();
  for (const a of items || []) { const g = groupOf(a, idx); let x = map.get(g.key); if (!x) map.set(g.key, (x = { ...g, items: [] })); x.items.push(a); }
  return [...map.values()].map(g => {
    g.items.sort(byAlert);
    const unread = g.items.filter(a => !a.read_at);
    return { ...g, top: g.items[0], severity: g.items[0].severity, unread: unread.length, critical: unread.filter(a => a.severity === 'critical').length };
  }).sort((a, b) => (b.critical > 0) - (a.critical > 0) || (b.unread > 0) - (a.unread > 0) || sevRank(a.severity) - sevRank(b.severity)
    || b.items.length - a.items.length || String(a.label).localeCompare(String(b.label)));
}
