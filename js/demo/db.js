// Base en memoria de la demo (?demo). Se arma una sola vez con js/demo/seed.js y la comparten todos los módulos:
// lo que se crea en Clientes aparece en Proyectos, Horas, Facturación… hasta recargar la página.
//
// Reglas para los demoApi de los módulos (docs/MODULES.md):
//  * Leer y escribir con `table('client')` (o `demoDb.clients` para listas crudas). Devolver siempre copias (`clone`).
//  * Validar permisos con `requirePerm('clientes:manage')` y los mismos mensajes de error que la base.
//  * Simular la red con `await delay()`.
import { buildSeed, TENANT_ID, ONBOARDING_TEMPLATE, rng } from './seed.js';
import { effective } from '../rbac.js';

export { TENANT_ID, ONBOARDING_TEMPLATE, rng };
export const delay = (ms = 220) => new Promise(r => setTimeout(r, ms));
export const clone = x => (x == null ? x : JSON.parse(JSON.stringify(x)));
/** Lanza un error como los de la base (código 42501 = sin permiso; 23514 = regla de negocio; P0002 = no existe). */
export const fail = (msg, code = '23514') => { const e = new Error(msg); e.code = code; throw e; };
export const deny = msg => fail(msg, '42501');
let n = 0;
export const uid = (prefix = 'id') => `${prefix}-${Date.now().toString(36)}${(++n).toString(36)}`;
export const nowIso = () => new Date().toISOString();
/** Instante de hace `min` minutos (ISO), para datos de la demo. */
export const minutesAgo = min => new Date(Date.now() - min * 60_000).toISOString();
/** Lanza el error de una validación (texto u { message }) si hay uno: así la demo devuelve los mismos mensajes que la base. */
export const vfail = v => { if (v) fail(v.message || v); };

// «hoy» en Argentina (sin importar core.js, así este archivo también corre en Node para los tests)
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
/** Todas las tablas de la demo (nombres en plural como en seed.js). */
export const demoDb = buildSeed(today);
const versionItems = items => items.map(item => ({ ...item, item_id: uid('slide'), edit_version: 0, image_generation: 0, image_committed: 0 }));
for (const pack of demoDb.creative_pack) pack.items = versionItems(pack.items);

// nombre de tabla (docs/DATA-MODEL.md) → lista de la demo
const TABLES = {
  tenant: 'tenant', tenant_settings: 'settings', role: 'roles', member: 'members', client: 'clients', contact: 'contacts', client_access: 'client_access',
  onboarding_item: 'onboarding_item', activity: 'activity', project: 'projects', project_fee: 'project_fee', project_fee_correction: 'project_fee_correction', project_deliverable: 'project_deliverable', deliverable_log: 'deliverable_log', connection: 'connection', connection_account: 'connection_account', fx_rate: 'fx_rate', time_entry: 'time_entry',
  task: 'task', expense: 'expense', invoice: 'invoice', invoice_line: 'invoice_line', payment: 'payment', billing_entity: 'billing_entity', arca_config: 'arca_config', arca_document: 'arca_document',
  deal: 'deal', proposal: 'proposal', proposal_item: 'proposal_item', content_item: 'content_item', content_comment: 'content_comment',
  share_link: 'share_link', kpi_snapshot: 'kpi_snapshot', allocation: 'allocation',
  client_strategy: 'client_strategy', strategy_revision: 'strategy_revision',
  client_product: 'client_product', client_audience: 'client_audience', content_idea: 'content_idea', creative_job: 'creative_job',
  creative_asset: 'creative_asset', creative_pack: 'creative_pack', ad_reference: 'ad_reference', publish_job: 'publish_job',
  timesheet: 'timesheet', task_comment: 'task_comment', task_ai_run: 'task_ai_run', member_calendar: 'member_calendar',
};

/**
 * CRUD genérico sobre una tabla de la demo. Las filas nuevas reciben id, tenant_id y created_at.
 *   table('client').list(c => c.status === 'active') · .get(id) · .insert(row) · .update(id, patch) · .remove(id)
 */
export function table(name) {
  const key = TABLES[name]; if (!key) throw new Error('Tabla de demo desconocida: ' + name);
  const rows = () => demoDb[key];
  return {
    rows,
    list: (pred = () => true) => clone(rows().filter(pred)),
    get: id => clone(rows().find(r => r.id === id) || null),
    find: pred => clone(rows().find(pred) || null),
    insert(row) { const r = { id: uid(name), tenant_id: TENANT_ID, created_at: nowIso(), ...row };
      if (name === 'creative_pack') r.items = versionItems(r.items || []);
      rows().push(r); return clone(r); },
    update(id, patch) {
      const r = rows().find(x => x.id === id); if (!r) fail('No existe o no tenés acceso.', 'P0002');
      if (name === 'task') r.review_version = (r.review_version || 0) + 1;
      Object.assign(r, patch); return clone(r);
    },
    remove(id) { const a = rows(), i = a.findIndex(x => x.id === id); if (i < 0) fail('No existe o no tenés acceso.', 'P0002'); a.splice(i, 1); },
  };
}

// ---------------------------------------------------------------- personas y permisos
export const DEMO_PERSONAS = [
  { id: 'm1', name: 'Sofía Ibarra', label: 'Sofía — dirección, ve todo' },
  { id: 'm2', name: 'Tomás Herrera', label: 'Tomás — account manager' },
  { id: 'm3', name: 'Valentina Ruiz', label: 'Valentina — especialista' },
  { id: 'm6', name: 'Martina Sosa', label: 'Martina — administración y finanzas' },
  { id: 'm5', name: 'Camila Ortiz', label: 'Camila — operaciones y contenido (sin montos)' },
];
let current = 'm1';
export const demoMeId = () => current;
export const setDemoPersona = id => { current = id; };
export function demoPermsOf(memberId) {
  const mem = demoDb.members.find(x => x.id === memberId), role = demoDb.roles.find(r => r.id === mem?.role_id);
  return effective({ role: role?.perms || [], grants: mem?.grants || [], denies: mem?.denies || [] });
}
export const demoPerms = () => demoPermsOf(current);
export const demoHas = perm => demoPerms().includes(perm);
/** Lanza «sin permiso» si la persona actual no tiene el permiso. */
export const requirePerm = (perm, msg = 'No tenés permiso para hacer esto.') => { if (!demoHas(perm)) deny(msg); };

export function demoContext() {
  const mem = demoDb.members.find(x => x.id === current), role = demoDb.roles.find(r => r.id === mem.role_id);
  return {
    me: { id: mem.id, name: mem.name, email: mem.email, tenant_id: TENANT_ID, roleName: role?.name || '', is_owner: mem.is_owner, permissions: demoPerms() },
    tenant: { id: TENANT_ID, name: demoDb.tenant.name, logo: null },
  };
}
export const demoSettings = () => clone(demoDb.settings);
export const demoToday = () => today;
