// Permisos granulares `módulo:acción`. Funciones puras: la base es la que decide (private_rbac.has_perm en
// supabase/migrations); acá se replica la misma regla para mostrar u ocultar cosas y para la demo.
//
//  * Un rol es un conjunto de permisos (`role.perms`). Cada persona puede tener excepciones: `grants` agrega y `denies` quita. Gana deny.
//  * Comodines: `módulo:*` y `*`.
//  * Permisos implícitos (IMPLIED): `horas:view_all` incluye `horas:own` (quien ve las horas de todos también carga las suyas) y
//    `proyectos:manage` incluye `proyectos:fees` (quien edita fees los ve) y `proyectos:edit` (editar sin montos), salvo que se le deniegue
//    el implícito o el que lo da.
//  * `clientes:portal` ve, copia y comparte el link del portal del cliente (lo crea si no hay); revocarlo o rotarlo sigue con `clientes:manage`,
//    que lo incluye.
//  * `proyectos:edit` edita lo no económico del proyecto (nombre, responsables, fechas, estado) y marca entregables; el fee, la moneda, las horas
//    y los ajustes siguen con `proyectos:manage` (lo cierra en la base el disparador y_project_edit_scope).
//  * Sin `proyectos:fees` no se ve ningún monto de los proyectos (fee, precio, tarifa por hora, ajustes de fee): ni en pantalla ni en la base
//    (project.fee_cents y hourly_rate_cents no se leen directo; los da public.project_money) ni por el MCP.

/** Catálogo: los mismos códigos y el mismo orden que public.rbac_permission (lo verifica tests/rbac.test.mjs). */
export const CATALOG = [
  { code: 'crm:view', module: 'crm', label: 'Ver oportunidades comerciales y propuestas' },
  { code: 'crm:manage', module: 'crm', label: 'Gestionar oportunidades, crear y enviar propuestas' },
  { code: 'clientes:view', module: 'clientes', label: 'Ver clientes, contactos y accesos' },
  { code: 'clientes:manage', module: 'clientes', label: 'Crear y editar clientes, contactos, accesos y onboarding' },
  { code: 'clientes:portal', module: 'clientes', label: 'Ver, copiar y compartir el link del portal del cliente (y crearlo si no hay)' },
  { code: 'reportes:view', module: 'reportes', label: 'Ver Reportes: KPIs de marketing de los clientes (inversión, leads, ROAS)' },
  { code: 'proyectos:view', module: 'proyectos', label: 'Ver proyectos y retainers' },
  { code: 'proyectos:edit', module: 'proyectos', label: 'Editar proyectos sin montos: nombre, responsables, fechas, estado y entregables del mes' },
  { code: 'proyectos:manage', module: 'proyectos', label: 'Crear y editar proyectos, fees y ajustes' },
  { code: 'proyectos:fees', module: 'proyectos', label: 'Ver fees, precios y ajustes de los proyectos' },
  { code: 'tareas:view', module: 'tareas', label: 'Ver todas las tareas' },
  { code: 'tareas:manage', module: 'tareas', label: 'Crear, asignar y editar cualquier tarea' },
  { code: 'contenidos:view', module: 'contenidos', label: 'Ver el calendario de contenidos' },
  { code: 'contenidos:manage', module: 'contenidos', label: 'Crear y editar contenidos y pedir aprobación al cliente' },
  { code: 'horas:own', module: 'horas', label: 'Cargar y editar sus propias horas' },
  { code: 'horas:view_all', module: 'horas', label: 'Ver las horas de todo el equipo' },
  { code: 'horas:manage_all', module: 'horas', label: 'Editar y borrar horas de cualquier persona' },
  { code: 'gastos:view', module: 'gastos', label: 'Ver gastos' },
  { code: 'gastos:manage', module: 'gastos', label: 'Cargar, editar y borrar gastos' },
  { code: 'facturacion:view', module: 'facturacion', label: 'Ver facturas y cobros' },
  { code: 'facturacion:manage', module: 'facturacion', label: 'Emitir facturas, anularlas y registrar cobros' },
  { code: 'finanzas:view', module: 'finanzas', label: 'Ver MRR, márgenes, costos por hora y rentabilidad' },
  { code: 'capacidad:manage', module: 'capacidad', label: 'Planificar horas del equipo por semana' },
  { code: 'equipo:view', module: 'equipo', label: 'Ver el equipo y su capacidad' },
  { code: 'equipo:manage', module: 'equipo', label: 'Invitar personas, asignar roles, permisos, costos y tarifas' },
  { code: 'ia:manage', module: 'ia', label: 'Sumar y configurar las IA del equipo (token, avisos y rol)' },
  { code: 'conexiones:manage', module: 'conexiones', label: 'Conectar herramientas: servidores MCP, Google Ads, GA4, Meta y Search Console' },
  { code: 'agencia:manage', module: 'agencia', label: 'Configurar la agencia (datos fiscales, moneda, alertas, módulos)' },
];
export const MODULE_LABELS = {
  crm: 'Comercial', clientes: 'Clientes', reportes: 'Reportes', proyectos: 'Proyectos', tareas: 'Tareas', contenidos: 'Contenidos', horas: 'Horas', capacidad: 'Capacidad', gastos: 'Gastos',
  facturacion: 'Facturación y cobros', finanzas: 'Finanzas', equipo: 'Equipo', ia: 'IA del equipo', conexiones: 'Conexiones', agencia: 'Agencia',
};
export const CODES = CATALOG.map(c => c.code);
const ORDER = new Map(CODES.map((c, i) => [c, i]));
const byCatalog = (a, b) => (ORDER.get(a) ?? 999) - (ORDER.get(b) ?? 999);

/** Nombres cómodos para usar en los módulos: PERM.CLIENTES_VIEW → 'clientes:view'. */
export const PERM = Object.fromEntries(CODES.map(c => [c.replace(':', '_').toUpperCase(), c]));

/** Permisos agrupados por módulo, para pantallas. */
export const GROUPS = Object.entries(MODULE_LABELS).map(([module, label]) => ({ module, label, items: CATALOG.filter(c => c.module === module) }));

/** ¿El patrón cubre el permiso concreto? (private_rbac.matches) */
export function matches(pattern, code) {
  if (pattern === code || pattern === '*') return true;
  return pattern.endsWith(':*') && String(code).split(':')[0] === pattern.slice(0, -2);
}
/** ¿Se puede guardar en un rol o una excepción? (private_rbac.valid_pattern) */
export const validPattern = p => p === '*' || ORDER.has(p) || (typeof p === 'string' && p.endsWith(':*') && p.slice(0, -2) in MODULE_LABELS);

const covers = (patterns, code) => patterns.some(p => matches(p, code));
/** Permiso implícito → el permiso que lo da (private.effective_perms replica la misma lista). */
export const IMPLIED = { 'clientes:portal': 'clientes:manage', 'horas:own': 'horas:view_all', 'proyectos:edit': 'proyectos:manage', 'proyectos:fees': 'proyectos:manage' };
/** Permisos efectivos (concretos, en el orden del catálogo): rol + grants − denies; deny gana. Igual que private_rbac.effective_perms. */
export function effective({ role = [], grants = [], denies = [] } = {}) {
  const g = [...role, ...grants];
  return CODES.filter(c => !covers(denies, c) && (covers(g, c) || (c in IMPLIED && covers(g, IMPLIED[c]) && !covers(denies, IMPLIED[c]))));
}
/** ¿Una lista de permisos efectivos incluye el permiso? */
export const includes = (list, perm) => ORDER.has(perm) && (list || []).includes(perm);

/** Roles de fábrica: se crean con cada agencia nueva (public.create_agency) y se pueden editar. */
export const PRESETS = {
  OWNER: ['Dueño / Dirección', ['*']],
  ACCOUNT: ['Account manager', ['crm:*', 'clientes:*', 'reportes:view', 'proyectos:*', 'tareas:*', 'contenidos:*', 'horas:view_all', 'capacidad:manage', 'gastos:view', 'facturacion:view', 'equipo:view']],
  SPECIALIST: ['Especialista', ['clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'tareas:view', 'contenidos:*', 'horas:own', 'equipo:view']],
  FINANCE: ['Administración y finanzas', ['crm:view', 'clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'horas:view_all', 'gastos:*', 'facturacion:*', 'finanzas:view', 'equipo:view']],
  VIEWER: ['Solo lectura', ['crm:view', 'clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'tareas:view', 'contenidos:view', 'equipo:view']],
  // Sin nada económico: ni fees ni precios, finanzas, facturación, gastos, comercial ni tarifas. Sí clientes (ver y compartir el portal), proyectos (ver y editar sin montos:
  // datos, responsables, fechas, estado y entregables del mes), tareas, contenidos y estrategia, sus horas, las IA del equipo y las conexiones
  // (MCP y herramientas). Sin Reportes (KPIs de marketing con inversión).
  OPS: ['Operaciones y contenido', ['clientes:view', 'clientes:portal', 'proyectos:view', 'proyectos:edit', 'tareas:*', 'contenidos:*', 'horas:own', 'equipo:view', 'ia:manage', 'conexiones:manage']],
};
/** Quien administra las conexiones (Conexiones: MCP y herramientas). */
export const CONNECTIONS_PERMS = ['conexiones:manage', 'agencia:manage'];
/** Quien suma y configura las IA del equipo (con ia:manage, solo las de un rol que no tenga más permisos que los propios). */
export const AI_ADMIN_PERMS = ['equipo:manage', 'ia:manage'];

/** Ordena una lista de permisos como el catálogo (los comodines al final). */
export const sortPerms = list => [...new Set(list)].sort(byCatalog);
