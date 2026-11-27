// «Conectar con IA»: funciones puras (sin DOM ni core.js, así corren también en Node para los tests).
// Contrato: docs/DATA-MODEL.md → «Asistente con IA: servidor MCP de solo lectura» y docs/ASSISTANT.md.

export const MAX_ACTIVE_TOKENS = 10;
export const LABEL_MAX = 60;
export const TOKEN_PLACEHOLDER = '<TU_TOKEN>';
export const MCP_PATH = '/functions/v1/mcp';
export const EXPIRY_OPTIONS = [
  { days: 30, label: '30 días' },
  { days: 90, label: '90 días (recomendado)' },
  { days: 365, label: '1 año' },
];
export const DEFAULT_EXPIRY_DAYS = 90;

/** Las herramientas del servidor MCP (15 de lectura y 13 de escritura), en español claro (nombre técnico → qué hace para la persona). */
export const TOOL_LABELS = {
  get_agency_summary: 'Resumen de la agencia',
  list_retainers_at_risk: 'Proyectos mensuales en riesgo',
  list_overdue_invoices: 'Facturas vencidas',
  get_hours: 'Horas cargadas',
  get_pipeline_summary: 'Resumen de oportunidades',
  list_content_waiting_client: 'Contenidos esperando al cliente',
  list_alerts: 'Alertas',
  get_my_day: 'Mi día',
  search_clients: 'Búsqueda de clientes',
  get_client_overview: 'Ficha de un cliente',
  list_deliverables: 'Entregables de los proyectos',
  list_content_calendar: 'Calendario de contenidos', get_last_published: 'Última publicación por cliente y red', list_tasks: 'Tareas del equipo', get_task: 'Detalle de una tarea',
  create_client: 'Crear cliente', update_client: 'Editar cliente', create_project: 'Crear proyecto mensual o puntual', log_hours: 'Cargar horas',
  create_invoice: 'Crear borrador de factura', create_retainer_invoice: 'Crear borrador del fee mensual', create_task: 'Crear tarea', create_deal: 'Crear oportunidad',
  set_deliverable_done: 'Marcar entregables entregados', create_deliverable: 'Sumar un entregable',
  set_task_ai_status: 'Informar el avance de la IA en una tarea (obsoleta)', update_task: 'Mover o reasignar una tarea', add_task_comment: 'Comentar una tarea',
  delete_task: 'Borrar una tarea', delete_tasks: 'Borrar varias tareas',
};
/** Las que cambian datos (el resto solo lee). */
export const WRITE_TOOLS = ['create_client', 'update_client', 'create_project', 'log_hours', 'create_invoice', 'create_retainer_invoice', 'create_task', 'create_deal', 'set_deliverable_done', 'create_deliverable', 'set_task_ai_status', 'add_task_comment', 'update_task', 'delete_task', 'delete_tasks'];
/** Las que dependen de horas cargadas: el servidor no las ofrece ni las ejecuta si la agencia apagó el módulo Horas (assistant.hours_tools en la base). */
export const HOURS_TOOLS = ['get_hours', 'log_hours', 'list_retainers_at_risk'];
export const canWrite = token => Array.isArray(token?.scopes) && token.scopes.includes('write');
export const scopeText = token => (canWrite(token) ? 'Lee y edita' : 'Solo lectura');
export const toolLabel = name => TOOL_LABELS[name] || name || '';

/** Preguntas de ejemplo para mostrar qué se puede consultar. */
export const EXAMPLES = [
  '¿Qué clientes están pasados de horas?',
  '¿Qué facturas vencieron?',
  '¿Qué contenidos están esperando al cliente?',
  '¿Cómo viene mi semana?',
];

/** Códigos de error de `ai_audit.error_code` en palabras. */
export const ERROR_LABELS = {
  invalid_token: 'Token inválido o vencido', rate_limited: 'Demasiadas consultas', unknown_tool: 'Herramienta desconocida',
  invalid_args: 'Argumentos inválidos', forbidden: 'Sin permiso', write_not_allowed: 'Token de solo lectura',
  conflict: 'Ya existía', not_found: 'No encontrado', ambiguous: 'Nombre ambiguo',
  module_off: 'Módulo apagado', not_configured: 'Conexión sin token', remote_error: 'Falló el servicio externo', remote_tool_error: 'El servicio respondió con error',
};
export const errorLabel = code => ERROR_LABELS[code] || code || 'Error';

/** Token → texto para la lista: el prefijo (hasta 13 caracteres: «gf_pat_ab12cd») y puntos suspensivos. Nunca el token entero. */
export function maskToken(value) {
  const s = String(value || '');
  return s ? s.slice(0, 13) + '…' : '';
}

/** vigente · vencido · revocado (revocado gana sobre vencido). `now`: Date o ms. */
export function tokenStatus(t, now = Date.now()) {
  if (t?.revoked_at) return 'revoked';
  if (t?.expires_at && new Date(t.expires_at).getTime() <= new Date(now).getTime()) return 'expired';
  return 'active';
}
export const STATUS_TEXT = { active: 'Vigente', expired: 'Vencido', revoked: 'Revocado' };
export const STATUS_TONE = { active: 'ok', expired: 'warn', revoked: 'bad' };

export const activeCount = (tokens, now = Date.now()) => (tokens || []).filter(t => tokenStatus(t, now) === 'active' && (t.kind || 'personal') === 'personal').length;

/** Errores del formulario de alta, por campo. `mineActive`: cuántos tokens vigentes tiene la persona. */
export function tokenErrors({ label, days }, mineActive = 0) {
  const e = {}, l = String(label || '').trim();
  if (!l) e.label = 'Poné un nombre para reconocer este token (por ejemplo «Grok del equipo»).';
  else if (l.length > LABEL_MAX) e.label = `El nombre admite hasta ${LABEL_MAX} caracteres.`;
  if (!EXPIRY_OPTIONS.some(o => o.days === Number(days))) e.days = 'Elegí cuándo vence.';
  if (mineActive >= MAX_ACTIVE_TOKENS) e.limit = `Ya tenés ${MAX_ACTIVE_TOKENS} tokens vigentes. Revocá alguno para crear otro.`;
  return e;
}

/** Días hasta el vencimiento (entero, puede ser negativo). */
export function daysLeft(expires_at, now = Date.now()) {
  if (!expires_at) return null;
  return Math.ceil((new Date(expires_at).getTime() - new Date(now).getTime()) / 864e5);
}

// ---------------------------------------------------------------- kit de conexión
/** URL del servidor MCP a partir de la URL de Supabase; '' si no hay backend. */
export function mcpUrl(supabaseUrl) {
  const base = String(supabaseUrl || '').trim().replace(/\/+$/, '');
  return base ? base + MCP_PATH : '';
}
const tok = t => (t && String(t).trim()) || TOKEN_PLACEHOLDER;

/** Ejemplo curl para la API de xAI (Responses + herramienta MCP remota). Sin `token`, deja el marcador <TU_TOKEN>. */
export function grokCurl({ url, token, tools = Object.keys(TOOL_LABELS) } = {}) {
  const body = {
    model: 'grok-4.7',
    input: [{ role: 'user', content: '¿Qué clientes están pasados de horas?' }],
    tools: [{ type: 'mcp', server_url: url || '<URL_DEL_SERVIDOR>', server_label: 'growthfy', authorization: tok(token), allowed_tools: tools }],
  };
  return `curl https://api.x.ai/v1/responses \\\n  -H "Authorization: Bearer $XAI_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body, null, 2).replace(/'/g, "'\\''")}'`;
}
/** Datos para pegar en el conector remoto de Claude o ChatGPT: dirección y encabezado. */
export function connectorFields({ url, token } = {}) {
  return { url: url || '<URL_DEL_SERVIDOR>', header: 'Authorization', value: 'Bearer ' + tok(token) };
}
/** Comando y datos para probar con MCP Inspector. */
export function inspectorCommand() { return 'npx @modelcontextprotocol/inspector'; }
/** Prueba rápida con curl: lista las herramientas del servidor. */
export function listToolsCurl({ url, token } = {}) {
  return `curl ${url || '<URL_DEL_SERVIDOR>'} \\\n  -H "Authorization: Bearer ${tok(token)}" \\\n  -H "Content-Type: application/json" \\\n  -H "Accept: application/json, text/event-stream" \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;
}

// ---------------------------------------------------------------- Grok Bot (token por la bóveda segura)
/**
 * Lo que se le pide a Grok Bot para que agregue el servidor con token. Lleva solo la dirección pública: el token nunca va en el chat,
 * Grok Bot tiene que abrir su bóveda segura para que la persona lo pegue ahí.
 */
export function grokBotPrompt(url) {
  return `Agregá este servidor MCP: ${url || '<URL_DEL_SERVIDOR>'}. Se autentica con un token Bearer en el encabezado Authorization. `
    + 'Abrí tu bóveda segura para que pegue el token ahí; no me lo pidas en el chat.';
}
/** Los pasos para conectar Grok Bot, numerados: [{ n, text, copy?, action? }]. `copy` es lo que va al portapapeles en ese paso. */
export function grokBotSteps({ url } = {}) {
  return [
    { n: 1, text: 'Creá un token en la pestaña «Tus tokens» y copialo.', action: 'tokens' },
    { n: 2, text: 'Abrí Grok Bot: en la app de escritorio o móvil, o con @bot en X.' },
    { n: 3, text: 'Pedile: «' + grokBotPrompt(url) + '»', copy: grokBotPrompt(url) },
    { n: 4, text: 'Cuando Grok Bot abra la bóveda segura, pegá tu token ahí. Nunca lo pegues en el chat.' },
    { n: 5, text: 'Probá: «' + EXAMPLES[0] + '»', copy: EXAMPLES[0] },
  ];
}
