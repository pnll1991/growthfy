# Asistente con IA y conectores para Growthfy

Fecha: 2026-11-04. Qué se puede hacer para que un bot (Grok u otro modelo) opere Growthfy desde el chat o desde el software, y cómo se suman conectores a herramientas externas.
Complementa [CONNECTORS.md](CONNECTORS.md) (traer datos de Google y Meta). Los datos externos salen de documentación oficial al 4 de noviembre de 2026; lo marcado **sin verificar** hay que confirmarlo antes de construir.

## La idea en una frase

**Una sola capa de «herramientas» de Growthfy** (funciones de la base con permisos y auditoría) y, encima, tres puertas intercambiables: un servidor MCP para cualquier IA, un asistente dentro de la app y un bot de chat. El modelo (Grok, Claude, OpenAI) y el canal (Telegram, WhatsApp) son piezas que se cambian sin tocar lo importante.

```
  Claude / ChatGPT / Grok / Cursor     Asistente en la app        Bot de Telegram / WhatsApp
          (cliente MCP)               (botón «Preguntale…»)         (chat del equipo)
                 │                            │                            │
                 └──────────── Edge Functions (Supabase) ──────────────────┘
                          validan la identidad y actúan COMO ESA PERSONA
                                              │
                     Herramientas = funciones de la base (RLS + permisos + auditoría)
```

## Por qué encaja bien con lo que ya hay

Growthfy ya tiene lo difícil resuelto: **los permisos viven en la base** (RLS y códigos como `facturacion:manage`). Si el bot corre con el token de la persona que pregunta —nunca con la clave de servicio—, hereda exactamente lo que esa persona puede ver y hacer, sin reescribir reglas.
Muchas funciones que el bot necesita ya existen, probadas en el arnés SQL: `agency_metrics`, `current_alerts`, `project_usage`, `retainer_periods`, `agency_reports`, `record_payment`, `send_proposal`, `move_deal`, `set_content_status`…

## Las tres puertas

| | Qué es | Cuándo conviene | Esfuerzo |
|---|---|---|---|
| **A. Servidor MCP** | Growthfy publica un endpoint MCP; cualquier cliente de IA (Claude, ChatGPT, Cursor o Grok por API) se conecta con su cuenta | El equipo ya usa una IA de escritorio; cobertura amplia con poco código | Bajo |
| **B. Asistente en la app** | Un chat dentro de Growthfy: el front llama a una Edge Function que usa el modelo con las herramientas | Querés control de experiencia, confirmaciones visuales y costos por agencia | Medio |
| **C. Bot de chat** | Telegram, Slack o WhatsApp vinculado a cada persona por un código de un solo uso | El equipo vive en el chat y las consultas son cortas | Medio |

Cómo se hospeda A: Supabase tiene guía oficial para servidores MCP en Edge Functions (mcp-lite + Hono) y su Auth puede actuar como servidor OAuth 2.1 para MCP (beta pública a fines de 2025; **sin verificar** que ya salió de beta). Cada llamada corre con el JWT de la persona, así que el RLS aplica solo (**probarlo con tests por rol**, la guía no lo garantiza).

## Grok específicamente

- **Sí se puede:** la API de xAI soporta llamadas a herramientas y «Remote MCP Tools» (se le pasa la URL de tu servidor MCP y un token; solo Streaming HTTP/SSE). Precio de referencia: Grok 4.3 a US$ 1,25 / 2,50 por millón de tokens (entrada / salida), Grok 4.7 a 2 / 6. Los límites de uso se ven en la consola.
- **Privacidad:** no entrenan con los datos de la API por defecto, pero retienen 30 días para auditar abuso; el modo de retención cero lo activa un admin y rompe funciones con estado. El procesamiento por defecto no garantiza región (existe `us.api.x.ai` con recargo). **Para datos de clientes de una agencia, revisar términos y DPA antes de usarlo en producción.**
- **Comparación:** no hay una ventaja decisiva de ningún proveedor para este caso. Claude y OpenAI también soportan herramientas y MCP. Por eso conviene una interfaz delgada de proveedor (`complete(mensajes, herramientas)`) y empezar por una puerta donde cada persona elige su modelo (A).

## Cómo se conecta Grok al servidor MCP (investigado el 4 de noviembre de 2026)

Hay **tres vías**. Para un bot que atiende a varias personas la que sirve es la API; las otras dos son para uso personal desde la app de Grok.

### 1. API de xAI (la vía para el bot)
Fuente: https://docs.x.ai/developers/tools/remote-mcp (las URLs viejas de `/docs/guides/tools/...` ya no existen).
- Se hace `POST https://api.x.ai/v1/responses` (Responses API, compatible con OpenAI) con la clave de xAI. Cada servidor MCP es un ítem `{ "type": "mcp", … }` dentro de `tools`.
- Campos del ítem: `server_url` y `server_label` (obligatorios; el label es el prefijo con el que llegan las tools), `server_description`, `allowed_tools` (si falta, se carga **todo** el catálogo al contexto: usarlo siempre), `authorization` (valor del header `Authorization` hacia nuestro MCP) y `headers`.
- **Solo Streamable HTTP o SSE.** No funcionan `require_approval` ni `connector_id`: **las confirmaciones las impone nuestro servidor**, no xAI.
- **xAI ejecuta las llamadas a tools del lado servidor**: nuestra app no escribe el bucle de herramientas. En la respuesta aparecen ítems `mcp_call`. `max_turns` limita los turnos de herramientas.
- **El token viaja en cada request**, así que puede ser distinto por persona. No hay un flujo OAuth documentado en la API.

```bash
curl https://api.x.ai/v1/responses -H "Authorization: Bearer $XAI_API_KEY" -H "Content-Type: application/json" -d '{
  "model": "grok-4.7",
  "input": [{ "role": "user", "content": "¿Qué clientes están pasados de horas?" }],
  "tools": [{ "type": "mcp", "server_url": "https://<proyecto>.supabase.co/functions/v1/mcp",
              "server_label": "growthfy", "authorization": "<token-corto-de-la-persona>",
              "allowed_tools": ["get_agency_summary", "list_retainers_at_risk"] }]
}'
```
Ejemplo armado a partir de los campos documentados (no copiado de la documentación). Hay un cookbook de xAI casi idéntico a nuestro caso: https://docs.x.ai/cookbook/examples/database-over-mcp (token aleatorio por respuesta que el servidor olvida, `allowed_tools`, 100 filas máximo, consultas cortadas a los 5 s, errores con `isError: true` para que el modelo lea el motivo). Las llamadas MCP no se facturan, sí los tokens que el modelo gasta leyendo los resultados.

### 2. Conectores de grok.com (uso personal)
https://docs.x.ai/grok/connectors: «New Connector › Custom» con la URL de nuestro servidor (tiene que ser accesible desde internet) y la autenticación que pida. Las tools se descubren solas. **A confirmar:** una página dice que están disponibles para todos los usuarios y otra que solo en Grok Business/Enterprise, administrados por un admin; y no queda claro si aceptan un token fijo o solo OAuth, ni si andan en las apps de iOS/Android.

### 3. Grok Bot
Producto de agentes persistentes (apps de escritorio y móvil, y `@bot` en X): https://docs.x.ai/grok-bot/overview. Soporta MCP propios «por URL o por comando», con OAuth guardado en el backend; está en los planes de X, SuperGrok y Grok Business (https://docs.x.ai/grok-bot/computer-and-apps). **No corre en Telegram, WhatsApp ni Slack** según la documentación, y no hay bots oficiales de mensajería: para esos canales el camino es la API de xAI con nuestro propio bot.

### Cómo se autentica cada persona (con el token que viaja en cada request)
La especificación de MCP exige que el servidor **solo acepte tokens emitidos para él** y **nunca los reenvíe** a otras APIs. De más a menos recomendable:
1. **Token corto minteado por pedido, del lado servidor.** El bot ya sabe quién es la persona; genera un JWT de pocos minutos con `aud` = nuestro MCP y `sub` = esa persona, y lo manda en `authorization`. Sin tokens guardados, expira solo. Es el patrón del cookbook de xAI. Tiene que ser verificable por Supabase (firmado con la clave del proyecto, `role: authenticated`) para que `auth.uid()` y las políticas de seguridad apliquen. **Sin verificar:** cómo valida un JWT propio el middleware de Supabase.
2. **Tokens de acceso personales** emitidos desde Configuración (hasheados, con alcance, vencimiento y revocación): sirven para pegar en el conector de grok.com.
3. **Supabase Auth como servidor OAuth 2.1**: para clientes interactivos (Claude, ChatGPT), no para el bot. Pide pantalla de consentimiento y registro dinámico de clientes (que habilita a *cualquier* cliente MCP a registrarse: evaluar).

### El servidor MCP en Supabase
- La guía oficial hoy usa el SDK oficial de MCP en TypeScript con `@supabase/middleware` (mcp-lite queda como alternativa): https://supabase.com/docs/guides/getting-started/byo-mcp. Endpoint `https://<proyecto>.supabase.co/functions/v1/mcp`, Streamable HTTP, sin estado (un servidor nuevo por pedido), con `Accept: application/json, text/event-stream`.
- `withSupabase({ auth: 'user' })` verifica el token y da un cliente con la identidad de la persona, así **RLS aplica**; pide claves de firma asimétricas (ES256/RS256) y `verify_jwt = false` en `config.toml`.
- Límites de funciones (https://supabase.com/docs/guides/functions/limits): 150 s de tiempo total en el plan gratis y 400 s en el pago, 2 s de CPU por pedido (no cuenta la espera de red), 256 MB de memoria. Las herramientas tienen que ser rápidas y paginadas.
- **Para probar:** MCP Inspector, o un `curl` como el de arriba. Si el proyecto está en Supabase no hace falta túnel; para `supabase functions serve` local, xAI rechaza localhost: usar ngrok o un túnel de Cloudflare (Streamable HTTP funciona, SSE no en los túneles rápidos).

### Cómo diseñar las herramientas para que anden en Grok, Claude y ChatGPT
Streamable HTTP sin estado · nombres `snake_case` cortos, sin repetir el prefijo del servidor · descripciones que digan **cuándo** usarla · esquemas simples (objetos planos, `enum`, requeridos; evitar `oneOf`/`$ref`) · paginar y limitar la salida (100 filas) · errores de negocio como resultado con `isError: true` y un texto claro · `readOnlyHint` donde corresponda (es solo una pista: **los permisos se imponen en el servidor**). Para Claude y ChatGPT, además, soportar OAuth con metadatos de recurso protegido.

## Catálogo inicial de herramientas

Nunca SQL libre: herramientas chicas, tipadas y con permiso explícito.

| Nivel | Herramienta | Respaldo existente | Permiso |
|---|---|---|---|
| **Lectura** | Resumen de la agencia (MRR, margen a la fecha, cobranzas) | `agency_metrics` | `finanzas:view` |
| | Retainers en riesgo del mes | `retainer_periods` / `project_usage` | `proyectos:view` |
| | Alertas pendientes de la persona | `current_alerts` | — |
| | Facturas vencidas y por cobrar | tabla `invoice` (RLS) | `facturacion:view` |
| | Horas cargadas por persona/cliente | `time_entry` (RLS) | `horas:*` |
| | Pipeline y propuestas | `deal`, `proposal` (RLS) | `crm:view` |
| | Contenidos por aprobar | `content_item` (RLS) | `contenidos:view` |
| | Resumen semanal de un cliente (arma texto con lo anterior) | combinación de las anteriores | según cada dato |
| **Escritura de bajo riesgo** (con confirmación) | Cargar horas | insert en `time_entry` | `horas:own` |
| | Mover una tarea de estado / crear una nota | `task`, `activity` | `tareas:*` |
| **Escritura de dinero o hacia el cliente** (doble confirmación fuera del modelo) | Registrar un cobro, emitir o enviar una propuesta | `record_payment`, `send_proposal` | `facturacion:manage`, `crm:manage` |

## Seguridad (lo que hay que hacer sí o sí)

1. **Actuar como la persona**, con su token. Nunca la clave de servicio ni pasar tokens de otro servicio (lo prohíbe la especificación de MCP).
2. **Solo lectura por defecto.** Las escrituras se devuelven como propuesta con un ID y se ejecutan recién cuando la persona confirma con un botón o un código, **fuera del modelo**.
3. **Auditoría:** tabla `ai_audit` (persona, canal, herramienta, argumentos, resultado, tokens).
4. **Contenido no confiable:** comentarios de clientes, el portal, mails y briefs pueden traer instrucciones escondidas (inyección de prompts). Se tratan como datos y nunca disparan escrituras solos.
5. **Topes** por agencia y por día (llamadas y tokens) para que un error no se convierta en una factura.
6. **Aislamiento entre agencias** probado por test: una consulta del bot nunca debe ver datos de otra agencia.
7. Referencias: OWASP Top 10 para LLM 2025 (inyección de prompts, exceso de agencia, consumo sin límite) y las prácticas de seguridad de MCP.

## Canales de chat

- **Telegram:** la API de bots es gratuita; se crea con @BotFather y se conecta por webhook. Es lo más simple para un bot interno (**sin verificar** en esta ronda).
- **WhatsApp Business Platform:** cobra por mensaje entregado desde julio de 2025. Los mensajes libres solo se pueden mandar dentro de las 24 horas desde que el usuario escribió; fuera de esa ventana hacen falta plantillas aprobadas. Requiere un portfolio de Meta verificado y un número dedicado. Es lo más pesado de montar. Las tarifas en Argentina cambiaron en 2026: **revisar la tarifa oficial vigente**.
- **Recomendación:** Telegram o Slack para el bot **interno** del equipo; WhatsApp después, para **avisar a clientes** con plantillas (aprobaciones de contenido, facturas, recordatorios).

## Conectores a herramientas externas (Google, Meta, otros)

Siguen el plan de [CONNECTORS.md](CONNECTORS.md): primero importar KPIs por Sheets/CSV, después un intermediario con el botón «Conectar cuenta».
Plataformas que además dejan exponer herramientas al bot: Nango y Composio (esta última tuvo un incidente de seguridad en mayo de 2026: pesarlo). Pipedream cambió de dueño en 2026 (**sin verificar**). Para arrancar no hace falta ninguna: el servidor MCP de Growthfy se puede sumar al mismo agente junto a otros conectores cuando haga falta.

## Plan por fases

Elegido: **el servidor MCP** (puerta A). Grok se conecta con la API de xAI (vía 1) usando un token corto por persona; Grok Bot, Claude y ChatGPT, también con token (Grok Bot lo recibe por su bóveda segura). OAuth se probó y se sacó en noviembre de 2026: el MCP es solo por token.

1. **Días 1–10 · Servidor MCP de solo lectura (puerta A).** 8–12 herramientas del catálogo, autenticación de Supabase, `ai_audit` y tests de permisos por rol. Se prueba con la IA de escritorio que ya use cada persona: no cuesta tokens propios.
2. **Semanas 2–4 · Asistente dentro de la app (puerta B).** Chat en Growthfy con topes por agencia y las primeras escrituras de bajo riesgo con confirmación (cargar horas).
3. **Semanas 4–6 · Bot de Telegram (puerta C)** con vinculación por código, usando las mismas herramientas.
4. **Después:** WhatsApp saliente a clientes, acciones de dinero con doble confirmación y conectores de datos.

**Requisito previo para todo: una base Supabase real.** Hoy Growthfy corre en la demo y en Postgres local; el MCP, la autenticación y el bot necesitan el proyecto conectado.

## Riesgos principales
Inyección de prompts desde contenido de clientes · fuga entre agencias por un error en una función (por eso tests por rol) · escrituras equivocadas (confirmación) · costo descontrolado (topes) · depender de funciones en beta (OAuth de Supabase, conector MCP de algunos proveedores) · cambios de precio de WhatsApp.

## Pendiente de validar antes de construir
1. Que el cliente de Supabase en las Edge Functions aplique RLS con el token de la persona.
2. Estabilidad del servidor OAuth de Supabase para MCP.
3. Límites y términos de datos de Grok (consola y DPA).
4. Tarifa oficial de WhatsApp en Argentina.

## Escritura por MCP (implementada el 2026-11-04)

Decisión: el servidor MCP **también escribe**, pero solo si la persona lo activa al crear el token («Permitir que la IA cree y edite»). Sin eso, cualquier herramienta de escritura responde `write_not_allowed`.
Esto relaja el principio 2 de arriba («las escrituras se devuelven como propuesta y se ejecutan al confirmar») para el caso de una IA de escritorio (Claude, ChatGPT, Grok) que ya pide confirmación a la persona en su propio chat. Lo que lo compensa:

- **Opt-in por token**: un token existente no se amplía; los tokens de bot (`gf_ses_`) siguen siendo de solo lectura.
- **Mismos permisos que la persona**: corre como ella (RLS, disparadores y `has_perm`). Lo que no puede en la app, no lo hace su IA.
- **Solo crea y edita lo básico**: clientes, proyectos, horas, tareas, oportunidades y **borradores** de factura. No emite facturas, no registra cobros, no da de baja ni archiva clientes. Archivar y eliminar clientes se hace solo desde la app, con dueño o dirección (`docs/DATA-MODEL.md` → «Archivar y eliminar clientes»). Lo mismo eliminar oportunidades y propuestas («Eliminar oportunidades y propuestas»): el MCP no tiene herramienta para eso.
- **Lo único que borra son tareas** (desde la migración 20261219000100: `delete_task` y `delete_tasks`), con `tareas:manage`, nunca un agente de IA, y en lote solo después de una vista previa y con la cantidad esperada. Detalle en `docs/DATA-MODEL.md` → «Borrar tareas desde el MCP».
- **Anti-duplicados y errores claros**: un cliente con el mismo nombre responde `conflict`; las reglas de la app (CUIT válido, fechas, tarifas) devuelven su mensaje en español para que la IA lo corrija.
- **Límite y rastro**: 1000 cambios por hora y por token (60 antes de la migración 20261209000100); cada llamada queda en `ai_audit` (los pedidos grandes solo con la marca `_truncated`).

Pendiente: una pantalla de «lo que hizo mi IA» con deshacer.
Contrato de las 8 herramientas: `docs/DATA-MODEL.md` → «Herramientas de escritura».

## Estado: herramientas de servicios externos (12 de noviembre de 2026)

La puerta A (servidor MCP) ya ofrece también las herramientas de las conexiones de la agencia (módulo Conexiones → «Asistente de IA»): Growthfy hace de cliente MCP hacia el servicio externo, con los permisos de la persona, solo lectura por defecto y cada llamada en `ai_audit`. Contrato en [DATA-MODEL.md](DATA-MODEL.md) → «Herramientas externas del asistente». Las puertas B (chat dentro de la app) y C (bot de chat) siguen sin construirse; cuando existan usan la misma capa.

