// Cliente MCP mínimo (Streamable HTTP, sin estado propio) para hablar con los servidores de las conexiones de una agencia.
// Sin imports de Deno ni npm: la red entra inyectada, así se prueba con Node (tests/connections.test.mjs).
// Copias idénticas en supabase/functions/connections/ y supabase/functions/mcp/ (junto a connections.js).
//   createMcpClient({ fetch, resolveDns, timeoutMs, maxBody })
//     .check(url, token)             → { tools, message }        initialize + tools/list
//     .call(url, token, name, args)  → { content, isError }      initialize + tools/call
// Las fallas esperables salen como RemoteError con un texto para mostrar; nunca incluyen el token ni el cuerpo de la respuesta.
import * as C from './connections.js';

/** Falla esperable al hablar con el servidor remoto: su mensaje se le puede mostrar a la persona (`expected`). */
export class RemoteError extends Error { get expected() { return true; } }

export function createMcpClient({ fetch, resolveDns = async () => [], timeoutMs = 12000, maxBody = 1000000 } = {}) {
  /** El nombre no puede resolver a esta red ni a una privada (además de la regla sobre el texto de la dirección). */
  async function assertPublic(url) {
    const bad = C.endpointError(url); if (bad) throw new RemoteError(bad);
    const host = new URL(url).hostname;
    for (const type of ['A', 'AAAA']) {
      let ips = [];
      try { ips = (await resolveDns(host, type)) || []; } catch { /* sin registros de ese tipo */ }
      for (const ip of ips) if (C.isPrivateHost(ip)) throw new RemoteError('La dirección tiene que ser un servidor público de internet.');
    }
  }
  /** Un pedido JSON-RPC. Sin seguir redirecciones (podrían llevar el token a otro lado) y con tope de tiempo y de tamaño. */
  async function rpc(url, headers, body) {
    let res;
    try { res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }); }
    catch (e) { throw new RemoteError(e?.name === 'TimeoutError' ? 'El servidor no respondió a tiempo.' : 'No se pudo llegar al servidor. Revisá la dirección.'); }
    if (res.status >= 300 && res.status < 400) { await res.body?.cancel?.(); throw new RemoteError('El servidor redirige a otra dirección. Cargá la dirección final.'); }
    if (!res.ok) { await res.body?.cancel?.(); throw new RemoteError(C.httpFailure(res.status)); }
    if (body.id == null) { await res.body?.cancel?.(); return { result: {}, session: null }; }
    let text;
    try { text = (await res.text()).slice(0, maxBody); } catch { throw new RemoteError('El servidor cortó la respuesta.'); }
    try { return { result: C.parseMcpResponse(text, res.headers.get('content-type') || '', body.id), session: res.headers.get('mcp-session-id') }; }
    catch (e) { throw new RemoteError(e.message); }
  }
  /** Abre la sesión: devuelve las cabeceras para los pedidos siguientes y lo que dijo el servidor de sí mismo. */
  async function open(url, token) {
    await assertPublic(url);
    const headers = C.mcpHeaders(token);
    const init = await rpc(url, headers, C.mcpInitialize(1));
    if (init.session) headers['Mcp-Session-Id'] = init.session;
    if (init.result?.protocolVersion) headers['MCP-Protocol-Version'] = String(init.result.protocolVersion);
    await rpc(url, headers, C.mcpInitialized()).catch(() => {});   // aviso sin respuesta: si el servidor no lo acepta, igual se sigue
    return { headers, server: init.result?.serverInfo?.name };
  }
  return {
    async check(url, token) {
      const s = await open(url, token);
      const tools = C.toolsFrom((await rpc(url, s.headers, C.mcpListTools(2))).result);
      return { tools, message: C.checkMessage(s.server, tools) };
    },
    async call(url, token, name, args) {
      const s = await open(url, token);
      return C.toolContent((await rpc(url, s.headers, C.mcpCallTool(name, args, 3))).result);
    },
  };
}
