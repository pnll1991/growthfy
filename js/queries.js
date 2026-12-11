// Lecturas que comparten varias pantallas. Cada página necesita un orden estable.
import { db, check } from './core.js';
import { addDays, addMonths, profitWindow, usageToEntries } from './data/agency.js';

/** Los costos de una ficha salen de la misma consulta por registro que Inicio y Reportes. */
export async function agencyProfitability(from, to, { clientId = null, projectId = null }) {
  return profitWindow(check(await db.rpc('agency_profitability', {
    p_from: from, p_to: to, p_client_id: clientId, p_project_id: projectId,
  })));
}

/** build crea una consulta nueva para cada rango. Con count también respeta topes del servidor menores a la página solicitada. */
export async function fetchAll(build) {
  const rows = [];
  for (;;) {
    const result = await build().range(rows.length, rows.length + 999);
    const page = check(result);
    rows.push(...page);
    if (result.count == null ? page.length < 1000 : rows.length >= result.count) return rows;
    if (!page.length) throw new Error('La lista cambió durante la carga. Volvé a intentarlo.');
  }
}

/** project_usage admite 10 años por pedido. Los tramos son inclusivos y no comparten meses. */
export function usageRanges(from, to, ids = null) {
  const ranges = [];
  for (let end = to; end >= from; ) {
    const start = addMonths(end, -119);
    ranges.push({ p_from: start < from ? from : start, p_to: end, p_project_ids: ids });
    if (start <= from) break;
    end = addDays(start, -1);
  }
  return ranges;
}

export async function projectUsage(range) {
  const rows = await fetchAll(() => db.rpc('project_usage', range, { count: 'exact' }));
  return usageToEntries(rows.map(r => typeof r === 'string' ? JSON.parse(r) : r));
}

export async function usage(from, to, ids = null) {
  const pages = await Promise.all(usageRanges(from, to, ids).map(projectUsage));
  return pages.reverse().flat();
}
