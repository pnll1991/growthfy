// Alta según el tipo de agencia: perfil (servicios y tamaño del equipo) → módulos activos y recomendados.
// Funciones puras (sin DOM ni Alpine): las usan el alta (js/shell.js), Configuración → Módulos y los tests en Node.
// La misma regla está en SQL (private.normalize_agency_profile y private.modules_for_profile, migración 20261117000100_onboarding.sql):
// tests/onboarding.test.mjs y supabase/tests/30_onboarding.test.sql comparan las dos contra la misma tabla de casos.

/** Qué servicios da la agencia (el alta permite elegir varios). */
export const SERVICES = [
  { id: 'ads', label: 'Pauta y performance' },
  { id: 'content', label: 'Contenido y redes' },
  { id: 'seo', label: 'SEO' },
  { id: 'web', label: 'Desarrollo web' },
  { id: 'branding', label: 'Branding y diseño' },
  { id: 'consulting', label: 'Consultoría y estrategia' },
];
/** Cuántas personas son. */
export const TEAM_SIZES = [
  { id: '1-3', label: '1 a 3' },
  { id: '4-10', label: '4 a 10' },
  { id: '11-30', label: '11 a 30' },
  { id: '30+', label: 'Más de 30' },
];

/** Módulos que quedan siempre encendidos en una agencia con perfil (los de todos los días). Los ids que todavía no existen no molestan. */
export const BASE_MODULES = ['home', 'clients', 'projects', 'tasks', 'invoices', 'expenses', 'team', 'agency', 'assistant', 'import', 'connections'];
/**
 * Módulos opcionales: arrancan apagados salvo que el perfil los justifique. En este orden los devuelve modulesForProfile.
 * Horas (`time`) es opcional y ningún perfil lo enciende: sin él los proyectos se miden por fee y entregables (se prende en Configuración → Módulos).
 */
export const PHASE2_MODULES = ['time', 'crm', 'proposals', 'content', 'strategy', 'capacity', 'reports'];

/** Una línea por módulo para Configuración → Módulos activos. */
export const MODULE_INFO = {
  home: 'Lo importante al entrar: métricas del mes, avance de los proyectos y tu día.',
  clients: 'Fichas con datos fiscales, contactos, accesos y onboarding.',
  projects: 'Proyectos mensuales y puntuales, con fee, entregables y ajustes.',
  tasks: 'Tablero, lista y Gantt del trabajo de cada proyecto.',
  time: 'Opcional: cronómetro, carga rápida y planilla semanal de horas. Sin Horas los proyectos se miden por fee y entregables.',
  invoices: 'Facturas, cobros y lo que falta facturar cada mes.',
  expenses: 'Freelancers, herramientas y pauta, con re-facturación.',
  team: 'Personas, roles, costos y capacidad.',
  agency: 'Datos de la agencia, monedas, alertas y módulos.',
  assistant: 'Consultá tus datos desde Grok, Claude o ChatGPT con un token.',
  import: 'Traé clientes, proyectos y facturas (y horas, si las cargás) desde una planilla.',
  connections: 'Conectá servidores MCP y cuentas externas, y asignalas a cada cliente.',
  crm: 'Pipeline comercial: oportunidades, etapas y seguimiento.',
  proposals: 'Propuestas con link para el cliente y aceptación en línea.',
  content: 'Calendario de contenidos con aprobación del cliente por link.',
  strategy: 'Estrategia y guía de marca de cada cliente.',
  capacity: 'Planificación de la carga de cada persona, semana a semana. Rinde más con Horas prendido.',
  reports: 'MRR, rentabilidad por cliente, equipo y KPIs de performance.',
};

const SERVICE_IDS = SERVICES.map(s => s.id), TEAM_IDS = TEAM_SIZES.map(t => t.id);

/**
 * Perfil limpio: servicios válidos sin repetir (en el orden de SERVICES) y tamaño válido o null. Lo inválido se descarta en silencio
 * (el perfil es opcional y nunca frena el alta). Sin servicios ni tamaño → null («sin perfil»).
 */
export function normalizeProfile(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const given = Array.isArray(p.services) ? p.services : [];
  const services = SERVICE_IDS.filter(id => given.includes(id));
  const team_size = TEAM_IDS.includes(p.team_size) ? p.team_size : null;
  return services.length || team_size ? { services, team_size } : null;
}

/**
 * Módulos de Fase 2 que el perfil justifica, con el motivo (para el «Recomendado» de Configuración): { [id]: 'motivo' }.
 * Gana el primer motivo que aparece.
 */
export function recommendedModules(profile) {
  const p = normalizeProfile(profile), out = {};
  if (!p) return out;
  const add = (ids, why) => { for (const id of ids) if (!(id in out)) out[id] = why; };
  const has = s => p.services.includes(s);
  if (has('content')) add(['content', 'strategy'], 'Hacés contenido y redes');
  if (has('branding')) add(['strategy', 'content'], 'Hacés branding y diseño');
  if (has('consulting')) add(['strategy', 'proposals', 'reports'], 'Hacés consultoría y estrategia');
  if (has('ads')) add(['reports'], 'Hacés pauta: KPIs de performance por cliente');
  if (has('seo')) add(['reports'], 'Hacés SEO: KPIs de performance por cliente');
  if (has('web')) add(['proposals'], 'Hacés desarrollo web: presupuestos por proyecto');
  if (p.team_size === '4-10') add(['capacity'], 'Son 4 personas o más');
  if (p.team_size === '11-30' || p.team_size === '30+') add(['capacity', 'crm', 'proposals', 'reports'], 'Son más de 10 personas');
  return out;
}

/** enabled_modules para una agencia nueva con ese perfil: null sin perfil (todos, como siempre); si no, la base + lo de Fase 2 que se justifica. */
export function modulesForProfile(profile) {
  const p = normalizeProfile(profile);
  if (!p) return null;
  const rec = recommendedModules(p);
  return [...BASE_MODULES, ...PHASE2_MODULES.filter(id => id in rec)];
}

/** Texto corto del perfil («Contenido y redes, SEO · 4 a 10 personas»), o '' sin perfil. */
export function profileText(profile) {
  const p = normalizeProfile(profile); if (!p) return '';
  const s = p.services.map(id => SERVICES.find(x => x.id === id).label).join(', ');
  const t = p.team_size ? TEAM_SIZES.find(x => x.id === p.team_size).label + ' personas' : '';
  return [s, t].filter(Boolean).join(' · ');
}
