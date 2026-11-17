// node --test tests/  — «Conectar con IA»: funciones puras (js/data/assistant.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/data/assistant.js';

const NOW = Date.parse('2026-11-04T12:00:00Z');
const REAL = 'gf_pat_ab12cdEFGHijklmnopqrstuvwxyz0123456789ABCDE';

test('el token se enmascara y nunca se muestra entero', () => {
  assert.equal(S.maskToken('gf_pat_ab1'), 'gf_pat_ab1…');
  assert.equal(S.maskToken(REAL), 'gf_pat_ab12cd…');
  assert.ok(!S.maskToken(REAL).includes('EFGH'));
  assert.equal(S.maskToken(''), '');
  assert.equal(S.maskToken(null), '');
});

test('estado: vigente, vencido, revocado (revocado gana)', () => {
  assert.equal(S.tokenStatus({ expires_at: '2027-01-01T00:00:00Z', revoked_at: null }, NOW), 'active');
  assert.equal(S.tokenStatus({ expires_at: '2026-11-01T00:00:00Z', revoked_at: null }, NOW), 'expired');
  assert.equal(S.tokenStatus({ expires_at: '2026-11-04T12:00:00Z', revoked_at: null }, NOW), 'expired', 'vence justo ahora = vencido');
  assert.equal(S.tokenStatus({ expires_at: '2027-01-01T00:00:00Z', revoked_at: '2026-11-02T00:00:00Z' }, NOW), 'revoked');
  assert.equal(S.tokenStatus({ expires_at: '2026-11-01T00:00:00Z', revoked_at: '2026-10-30T00:00:00Z' }, NOW), 'revoked');
  assert.deepEqual(Object.keys(S.STATUS_TEXT), ['active', 'expired', 'revoked']);
  assert.equal(S.activeCount([{ expires_at: '2027-01-01' }, { expires_at: '2026-01-01' }, { expires_at: '2027-01-01', revoked_at: '2026-11-01' }], NOW), 1);
  assert.equal(S.daysLeft('2026-11-14T12:00:00Z', NOW), 10);
  assert.equal(S.daysLeft('2026-11-01T12:00:00Z', NOW), -3);
});

test('vencimientos y validación del alta', () => {
  assert.deepEqual(S.EXPIRY_OPTIONS.map(o => o.days), [30, 90, 365]);
  assert.ok(S.EXPIRY_OPTIONS.some(o => o.days === S.DEFAULT_EXPIRY_DAYS));
  assert.deepEqual(S.tokenErrors({ label: 'Grok del equipo', days: 90 }, 0), {});
  assert.ok(S.tokenErrors({ label: '   ', days: 90 }).label);
  assert.ok(S.tokenErrors({ label: 'x'.repeat(61), days: 90 }).label);
  assert.deepEqual(S.tokenErrors({ label: 'x'.repeat(60), days: 30 }), {});
  assert.ok(S.tokenErrors({ label: 'ok', days: 45 }).days);
  assert.ok(S.tokenErrors({ label: 'ok', days: 90 }, S.MAX_ACTIVE_TOKENS).limit);
  assert.equal(S.tokenErrors({ label: 'ok', days: 90 }, S.MAX_ACTIVE_TOKENS - 1).limit, undefined);
});

test('la dirección del servidor sale de la configuración', () => {
  assert.equal(S.mcpUrl('https://abc.supabase.co'), 'https://abc.supabase.co/functions/v1/mcp');
  assert.equal(S.mcpUrl('https://abc.supabase.co//'), 'https://abc.supabase.co/functions/v1/mcp');
  assert.equal(S.mcpUrl(''), '');
  assert.equal(S.mcpUrl(undefined), '');
});

test('los ejemplos de conexión tienen la forma documentada y no traen un token real', () => {
  const url = S.mcpUrl('https://abc.supabase.co');
  const curl = S.grokCurl({ url });
  assert.ok(curl.startsWith('curl https://api.x.ai/v1/responses'));
  assert.ok(curl.includes('$XAI_API_KEY'));
  assert.ok(curl.includes('"type": "mcp"') && curl.includes(`"server_url": "${url}"`) && curl.includes('"server_label": "growthfy"'));
  assert.ok(curl.includes(`"authorization": "${S.TOKEN_PLACEHOLDER}"`));
  assert.ok(curl.includes('"allowed_tools"') && curl.includes('get_agency_summary'));
  assert.ok(!/gf_pat_/.test(curl) && !/gf_pat_/.test(S.listToolsCurl({ url })) && !/gf_pat_/.test(S.connectorFields({ url }).value));
  // el cuerpo JSON dentro de las comillas simples es válido
  assert.doesNotThrow(() => JSON.parse(curl.slice(curl.indexOf("-d '") + 4, curl.lastIndexOf("'"))));
  // con token: aparece (solo si se pasa)
  assert.ok(S.grokCurl({ url, token: REAL }).includes(REAL));
  assert.ok(S.listToolsCurl({ url, token: REAL }).includes('Bearer ' + REAL));
  assert.deepEqual(S.connectorFields({ url }), { url, header: 'Authorization', value: 'Bearer <TU_TOKEN>' });
  assert.equal(S.connectorFields({ url, token: REAL }).value, 'Bearer ' + REAL);
  assert.ok(S.listToolsCurl({ url }).includes('tools/list'));
  assert.ok(S.inspectorCommand().includes('@modelcontextprotocol/inspector'));
});

test('las 29 herramientas (15 de lectura y 14 de escritura) tienen nombre en español', () => {
  const tools = ['get_agency_summary', 'list_retainers_at_risk', 'list_overdue_invoices', 'get_hours', 'get_pipeline_summary',
    'list_content_waiting_client', 'list_alerts', 'get_my_day', 'search_clients', 'get_client_overview', 'list_deliverables',
    'list_content_calendar', 'get_last_published', 'list_tasks', 'get_task', ...S.WRITE_TOOLS];
  assert.equal(S.WRITE_TOOLS.length, 14);
  assert.deepEqual(Object.keys(S.TOOL_LABELS).sort(), [...tools].sort());
  for (const t of tools) assert.ok(S.toolLabel(t) && S.toolLabel(t) !== t, t);
  assert.equal(S.toolLabel('otra'), 'otra');
  assert.equal(S.errorLabel('forbidden'), 'Sin permiso');
  assert.equal(S.errorLabel(null), 'Error');
});

test('Grok Bot: se conecta con token por la bóveda segura, y el token nunca va en lo que se copia', () => {
  const url = S.mcpUrl('https://abc.supabase.co');
  const steps = S.grokBotSteps({ url });
  assert.deepEqual(steps.map(s => s.n), [1, 2, 3, 4, 5]);
  assert.equal(steps[0].action, 'tokens');
  assert.ok(S.grokBotPrompt(url).startsWith(`Agregá este servidor MCP: ${url}`));
  assert.ok(/bóveda segura/.test(S.grokBotPrompt(url)) && /Bearer/.test(S.grokBotPrompt(url)));
  assert.equal(steps[2].copy, S.grokBotPrompt(url));
  assert.ok(steps[2].text.includes(url) && steps[1].text.includes('@bot') && steps[3].text.includes('bóveda'));
  assert.equal(steps[4].copy, S.EXAMPLES[0]);
  assert.ok(!/gf_(pat|oat|ort)_|TU_TOKEN/.test(JSON.stringify(steps)));
  assert.ok(S.grokBotSteps({}).every(s => !s.text.includes('undefined')) && S.grokBotSteps()[2].text.includes('<URL_DEL_SERVIDOR>'));
});

test('alcance del token: lee y edita, o solo lectura', () => {
  assert.equal(S.canWrite({ scopes: ['read', 'write'] }), true);
  assert.equal(S.canWrite({ scopes: ['read'] }), false);
  assert.equal(S.canWrite({}), false);
  assert.equal(S.canWrite(null), false);
  assert.equal(S.scopeText({ scopes: ['read', 'write'] }), 'Lee y edita');
  assert.equal(S.scopeText({ scopes: ['read'] }), 'Solo lectura');
  assert.equal(S.errorLabel('write_not_allowed'), 'Token de solo lectura');
  assert.equal(S.errorLabel('conflict'), 'Ya existía');
});
