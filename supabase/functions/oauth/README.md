# Función `oauth`: servidor de autorización OAuth 2.1 de Growthfy

Permite que **Grok Bot** (Cursor), **Claude** y **ChatGPT** se conecten al servidor MCP de Growthfy con un inicio de sesión normal, sin pegar tokens. Growthfy es su propio servidor de autorización: cliente público, PKCE S256, registro dinámico (RFC 7591), metadatos (RFC 8414 / RFC 9728), rotación de refresh tokens. El token de acceso (`gf_oat_…`) es un `assistant_token` más: mismos permisos de la persona, solo lectura, límites y auditoría. Contrato: `docs/DATA-MODEL.md` (sección «OAuth para clientes MCP interactivos»).

- `handler.js`: los endpoints. Módulo puro, probado con `node --test tests/oauth.test.mjs`.
- `index.ts`: entrada de Deno (`Deno.serve`) y llamada a la base por `fetch` (PostgREST, clave anónima).
- La pantalla de consentimiento es una página estática de la app: `<APP_URL>/oauth-consent.html` (el usuario inicia sesión ahí).

## Flujo

```
Cliente MCP (Grok Bot / Claude / ChatGPT)          Growthfy
  |  POST <mcp>  sin token  ------------------------>  mcp
  |  <-- 401 WWW-Authenticate: Bearer resource_metadata="<mcp>/.well-known/oauth-protected-resource"
  |  GET  <mcp>/.well-known/oauth-protected-resource -> authorization_servers: [<oauth>]
  |  GET  <oauth>/.well-known/oauth-authorization-server   (descubrimiento)
  |  POST <oauth>/register  {client_name, redirect_uris}   -> client_id (gfc_…)
  |  abre el navegador: <app>/oauth-consent.html?client_id&redirect_uri&code_challenge(S256)&state&resource
  |        persona inicia sesión  ->  «Autorizar»  ->  oauth_approve
  |  <-- redirige a redirect_uri?code=…&state=…
  |  POST <oauth>/token  grant_type=authorization_code + code_verifier -> access_token (1 h) + refresh_token (30 d)
  |  POST <mcp>  Authorization: Bearer gf_oat_…  --------->  tools/list, tools/call
  |  (a la hora) POST <oauth>/token grant_type=refresh_token -> par nuevo (el anterior queda invalidado)
```

Endpoints: `GET /.well-known/oauth-authorization-server` (y `openid-configuration`), `POST /register`, `POST /token` (form o JSON), `POST /revoke`, `GET /jwks` (conjunto vacío: los tokens son opacos; existe porque los clientes que leen `openid-configuration` exigen `jwks_uri`), `GET /authorize` (respaldo: redirige a la pantalla de consentimiento con la consulta intacta). Funcionan con y sin el prefijo `/functions/v1/oauth`.

## Desplegar

1. Migraciones primero (`supabase db push`): tablas `oauth_*`, RPC `oauth_*` y la columna `grant_id` de `assistant_token`.
2. Publicar la página `oauth-consent.html` con la app y fijar `APP_URL` (URL pública de la app, sin barra final).
3. Funciones (sin JWT de Supabase: los clientes MCP no lo tienen):
   ```
   supabase secrets set APP_URL=https://app.tudominio.com
   supabase functions deploy oauth --no-verify-jwt
   supabase functions deploy mcp   --no-verify-jwt     # volver a desplegar: ahora anuncia resource_metadata y acepta gf_oat_
   ```
   Variables: `SUPABASE_URL` y `SUPABASE_ANON_KEY` las inyecta Supabase; `APP_URL` es obligatoria; `OAUTH_URL` y `MCP_URL` son opcionales (por defecto `<SUPABASE_URL>/functions/v1/oauth` y `/mcp`; fijalas solo si usás un dominio propio, y en las **dos** funciones).
4. Probar: `node scripts/oauth-smoke.mjs <SUPABASE_URL>/functions/v1/oauth <SUPABASE_URL>/functions/v1/mcp`.

Límite conocido: el descubrimiento con ruta insertada (`/.well-known/oauth-authorization-server/functions/v1/oauth`, en la raíz del dominio) no llega a una Edge Function; los clientes actuales prueban también `<issuer>/.well-known/…`, que sí funciona. Si algún cliente lo exige, poné un proxy/redirección en el dominio propio.

## Conectar clientes

**Grok Bot (Cursor).** Pedile al Bot: «agregá este MCP: `https://<proyecto>.supabase.co/functions/v1/mcp`». El Bot descubre el servidor, se registra solo (con las redirecciones `cursor://anysphere.cursor-mcp/oauth/callback`, `https://www.cursor.com/agents/mcp/oauth/callback` y `http://localhost:8787/callback`) y te muestra un enlace de inicio de sesión. Abrilo, entrá a Growthfy si te lo pide y tocá **Autorizar** (verás el nombre del cliente y el host de retorno). Vuelve a Cursor y el Bot ya puede usar las herramientas (solo lectura, con tus permisos). Para desconectarlo: «Conectar con IA» en Growthfy → revocar la app.

**Claude** (claude.ai → Configuración → Conectores → Agregar conector personalizado) y **ChatGPT** (Ajustes → Conectores → modo desarrollador → nuevo conector MCP): pegá la URL del MCP y completá el mismo inicio de sesión. No hay que ingresar client_id ni secretos.

**API de xAI / scripts:** siguen usando el token personal `gf_pat_…` (no necesitan esta función).

## Si algo falla

| Síntoma | Causa y arreglo |
|---|---|
| `invalid_redirect_uri` al registrar, o «redirect_uri no permitida» en el consentimiento | Solo `https://…`, `http://localhost`/`127.0.0.1` y esquemas propios permitidos (`cursor://`); sin fragmentos ni comodines, hasta 5. En el consentimiento debe coincidir **exacta** con la registrada. |
| `invalid_client` en `/token` | El `client_id` no existe (¿otro entorno?). Que el cliente se vuelva a registrar (borrá y agregá de nuevo el conector). |
| `invalid_grant` | Código usado, vencido (5 min) o con otro `code_verifier`/`redirect_uri`; o refresh ya usado: reutilizarlo revoca toda la conexión por seguridad → reconectar. |
| El MCP responde 401 `invalid_token` tras una hora | El access token venció y el cliente no refrescó, o la conexión fue revocada. Reconectar; si pasa siempre, revisá que el cliente envíe `grant_type=refresh_token`. |
| `invalid_target` | `resource` no es el URL exacto del MCP; revisá `MCP_URL`/`OAUTH_URL` en ambas funciones. |
| 429 | Límite: 60 registros por hora en total (base) y topes por IP. Esperar. |
| 500 `server_error` / «Servidor sin configurar» | Falta `APP_URL`, o la base no tiene las migraciones. Los registros de la función muestran el evento (nunca tokens). |

## Seguridad

Solo PKCE S256 · `redirect_uri` exacta · códigos de un solo uso y 5 min · refresh con rotación y detección de reutilización · solo se guardan hashes · scope `read` únicamente · clientes públicos: se ignora cualquier `client_secret` · `Cache-Control: no-store` en token/registro · cuerpos ≤ 16 KB, campos ≤ 2 KB, tipos de contenido exactos · los errores de la base nunca se reenvían (solo el código RFC 6749) · los logs registran eventos y `client_id`, jamás tokens, códigos ni verifiers · la función usa solo la clave anónima.
