// Prueba de humo del servidor MCP: node scripts/mcp-smoke.mjs <url> <token> [herramienta] [argumentosJSON]
// initialize -> tools/list -> (opcional) tools/call. Sale con código != 0 si algo falla. El token no se imprime.
const [url, token, tool, argsJson] = process.argv.slice(2);
if (!url || !token) {
    console.error('Uso: node scripts/mcp-smoke.mjs <url> <token> [herramienta] [argumentosJSON]');
    process.exit(2);
}
let id = 0;
async function call(method, params) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`${method}: HTTP ${res.status}, respuesta que no es JSON`); }
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${json?.error?.message ?? ''}`.trim());
    if (json.error) throw new Error(`${method}: ${json.error.code} ${json.error.message}`);
    return json.result;
}
try {
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-smoke', version: '1' } });
    console.log(`initialize OK: ${init.serverInfo.name} ${init.serverInfo.version}, protocolo ${init.protocolVersion}`);
    const { tools } = await call('tools/list', {});
    console.log(`tools/list OK: ${tools.length} herramientas`);
    for (const t of tools) console.log(`  - ${t.name}: ${t.title}`);
    if (tools.length === 0) throw new Error('el catálogo está vacío');
    if (tool) {
        const r = await call('tools/call', { name: tool, arguments: argsJson ? JSON.parse(argsJson) : {} });
        console.log(`tools/call ${tool}: ${r.isError ? 'ERROR de la herramienta' : 'OK'}`);
        console.log(r.content?.[0]?.text?.slice(0, 600));
        if (r.isError) process.exitCode = 1;
    }
} catch (e) {
    console.error(`FALLÓ: ${e.message}`);
    process.exit(1);
}
