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

/** Las herramientas del servidor MCP (10 de lectura y 8 de escritura), en español claro (nombre técnico → qué hace para la persona). */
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
  create_client: 'Crear cliente', update_client: 'Editar cliente', create_project: 'Crear proyecto mensual o puntual', log_hours: 'Cargar horas',
  create_invoice: 'Crear borrador de factura', create_retainer_invoice: 'Crear borrador del fee mensual', create_task: 'Crear tarea', create_deal: 'Crear oportunidad',
};
/** Las que cambian datos (el resto solo lee). */
export const WRITE_TOOLS = ['create_client', 'update_client', 'create_project', 'log_hours', 'create_invoice', 'create_retainer_invoice', 'create_task', 'create_deal'];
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

// ---------------------------------------------------------------- Grok Bot (OAuth) y apps conectadas
/** Lo que se le pide a Grok Bot para que agregue el servidor. Lleva solo la dirección pública: nunca un token. */
export function grokBotPrompt(url) { return `Agregá este servidor MCP: ${url || '<URL_DEL_SERVIDOR>'}`; }
/** Los pasos para conectar Grok Bot, numerados: [{ n, text, copy? }]. `copy` es lo que va al portapapeles en ese paso. */
export function grokBotSteps({ url } = {}) {
  return [
    { n: 1, text: 'Abrí Grok Bot: en la app de escritorio o móvil, o con @bot en X.' },
    { n: 2, text: 'Pedile: «' + grokBotPrompt(url) + '»', copy: grokBotPrompt(url) },
    { n: 3, text: 'Cuando te lo pida, iniciá sesión en Growthfy y tocá Autorizar.' },
    { n: 4, text: 'Probá: «' + EXAMPLES[0] + '»', copy: EXAMPLES[0] },
  ];
}

/**
 * Una app conectada (fila de `list_oauth_grants()`: id, member_id, client_id, client_name, scopes, created_at, last_used_at, revoked_at)
 * lista para mostrar. Tolera `client_name` ausente.
 */
export function grantRow(g = {}) {
  return {
    id: g.id, member_id: g.member_id || null, app: String(g.client_name || '').trim() || 'Aplicación sin nombre',
    created_at: g.created_at || null, last_used_at: g.last_used_at || null, revoked: !!g.revoked_at,
  };
}
/** Las apps vigentes (sin revocar), la más reciente primero. */
export const activeGrants = list => (list || []).filter(g => !g.revoked_at).map(grantRow).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
