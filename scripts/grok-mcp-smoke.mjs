// Prueba con Grok de punta a punta:
//   XAI_API_KEY=… [XAI_MODEL=grok-4.3] node scripts/grok-mcp-smoke.mjs <mcp-url> <token> "pregunta"
// xAI llama a nuestro servidor MCP desde sus servidores: la URL tiene que ser pública (no localhost).
const [url, token, ...rest] = process.argv.slice(2);
const question = rest.join(' ') || '¿Qué herramientas tenés disponibles y qué puedo preguntarte?';
const key = process.env.XAI_API_KEY;
if (!url || !token || !key) {
    console.error('Uso: XAI_API_KEY=… node scripts/grok-mcp-smoke.mjs <mcp-url> <token> "pregunta"');
    process.exit(2);
}
const model = process.env.XAI_MODEL || 'grok-4.3';

async function mcp(method, params, i) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method, params }),
        signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.error) throw new Error(`${method} falló (HTTP ${res.status})`);
    return json.result;
}

try {
    const { tools } = await mcp('tools/list', {}, 1);
    const allowed = tools.map((t) => t.name);
    console.log(`Herramientas del servidor: ${allowed.join(', ')}`);
    const res = await fetch('https://api.x.ai/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
            model,
            input: [{ role: 'user', content: question }],
            tools: [{ type: 'mcp', server_url: url, server_label: 'growthfy', authorization: token, allowed_tools: allowed }],
        }),
        signal: AbortSignal.timeout(120_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`xAI respondió HTTP ${res.status}: ${JSON.stringify(data.error ?? data).replaceAll(token, '[token]').slice(0, 400)}`);
    const output = Array.isArray(data.output) ? data.output : [];
    const calls = output.filter((o) => o.type === 'mcp_call');
    console.log(`\nLlamadas MCP (${calls.length}):`);
    for (const c of calls) console.log(`  - ${c.name}: ${c.error ? `ERROR ${String(c.error).slice(0, 120)}` : 'ok'}`);
    const text = data.output_text ?? output.filter((o) => o.type === 'message')
        .flatMap((m) => m.content ?? []).map((c) => c.text ?? '').join('\n');
    console.log(`\nRespuesta de ${model}:\n${text}`);
    if (calls.some((c) => c.error)) process.exitCode = 1;
} catch (e) {
    console.error(`FALLÓ: ${String(e.message).replaceAll(token, '[token]')}`);
    process.exit(1);
}
