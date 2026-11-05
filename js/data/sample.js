// Datos de ejemplo: reglas puras del borrado (las mismas que public.remove_sample_data, migración 20261117000100_onboarding.sql).
// Las usa la demo (js/sample-data.js) y tests/sample.test.mjs. Sin DOM ni Alpine.

/** «1 tarea» / «3 tareas»: lo mismo que private.sample_label. */
export const SAMPLE_LABELS = {
  client: ['cliente', 'clientes'], contact: ['contacto', 'contactos'], client_access: ['acceso', 'accesos'],
  onboarding_item: ['paso de onboarding', 'pasos de onboarding'], activity: ['nota del historial', 'notas del historial'],
  project: ['proyecto', 'proyectos'], project_fee: ['ajuste de fee', 'ajustes de fee'], task: ['tarea', 'tareas'],
  time_entry: ['registro de horas', 'registros de horas'], expense: ['gasto', 'gastos'], invoice: ['factura', 'facturas'],
  invoice_line: ['línea de factura', 'líneas de factura'], payment: ['cobro', 'cobros'], deal: ['oportunidad', 'oportunidades'],
  proposal: ['propuesta', 'propuestas'], content_item: ['contenido', 'contenidos'], share_link: ['link', 'links'],
  kpi_snapshot: ['mes de KPIs', 'meses de KPIs'], allocation: ['planificación', 'planificaciones'], client_strategy: ['estrategia', 'estrategias'],
};
export const sampleLabel = (table, n) => { const [one, other] = SAMPLE_LABELS[table] || ['dato más', 'datos más']; return n + ' ' + (n === 1 ? one : other); };

/**
 * Relaciones entre tablas de la demo (las claves foráneas de la base que importan para los datos de ejemplo).
 * cascade = la base borra el hijo con el padre (ON DELETE CASCADE).
 */
export const SAMPLE_FKS = [
  { child: 'onboarding_item', col: 'client_id', parent: 'client', cascade: true },
  { child: 'contact', col: 'client_id', parent: 'client', cascade: true },
  { child: 'client_access', col: 'client_id', parent: 'client', cascade: true },
  { child: 'activity', col: 'client_id', parent: 'client', cascade: true },
  { child: 'project', col: 'client_id', parent: 'client', cascade: false },
  { child: 'project_fee', col: 'project_id', parent: 'project', cascade: true },
  { child: 'task', col: 'project_id', parent: 'project', cascade: true },
  { child: 'task', col: 'client_id', parent: 'client', cascade: true },
  { child: 'time_entry', col: 'project_id', parent: 'project', cascade: false },
  { child: 'time_entry', col: 'task_id', parent: 'task', cascade: false },
  { child: 'time_entry', col: 'invoice_id', parent: 'invoice', cascade: false },
  { child: 'expense', col: 'client_id', parent: 'client', cascade: false },
  { child: 'expense', col: 'project_id', parent: 'project', cascade: false },
  { child: 'expense', col: 'invoice_id', parent: 'invoice', cascade: false },
  { child: 'invoice', col: 'client_id', parent: 'client', cascade: false },
  { child: 'invoice_line', col: 'invoice_id', parent: 'invoice', cascade: true },
  { child: 'invoice_line', col: 'project_id', parent: 'project', cascade: false },
  { child: 'payment', col: 'invoice_id', parent: 'invoice', cascade: false },
  { child: 'deal', col: 'client_id', parent: 'client', cascade: false },
  { child: 'proposal', col: 'client_id', parent: 'client', cascade: false },
  { child: 'content_item', col: 'client_id', parent: 'client', cascade: true },
  { child: 'content_item', col: 'project_id', parent: 'project', cascade: false },
  { child: 'content_item', col: 'task_id', parent: 'task', cascade: false },
  { child: 'share_link', col: 'client_id', parent: 'client', cascade: true },
  { child: 'kpi_snapshot', col: 'client_id', parent: 'client', cascade: true },
  { child: 'allocation', col: 'project_id', parent: 'project', cascade: true },
  { child: 'client_strategy', col: 'client_id', parent: 'client', cascade: true },
];

/** El mensaje cuando no se puede borrar todo (mismo texto que la base). real = [{ table, n }]; invoices = números de las facturas que ya no son borrador. */
export function blockedMessage(real, invoices) {
  const parts = [...real].sort((a, b) => b.n - a.n || (a.table < b.table ? -1 : a.table > b.table ? 1 : 0)).map(x => sampleLabel(x.table, x.n));
  const bits = [parts.length ? 'cargaste ' + parts.join(', ') + ' sobre ellos' : '', invoices.length ? 'la factura de ejemplo ' + [...invoices].sort((a, b) => a - b).map(n => 'N° ' + n).join(', ') + ' ya no es un borrador' : '']
    .filter(Boolean);
  return 'No se pueden borrar todos los datos de ejemplo: ' + bits.join(' y ') + '. Podés borrar el resto y quedarte con eso: pasa a ser parte de tus datos.';
}

/**
 * Qué se puede borrar. records = filas de sample_record ({ table_name, row_id }); rowsOf(table) = filas actuales de esa tabla.
 * Devuelve { blocked, message, keep: Set('tabla:id') }: blocked si hay datos reales colgando o facturas de ejemplo que ya no son borrador;
 * keep = lo que hay que conservar para borrar el resto (lo usado, sus padres de ejemplo y sus hijos de ejemplo en cascada).
 */
export function planRemoval(records, rowsOf, fks = SAMPLE_FKS) {
  const sampled = new Map();
  for (const r of records) { if (!sampled.has(r.table_name)) sampled.set(r.table_name, new Set()); sampled.get(r.table_name).add(r.row_id); }
  const isS = (t, id) => id != null && !!sampled.get(t)?.has(id);
  const key = (t, id) => t + ':' + id, keep = new Set(), real = new Map();
  for (const fk of fks) {
    if (!sampled.has(fk.parent)) continue;
    for (const x of rowsOf(fk.child) || []) {
      const v = x[fk.col];
      if (!isS(fk.parent, v) || isS(fk.child, x.id)) continue;
      if (!real.has(fk.child)) real.set(fk.child, new Set());
      real.get(fk.child).add(x.id); keep.add(key(fk.parent, v));
    }
  }
  const invoices = (rowsOf('invoice') || []).filter(i => isS('invoice', i.id) && i.status !== 'draft');
  for (const i of invoices) keep.add(key('invoice', i.id));
  const blocked = keep.size > 0;
  const message = blocked ? blockedMessage([...real].map(([table, ids]) => ({ table, n: ids.size })), invoices.map(i => i.number)) : '';
  for (let size = -1; size !== keep.size;) {
    size = keep.size;
    for (const fk of fks) {
      if (!sampled.has(fk.child)) continue;
      for (const x of rowsOf(fk.child) || []) {
        if (keep.has(key(fk.child, x.id)) && isS(fk.parent, x[fk.col])) keep.add(key(fk.parent, x[fk.col]));
        if (fk.cascade && isS(fk.child, x.id) && keep.has(key(fk.parent, x[fk.col]))) keep.add(key(fk.child, x.id));
      }
    }
  }
  return { blocked, message, keep };
}
