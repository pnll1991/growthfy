# Conectores de datos (Fase 3): investigación

Fecha: 2026-11-03. Resumen de la investigación sobre cómo cada agencia puede conectar sus propias cuentas (Google Ads, GA4, Search Console, Meta Ads, TikTok, LinkedIn) sin trámites técnicos.
Los datos son de fuentes públicas a esa fecha. Lo marcado como **sin verificar** hay que confirmarlo con cada proveedor antes de construir.

## MCP hoy

- **Spec MCP 2026-07-28.** Los servidores remotos usan OAuth 2.1 + PKCE, Resource Indicators (RFC 8707) y Protected Resource Metadata (RFC 9728). El registro preferido del cliente es *Client ID Metadata Documents*; Dynamic Client Registration quedó deprecado, pero se sigue aceptando. Growthfy puede ser **cliente MCP** desde una Edge Function.
- **MCP sirve para el asistente de IA, no para el sync de KPIs:** para cargar `kpi_snapshot` conviene llamar a la API REST de forma determinista.
- **Servidores oficiales:**

| Plataforma | Estado | Dónde corre | Qué permite | Credenciales |
|---|---|---|---|---|
| Google Ads | Oficial | Local o desplegado por uno (el remoto de Google está en piloto cerrado) | Solo lectura | Hace falta un proyecto de Google Cloud con nivel de acceso aprobado (el developer token se retiró en septiembre de 2026) |
| GA4 | Oficial, experimental | Solo local | Lectura | — |
| Search Console | Sin MCP oficial | — | — | — |
| Meta Ads | Oficial, en beta | Remoto: `mcp.facebook.com/ads` | Lectura y escritura | OAuth del Business, sin app propia ni App Review. **Sin verificar** si acepta clientes MCP que no sean Claude, ChatGPT o Cursor; además se habilita por cuenta y de a poco |
| TikTok | Anunciado | Sin endpoint público | — | — |
| LinkedIn | Nada anunciado | — | — | — |

## Agregadores que resuelven el OAuth del usuario final

- **Embebidos en Growthfy:** la agencia conecta su cuenta adentro de Growthfy.
  - **Pipedream Connect:** MCP remoto, 2.500+ apps, alrededor de USD 2 por usuario por mes después de 100 usuarios. **Sin verificar** si su OAuth cubre Google Ads en producción sin un proyecto Cloud propio.
  - **Composio:** de este no verifiqué nada (ni si cubre Google Ads en producción ni sus precios).
  - **Reportei Connect** (Brasil): pantalla de conexión lista para embeber, Meta Ads, Google Ads e Instagram, precio por conexión. Muy alineado con nuestro caso.
  - **Nango:** pide un OAuth client propio, o sea que no evita los trámites.
- **«Traé tu propio MCP»:** la agencia ya tiene cuenta en el servicio y Growthfy se conecta como cliente MCP. Opciones: Windsor.ai, Porter Metrics, Supermetrics, Coupler.io, y el MCP oficial de Meta. Entregan métricas normalizadas, pero cada agencia paga ese servicio aparte.

## Integración directa (sin intermediarios)

| Plataforma | Qué hace falta | Tiempo |
|---|---|---|
| Google | Verificación de marca y de la app por scopes sensibles (`adwords`, `analytics.readonly`, `webmasters.readonly`; **sin verificar** que no entren en CASA). Para Google Ads, además, nivel Basic o Standard en el proyecto Cloud | Días a semanas |
| Meta | Business Verification, App Review y Advanced/Full Access a `ads_read` | Semanas |
| TikTok y LinkedIn | Programas de partners con aprobación | — |

En los tres casos Growthfy tendría que guardar los tokens cifrados, renovarlos y manejar las revocaciones.

## Recomendación

1. **MVP:** importar KPIs desde CSV o Google Sheets con una plantilla, y guardar el link de Looker Studio de cada cliente.
2. **3a:**
   - Sync de KPIs con un agregador embebido (evaluar Reportei Connect y Pipedream Connect; confirmar por escrito la cobertura de Google Ads y Meta en producción).
   - Cliente MCP genérico para el asistente de IA, para que cada agencia sume los servidores remotos que elija: Meta oficial, Windsor o Porter.
3. **3b:** iniciar en paralelo la verificación de Google y el App Review de Meta, para pasar a integración directa cuando haya volumen.

**Cómo entra en Supabase:**
- Tabla `integration_connection` (tenant, proveedor, cuenta externa, estado, scopes) y tabla `account_client_map` (cuenta externa → cliente).
- Tokens solo en Supabase Vault y nunca en el navegador; si se usa un agregador, solo su `external_user_id`.
- `pg_cron` dispara una Edge Function `sync-kpis` que hace un upsert idempotente en `kpi_snapshot`, con `source` y `synced_at`.
- Herramientas MCP en solo lectura por defecto, cada llamada auditada y confirmación humana antes de cualquier escritura.

## Estado (12 de noviembre de 2026)

Ya existe la **capa de conexiones** (docs/DATA-MODEL.md → «Conexiones»): tabla `connection` por agencia, cuentas externas asignadas a clientes (`connection_account`, el `account_client_map` de arriba), token cifrado fuera de la API y la pantalla «Conexiones». En lugar de Supabase Vault el token se cifra en la Edge Function `connections` con `CONNECTIONS_SECRET_KEY`, el mismo esquema que los certificados de ARCA.

- **Funciona hoy:** conectar un servidor MCP remoto con token («traé tu propio MCP»: el oficial de Meta, Windsor, Porter, Supermetrics o uno propio), probarlo y ver qué herramientas expone.
- **También funciona:** el asistente (la IA conectada al MCP de Growthfy) usa las herramientas de las conexiones que la agencia habilite, solo lectura por defecto.
- **Search Console (integración directa):** inicio de sesión con Google en solo lectura, sitios asignados a clientes y clics e impresiones por mes en `kpi_snapshot` (canal SEO), a pedido y una vez por día. Hace falta un proyecto de Google Cloud propio; mientras la pantalla de consentimiento esté en modo «Prueba», Google vence el acceso a los 7 días y solo entran las cuentas de prueba. Para uso real hay que publicarla y pasar la verificación del scope sensible.
- **Google Analytics 4 (integración directa):** mismo inicio de sesión con Google; cada propiedad se asigna a un cliente y sus sesiones, eventos clave e ingresos de cada mes quedan en `kpi_snapshot` (canal Sitio web). Usa el mismo proyecto de Google Cloud, con la Admin API y la Data API habilitadas y el scope `analytics.readonly`.
- **Google Ads (integración directa):** mismo inicio de sesión con Google (scope `adwords`; no existe uno de solo lectura, Growthfy solo consulta). Cada cuenta publicitaria, directa o dentro de una cuenta administradora, se asigna a un cliente y su inversión, impresiones, clics, conversiones y valor de cada mes quedan en `kpi_snapshot` (canal Google Ads). Ya no hace falta developer token (Google lo retiró en septiembre de 2026): el nivel de acceso es del proyecto de Google Cloud, y para leer cuentas reales hay que pedir «Explorer» (revisión automática, 2.880 operaciones por día) o «Basic» (15.000).
- **Meta Ads (integración directa):** inicio de sesión con Facebook para métricas (`ads_read`) y, si está habilitada, [publicación orgánica](../supabase/functions/README.md#publicación-en-facebook-e-instagram). Cada cuenta publicitaria se asigna a un cliente y su inversión, impresiones, clics en el enlace, leads, compras y valor de cada mes quedan en `kpi_snapshot` (canal Meta Ads). El acceso dura unos 60 días y no hay refresh token: la sincronización diaria intenta renovarlo y, si no puede, hay que volver a conectar. Hace falta una app propia en Meta for Developers; para cuentas de personas sin rol en la app, Meta exige acceso avanzado a `ads_read` (revisión de la app) y verificación del negocio.

