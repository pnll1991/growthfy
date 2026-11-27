# Función `mcp`: servidor MCP (lectura, escritura y borrado de tareas)

Deja que una IA (Grok por la API de xAI, Claude, ChatGPT, Cursor) consulte Growthfy con **herramientas de lectura** (resumen de la agencia, retainers en riesgo, facturas vencidas, horas, pipeline, contenidos, alertas, «mi día», clientes, tareas con su detalle completo: `get_task`) y, si el token lo permite, de **escritura** (crear y editar clientes, proyectos, horas, tareas, oportunidades y borradores de factura; pedirle a la IA que trabaje una tarea, informar su avance y comentarla; **borrar tareas**: `delete_task` y `delete_tasks`). Contrato completo: `docs/DATA-MODEL.md` (última sección); diseño: `docs/ASSISTANT.md`.

- `handler.js`: el protocolo (JSON-RPC 2.0, Streamable HTTP sin estado). Módulo puro, probado con `node --test tests/mcp.test.mjs`.
- `index.ts`: la entrada de Deno (`Deno.serve`) y la llamada a la base por `fetch`.

## Modelo de seguridad
1. La credencial es un **token propio** (`gf_pat_…` personal o `gf_ses_…` de un bot), no un JWT de Supabase; por eso se despliega con `--no-verify-jwt`.
2. Toda la seguridad vive en la base: `assistant_call` actúa **como esa persona** (RLS y permisos aplican); la función nunca usa la clave de servicio.
3. A la base se llega con la clave anónima; el token viaja solo como argumento `p_token` y en la base se guarda su hash.
4. El token **no se escribe en logs ni se devuelve en respuestas**; se rechazan los de más de 80 caracteres sin tocar la base.
5. Límites (en la base, `assistant.rate_check`): 5000 llamadas/hora por token, con o sin escritura (y 1000 escrituras/hora), 50000/día por agencia (`assistant.rate_limits()`); salida máxima de 100 filas y 60 KB; cada llamada queda en `ai_audit`. Las llamadas de un mismo token van en fila (una ráfaga en paralelo espera su turno; cada llamada corta a los 10 s).
5b. **Escritura opt-in**: solo con un token creado con escritura (`gf_pat_…`, «Permitir que la IA cree y edite» en *Conectar con IA*); los tokens de bot (`gf_ses_`) es de solo lectura. Corre con los permisos de la persona (la IA no puede más que ella), no emite facturas (quedan en borrador) ni registra cobros. Lo único que borra son tareas (ver abajo). Un token de solo lectura que intenta escribir recibe `write_not_allowed`.
6. Los textos libres (`*_text`) son contenido no confiable: las `instructions` del servidor le piden a la IA no obedecerlos.

## Borrar tareas
Las herramientas viven en la base (migración `20261219000100_mcp_delete_tasks.sql`); la función solo las anuncia con `destructiveHint: true`. Contrato completo: `docs/DATA-MODEL.md` → «Borrar tareas desde el MCP».

- `delete_task(task_id, dry_run?)`: una tarea por id.
- `delete_tasks(task_ids? | client? | project? | status? | assignee? | all?, confirm?, expected_count?)`: varias. Sin `confirm` es una **vista previa** (no borra, devuelve `matched` y la lista); para borrar, `confirm: true` y `expected_count` = ese `matched`. Hasta 50 por llamada; `remaining` dice cuántas quedan.
- **Permisos**: token con escritura + `tareas:manage`, solo la agencia de la persona. Un agente de IA no puede borrar aunque su rol gestione tareas.
- **Es para siempre** (no hay papelera). Con la tarea se van sus comentarios y pedidos a la IA; las piezas de contenido y las horas ligadas **no se borran**: quedan sin tarea. Las tareas no tienen adjuntos en Storage. Si un agente de IA la estaba trabajando, recibe `task.ai_canceled`.
- La respuesta trae ids, títulos y cuántos comentarios, pedidos a la IA, piezas y horas tenía cada una, para resumírselo a la persona.
- Cada llamada cuenta como una escritura en los límites y queda en `ai_audit`.

`initialize`, `ping` y las notificaciones no piden token; `tools/list`, `tools/call` y todo lo demás sí (un token con formato válido; si falta o está mal formado: 401 con `WWW-Authenticate: Bearer realm="growthfy"`, más `error="invalid_token"` si se envió un token). Solo acepta tokens de Growthfy (`gf_pat_…`, `gf_ses_…`): no hay OAuth.

## Desplegar
1. Aplicar las migraciones primero (`supabase db push`): crean `assistant_token`, `ai_audit`, `assistant_tools()` y `assistant_call()`.
2. Desplegar la función:
   ```bash
   supabase functions deploy mcp --project-ref <ref> --no-verify-jwt --use-api
   ```
   Si el proyecto usa `supabase/config.toml`, agregar `[functions.mcp]` con `verify_jwt = false`. Supabase inyecta `SUPABASE_URL` y `SUPABASE_ANON_KEY`; no hay secretos propios.
3. Probar: `node scripts/mcp-smoke.mjs https://<ref>.supabase.co/functions/v1/mcp <token>`.

## Crear un token
En la app: **Conectar con IA** → nombre («Grok del equipo») → (opcional) *Permitir que la IA cree y edite* → *Crear*. El token se muestra **una sola vez**; vence a los 90 días y se puede revocar desde el mismo diálogo. Cada persona ve solo lo que sus permisos le dejan ver.

## Conectar
**a) Grok por la API de xAI** (el token viaja en `authorization`; `allowed_tools` siempre):
```bash
curl https://api.x.ai/v1/responses -H "Authorization: Bearer $XAI_API_KEY" -H "Content-Type: application/json" -d '{
  "model": "grok-4.3",
  "input": [{ "role": "user", "content": "¿Qué retainers están pasados de horas?" }],
  "tools": [{ "type": "mcp", "server_url": "https://<ref>.supabase.co/functions/v1/mcp",
              "server_label": "growthfy", "authorization": "<token>",
              "allowed_tools": ["get_agency_summary", "list_retainers_at_risk", "get_my_day"] }]
}'
```
O con el script: `XAI_API_KEY=… node scripts/grok-mcp-smoke.mjs <url> <token> "pregunta"`.

**b) Claude / ChatGPT (conector remoto):** agregar un conector personalizado con la URL `https://<ref>.supabase.co/functions/v1/mcp` y la cabecera `Authorization: Bearer <token>` (si el cliente solo ofrece OAuth, no sirve: este servidor solo acepta tokens).

**c) MCP Inspector:** `npx @modelcontextprotocol/inspector`, transporte *Streamable HTTP*, la URL y la cabecera `Authorization: Bearer <token>`.

**Probar en local:** `supabase functions serve mcp --no-verify-jwt` y apuntar a `http://127.0.0.1:54321/functions/v1/mcp`. Solo hace falta un túnel público (ngrok, Cloudflare) cuando quien llama está en internet, como xAI; no sirve `localhost`.

## Problemas frecuentes
| Síntoma | Causa y arreglo |
|---|---|
| HTTP 401 con `invalid_token` | Falta la cabecera, no empieza con `Bearer gf_pat_`/`gf_ses_` o tiene más de 80 caracteres. Copiar el token completo, sin comillas ni espacios. |
| Resultado `isError` con `invalid_token` | El token tiene buen formato pero está revocado, vencido o la persona se desactivó. Crear otro. |
| `rate_limited` | Superó el tope del token (5000 llamadas/hora, o 1000 escrituras/hora) o el de la agencia (50000/día). El mensaje dice en cuánto se libera. |
| `write_not_allowed` | El token es de solo lectura. Crear otro con «Permitir que la IA cree y edite» (un token existente no se puede ampliar). |
| `conflict` | Ya existe (cliente con ese nombre, mes de retainer ya facturado). Es correcto: usar `update_client` o no repetir. |
| `forbidden` | La persona no tiene el permiso de esa herramienta (ej. `finanzas:view`). Es correcto: pedir el permiso o usar otra persona. |
| `invalid_args` | La IA mandó argumentos fuera del esquema (campo extra, mes mal escrito). Releer `tools/list`. En `delete_tasks`: falta un filtro, falta `expected_count` o la cantidad cambió desde la vista previa (pedirla de nuevo). |
| `forbidden` al borrar | Hace falta `tareas:manage`; un agente de IA no borra nunca. |
| JSON-RPC -32603 | Falló la base o tardó más de 10 s. Reintentar; ver logs de la función. |
| 404 | La ruta no es `/functions/v1/mcp` ni `/mcp`. |
| HTTP 401 de Supabase antes de llegar a la función | Se desplegó sin `--no-verify-jwt`. |
