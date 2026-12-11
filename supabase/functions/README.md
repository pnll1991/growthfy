# Edge Functions de Growthfy

| Función | Qué hace | Quién la llama |
|---|---|---|
| `arca` | Factura electrónica: emite en ARCA (WSAA + WSFEv1, y WSFEXv1 para la Factura E), nota de crédito al anular, certificados cifrados por emisor | Facturación (`js/modules/invoices.js`), quien tiene `facturacion:manage` (o `agencia:manage` para configurar) |
| `connections` | Conexiones con servicios externos: cifra y guarda el token de una conexión y la prueba contra el servidor MCP (`initialize` + `tools/list`) | Módulo Conexiones (`js/modules/connections.js`), quien tiene `agencia:manage` |
| `connections-hook` | La vuelta de Google al conectar Search Console (GET) y la sincronización diaria de sus datos (POST con secreto) | Google (redirección del navegador) y `pg_cron` |
| `fx-sync` | Baja las cotizaciones del día (dolarapi.com: BNA, MEP, EUR, BRL) y las guarda en `fx_rate` de cada agencia con tipos de cambio automáticos | `pg_cron`, con la clave de servicio |
| `calendar-events` | Eventos del calendario de la persona (Google Calendar, Outlook…) para «Del calendario» y «Proponer mi semana» en Horas | Módulo Horas (`js/modules/time.js`), con el JWT de la persona |
| `invite-member` | Invita a una persona por email: crea su cuenta de Supabase Auth y su fila en `member` juntas (si falla la fila, borra la cuenta) | Módulo Equipo (`js/modules/team.js`), quien tiene `equipo:manage` |
| `notify` | Avisos fuera de la app: recordatorio de horas, resumen semanal, respuestas del cliente (y menciones / aprobación de horas cuando existan) por email (Resend) y WhatsApp (Cloud API de Meta) | `pg_cron` cada 15 minutos con `NOTIFY_SECRET`; «Enviar prueba» desde la app con la sesión de la persona |

## Desplegar `invite-member`

```bash
supabase functions deploy invite-member --project-ref <ref> --use-api     # sin Docker; verify_jwt queda activo
```

No necesita secretos propios: Supabase le inyecta `SUPABASE_URL`, `SUPABASE_ANON_KEY` y `SUPABASE_SERVICE_ROLE_KEY` (la de servicio nunca llega al navegador).

`POST { email, name, role_id, title?, redirect_to? }` con el JWT de quien invita. Verifica con `current_context` (la sesión de quien invita, las mismas
reglas que la RLS) que sea una persona activa con `equipo:manage`, que el rol sea de su agencia y que el email no esté en el equipo. Responde
`{ member, invited: true }` o `{ error }` con 400/401/403/409/500. La capacidad semanal inicial sale de `tenant_settings.weekly_hours_default`.

La invitación sale por el SMTP del proyecto (configurar uno propio para uso real) y `redirect_to` tiene que estar en
*Authentication → URL Configuration → Redirect URLs*. Una cuenta de auth pertenece a una sola agencia: si el email ya tiene cuenta, responde 409.

## Desplegar `fx-sync` (tipos de cambio automáticos)

```bash
supabase secrets set FX_SYNC_SECRET=$(openssl rand -hex 32) --project-ref <ref>
supabase functions deploy fx-sync --project-ref <ref> --use-api --no-verify-jwt   # la función verifica ella misma el secreto
```

Se programa una vez por día hábil con pg_cron y pg_net (extensiones de Supabase); el mismo secreto se guarda en Vault. Las 12:30 UTC son las 9:30 en Argentina:

```sql
create extension if not exists pg_cron; create extension if not exists pg_net;
select vault.create_secret('<el mismo FX_SYNC_SECRET>', 'fx_sync_secret');
select cron.schedule('fx-sync', '30 12 * * 1-5', $$
  select net.http_post(
    url := 'https://<ref>.supabase.co/functions/v1/fx-sync',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'fx_sync_secret'))
  ) $$);
```

Cada agencia elige la fuente en Configuración → Monedas y tipos de cambio (BNA, MEP o manual; por defecto BNA). Solo se guardan las monedas que la agencia usa
y nunca se pisa una cotización cargada a mano ese día. Si la API no responde, queda la última cotización y el aviso de «cotización vieja» sigue funcionando.

## Desplegar `notify` (avisos por email y WhatsApp)

La base decide qué y a quién (migración `20261116000100_notifications.sql`, ver `docs/DATA-MODEL.md` → «Notificaciones fuera de la app») y deja cada
aviso en `notify_outbox`. La función encola lo programado (`notify_enqueue_due`), reclama lotes con `FOR UPDATE SKIP LOCKED` (`notify_claim`), envía
y marca el resultado (`notify_mark`). La lógica pura (mensajes, motivos para saltear, lote que no se corta) está en `notify/notify.js` y se prueba con
`npm test` (`tests/notify.test.mjs`).

```bash
supabase secrets set --project-ref <ref> \
  NOTIFY_SECRET=$(openssl rand -hex 32) \
  APP_URL=https://app.tu-dominio.com \
  RESEND_API_KEY=re_xxx NOTIFY_FROM=avisos@mail.tu-dominio.com \
  WHATSAPP_TOKEN=EAAG... WHATSAPP_PHONE_NUMBER_ID=1234567890
supabase functions deploy notify --project-ref <ref> --use-api --no-verify-jwt   # la función valida el secreto (cron) o la sesión (prueba)
```

| Secreto | Para qué | Si falta |
|---|---|---|
| `NOTIFY_SECRET` | lo manda pg_cron en `Authorization: Bearer …` | el cron recibe 401 |
| `APP_URL` | links a la app en los mensajes (`<APP_URL>/#/horas`) | los mensajes salen sin link |
| `RESEND_API_KEY`, `NOTIFY_FROM` | email por [Resend](https://resend.com) (dominio verificado). `NOTIFY_FROM` = `avisos@dominio` (el nombre que se ve es el de la agencia) o `Nombre <avisos@dominio>` (se respeta tal cual) | los emails quedan `skipped` con «Falta configurar RESEND_API_KEY.» |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | WhatsApp Cloud API (token permanente de un usuario de sistema y el id del número) | los WhatsApp quedan `skipped` con el motivo |
| `WHATSAPP_LANG`, `WHATSAPP_API_VERSION` | opcionales: idioma de las plantillas (`es_AR`) y versión de la Graph API (`v21.0`) | se usan esos valores |

Un error de un envío nunca corta el lote: se marca `failed` y se reintenta (hasta 3 intentos, a los 5 y a los 20 minutos). Lo que se saltea queda
`skipped` con el motivo en `last_error` (lo ve cada persona en Notificaciones → «Últimos envíos»).

### Programarla (pg_cron + pg_net, cada 15 minutos)

```sql
create extension if not exists pg_cron; create extension if not exists pg_net;
select vault.create_secret('<el mismo NOTIFY_SECRET>', 'notify_secret');
select cron.schedule('notify', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://<ref>.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'notify_secret')),
    body := '{}'::jsonb
  ) $$);
```

Los horarios son de cada agencia, en su zona horaria (Configuración → Notificaciones; por defecto recordatorio de horas el viernes 16:00 y el lunes
9:00, resumen el lunes 8:30). Un horario se envía en la primera corrida desde esa hora y hasta 2 horas después; correr la función de más no duplica nada
(`dedupe_key` único por persona, horario y día).

### «Enviar prueba»

La app llama a `notify` con la sesión de la persona y `{ "test": true }`: la función encola con `send_test_notification()` (como esa persona: hasta
5 por hora) y envía solo esas filas en el momento. Responde `{ sent, skipped, failed, results }`.

### Plantillas de WhatsApp para registrar en Meta

Los mensajes que inicia la empresa **exigen una plantilla aprobada** (WhatsApp Manager → Plantillas de mensajes). Registrá cada una con categoría
**Utilidad**, idioma **Español (ARG)** (`es_AR`), el nombre exacto y este cuerpo (sin encabezado ni botones). Las variables son texto; `{{n}}` en
el orden indicado. Si el número de prueba de Meta no tiene la plantilla aprobada, el envío queda `failed` con el error de Meta.

| Plantilla | Cuerpo | Variables |
|---|---|---|
| `growthfy_horas_recordatorio` | `Hola {{1}}, en {{2}} te faltan cargar {{3}} de {{4}}. Cargalas acá: {{5}}` | 1 nombre · 2 agencia · 3 horas que faltan («12,5 h») · 4 semana («esta semana (9 – 13 nov)» / «la semana pasada (…)») · 5 link |
| `growthfy_resumen_semanal` | `Hola {{1}}, este es el resumen semanal de {{2}}: {{3}}. Mirá el detalle acá: {{4}}` | 1 nombre · 2 agencia · 3 resumen («2 facturas vencidas y 1 cliente en riesgo») · 4 link |
| `growthfy_respuesta_cliente` | `Hola {{1}}, {{2}}. Lo ves en {{3}}: {{4}}` | 1 nombre · 2 qué pasó («Laura aprobó «Reel de noviembre» (Cliente Uno)») · 3 agencia · 4 link |
| `growthfy_mencion` | `Hola {{1}}, {{2}} te mencionó en {{3}}: «{{4}}». Respondé acá: {{5}}` | 1 nombre · 2 quién · 3 dónde (la tarea) · 4 el comentario · 5 link |
| `growthfy_horas_aprobacion` | `Hola {{1}}, {{2}}. Lo ves en {{3}}: {{4}}` | 1 nombre · 2 qué pasó («Sofía aprobó tus horas de 9 – 13 nov») · 3 agencia · 4 link |
| `growthfy_prueba` | `Hola {{1}}, esta es una prueba de los avisos de {{2}}. Si te llegó, WhatsApp está bien configurado.` | 1 nombre · 2 agencia |

Ejemplos para la revisión de Meta: nombre «Ana», agencia «Agencia Norte», link `https://app.tu-dominio.com/#/horas`.
WhatsApp exige además el **consentimiento** de cada persona: en la app, cada una escribe su número y marca «Acepto recibir avisos por WhatsApp»
(queda `whatsapp_opt_in_at`); sin eso no sale nada por WhatsApp aunque la agencia lo tenga activado.

### Para otros módulos: cómo avisar

Desde una función o disparador de la base (SECURITY DEFINER), una sola llamada:

```sql
PERFORM private.enqueue_notification(v_member_id, 'mention',
    jsonb_build_object('who', 'Caro', 'where', 'Diseñar landing', 'comment', left(v_body, 300), 'path', '#/tareas'),
    'mention:' || v_comment_id || ':' || v_member_id);
```

Kinds ya contemplados en preferencias, textos y plantillas: `mention` (`who`, `where`, `comment`, `path`) y `timesheet` (`event` ∈ `submitted`,
`approved`, `returned`; `who`, `week_from`, `week_to`, `comment`, `path`). Respeta solo las preferencias, los canales de la agencia y el opt-in, y no
avisa a personas inactivas ni con la invitación pendiente. En un disparador usá `private.enqueue_notification_safe(...)` (igual, pero nunca lanza).
## Desplegar `webhook-dispatch` (eventos a «Growthfy Watch»)

> Solo documentación: **no** está desplegada ni programada. Hacerlo necesita el OK de quien administra producción.

La base deja cada evento en `private.webhook_event` (migración `20261207000100_webhooks.sql`; contrato para el receptor en `docs/WEBHOOKS.md`). La función
encola lo programado (`webhook_enqueue_due`: tareas y facturas vencidas, posteos no publicados), reclama hasta 6 lotes de 50 con `FOR UPDATE SKIP LOCKED`
(`webhook_claim`), hace el `POST` de cada uno (timeout 10 s, sin seguir redirecciones), marca el resultado (`webhook_mark`) y al final purga
(`webhook_purge`). Responde `{ enqueued, delivered, retried, dead }`. La lógica pura (headers, firma, tabla de reintentos, lote que no se corta y
que nunca devuelve la key) está en `webhook-dispatch/webhook.js` y se prueba con `npm test` (`tests/webhook.test.mjs`).

```bash
supabase secrets set --project-ref <ref> \
  WATCH_WEBHOOK_URL='<URL de la rutina webhook>' \
  WATCH_WEBHOOK_AUTH='<valor COMPLETO del header Authorization, tal cual lo da el panel>' \
  WEBHOOK_DISPATCH_SECRET=$(openssl rand -hex 32) \
  APP_URL=https://app.tu-dominio.com
supabase functions deploy webhook-dispatch --project-ref <ref> --use-api --no-verify-jwt   # la función valida WEBHOOK_DISPATCH_SECRET
```

| Secreto | Para qué | Si falta |
|---|---|---|
| `WATCH_WEBHOOK_URL` | la URL de la rutina (un solo receptor para todas las agencias) | responde `{ skipped: 'not_configured' }` y los eventos esperan |
| `CONNECTIONS_SECRET_KEY` | (el de `connections`) descifra la key de la rutina de cada **agente de IA** (20261214000100): sus avisos van a esa rutina | los avisos de agentes con rutina quedan reintentando (nunca caen a Growthfy Watch) |
| `WATCH_WEBHOOK_AUTH` | el header `Authorization` tal cual (la «sender key» del panel). Nunca se loguea ni se guarda en la base | igual que arriba |
| `WEBHOOK_DISPATCH_SECRET` | lo manda pg_cron en `Authorization: Bearer …` (también en Vault como `webhook_dispatch_secret`) | el cron recibe 401 |
| `APP_URL` | base de los links (`url` del evento = `APP_URL` + `#/tareas/<id>`); ya existe para `notify` | los eventos salen con `url: null` |
| `WATCH_WEBHOOK_HMAC_SECRET` | opcional: suma `X-Growthfy-Signature: t=<unix>,v1=<hex>` (`HMAC-SHA256(secreto, "<t>.<cuerpo>")`) para un receptor propio; Grok Bot lo ignora | sin firma |

**Rotar la key**: regenerarla en el panel de la rutina y volver a cargar `WATCH_WEBHOOK_AUTH` con `supabase secrets set` (sin redeploy). Mientras tanto
los 401 se reintentan hasta 6 veces (~1 h).

### Programarla (pg_cron + pg_net, cada minuto)

```sql
create extension if not exists pg_cron; create extension if not exists pg_net;
select vault.create_secret('<el mismo WEBHOOK_DISPATCH_SECRET>', 'webhook_dispatch_secret');
select cron.schedule('webhook-dispatch', '* * * * *', $$
  select net.http_post(
    url := 'https://<ref>.supabase.co/functions/v1/webhook-dispatch',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'webhook_dispatch_secret')),
    body := '{}'::jsonb
  ) $$);
```

### Probar en local (nunca contra el remoto ni con receptores públicos)

```bash
node scripts/webhook-receiver.mjs --port 8787 --auth "Bearer test-key"     # --hmac <secreto>, --fail=500|401|down
supabase functions serve webhook-dispatch --no-verify-jwt --env-file <.env local con WATCH_WEBHOOK_URL=http://host.docker.internal:8787/hook …>
curl -X POST http://127.0.0.1:54321/functions/v1/webhook-dispatch -H "Authorization: Bearer <WEBHOOK_DISPATCH_SECRET local>"
```

## Desplegar `calendar-events` (horas desde el calendario)

```bash
supabase functions deploy calendar-events --project-ref <ref> --use-api     # verify_jwt queda activo: solo personas con sesión
```

No necesita secretos propios (usa `SUPABASE_URL` y `SUPABASE_ANON_KEY`). `POST { from, to }` (hasta 42 días) con el JWT de la persona → `{ configured, events: [{ uid, title, date, start, end, minutes }] }`
o `{ error }` (400/401/502, en español).

Seguridad:
- La dirección iCal es una **llave** del calendario de la persona: se guarda en `member_calendar` con RLS de **solo la persona** (ni la dirección ni `equipo:manage` la leen).
  La función la lee **con la sesión de quien llama** (clave anónima + su JWT), nunca con la de servicio, así que no puede leer la de otra persona. No se devuelve ni se escribe en los logs.
- Para no servir de puente a la red interna (SSRF), `checkIcsUrl` (`ics.js`) solo acepta `https` (o `webcal`) a nombres públicos: sin IPs, `localhost`, `.local`/`.internal`/`.lan`,
  usuario/contraseña ni otro puerto; cada redirección se vuelve a validar (hasta 3). Tope de 5 MB y 10 s por descarga.
- El parser (`ics.js`) es puro y está probado con Node (`tests/ics.test.mjs`): eventos con hora, `TZID` (IANA y nombres de Windows de Outlook), repeticiones diarias y semanales
  (`INTERVAL`, `COUNT`, `UNTIL`, `BYDAY`), `EXDATE` y `RECURRENCE-ID`. Ignora eventos de todo el día y cancelados; lo que no entiende (repeticiones mensuales) queda con su primera fecha.
- Dónde encuentra cada persona su dirección: Google Calendar → Configuración → (su calendario) → Integrar el calendario → «Dirección secreta en formato iCal»;
  Outlook → Configuración → Calendario → Calendarios compartidos → Publicar un calendario → vínculo ICS. Si la comparte por error, la regenera desde su calendario.

## Desplegar `arca` (factura electrónica)

Emite comprobantes en ARCA (WSAA + WSFEv1 para A, B y C; WSFEXv1 para la Factura E de exportación de servicios), guarda certificados cifrados y hace la nota de crédito al anular. Detalle en [docs/ARCA.md](../../docs/ARCA.md).

```bash
supabase secrets set ARCA_SECRET_KEY=$(openssl rand -base64 32) --project-ref <ref>   # clave AES-256 para cifrar certificados y tickets
supabase functions deploy arca --project-ref <ref> --use-api                           # verify_jwt queda activo (la llama la persona)
```

- `ARCA_SECRET_KEY` no se guarda en la base ni en el repo. Si se pierde o se cambia, los certificados guardados ya no se pueden leer: cada agencia
  tiene que volver a cargarlos (o generar otro CSR).
- `POST { action, … }` con el JWT de la persona: `test`, `csr`, `save_certificate`, `clear_credentials` (con `agencia:manage` o `facturacion:manage`)
  y `emit`, `credit_note` (con `facturacion:manage`). Quién llama sale de `current_context` con su sesión; después todo pasa por `arca_service` con la
  clave de servicio, que valida de nuevo la agencia. Un rechazo de ARCA vuelve como `{ doc }` con `status: 'rejected'` y el detalle (no es un error HTTP).
- Importa `node-forge@1.3.1` por esm.sh (firma CMS del TRA, CSR y lectura del certificado). Los endpoints de ARCA están en `arca.js` (`ENDPOINTS`).
- **Homologación**: elegir «Homologación» en la configuración del emisor, descargar el CSR, pedir el certificado en WSASS (autoservicio de
  homologación, con clave fiscal), asociarle `wsfe` (y `wsfex` para la Factura E), subirlo y «Probar conexión». Los CAE de homologación no tienen
  validez fiscal.
- **Producción**: cambiar el ambiente (borra el certificado de prueba), generar otro CSR, pedir el certificado en «Administración de Certificados
  Digitales», asociar `wsfe` en «Administrador de Relaciones de Clave Fiscal» y dar de alta en ARCA un punto de venta «Factura electrónica - Web
  Services» (es el que se carga en Growthfy).
- **Factura E (exportación)**: aplicar la migración `20261206000100_factura_e.sql`, asociar al mismo certificado el servicio `wsfex` (además de
  `wsfe`) y dar de alta en ARCA otro punto de venta, del tipo «Comprobantes de Exportación - Web Services», que se carga en Growthfy como «Punto de
  venta de exportación» (Facturación → Entidades → ARCA). Con ese dato cargado, «Probar conexión» prueba también WSFEX. Cada servicio tiene su
  ticket de WSAA. Nada de WSFEX se probó todavía con un certificado real (docs/ARCA.md → «Pendiente para producción»).
- Pruebas: `node --test tests/arca.test.mjs tests/billing.test.mjs` (armado de la solicitud, XML, respuestas, reintento, QR, cifrado y la demo
  emitiendo), `supabase/tests/34_arca.test.sql` y `supabase/tests/48_factura_e.test.sql`.

## Desplegar `connections` (conexiones con servicios externos)

Guarda cifrado el token de cada conexión y prueba el servidor MCP. Contrato en [docs/DATA-MODEL.md](../../docs/DATA-MODEL.md) → «Conexiones».

```bash
supabase secrets set CONNECTIONS_SECRET_KEY=$(openssl rand -base64 32) --project-ref <ref>   # clave AES-256 para cifrar los tokens
supabase functions deploy connections --project-ref <ref> --use-api                          # verify_jwt queda activo (la llama la persona)
```

- `CONNECTIONS_SECRET_KEY` no se guarda en la base ni en el repo. Si se pierde o se cambia, los tokens guardados ya no se pueden leer: hay que volver a cargarlos en cada conexión.
- `POST { action, connection_id, … }` con el JWT de la persona (`agencia:manage`): `set_secret { token }` y `test`. Quién llama sale de `current_context`; después todo pasa por `connection_service` con la clave de servicio, que valida de nuevo la agencia.
- La prueba solo sale a servidores públicos por https: se rechazan nombres locales e IPs privadas (también si el nombre resuelve a una), no se siguen redirecciones y hay tope de 12 s y 1 MB.
- El token no se escribe en los logs ni vuelve en ninguna respuesta.
- Pruebas: `node --test tests/connections.test.mjs` y `supabase/tests/39_connections.test.sql`.

## `mcp` con herramientas externas (el asistente como cliente MCP)

Para que el servidor MCP ofrezca las herramientas de las conexiones que la agencia habilitó para el asistente, la función `mcp` necesita el mismo secreto que `connections` (los secretos de Supabase son del proyecto: alcanza con haberlo creado una vez) y hay que volver a desplegarla:

```bash
supabase functions deploy mcp --project-ref <ref> --use-api --no-verify-jwt
```

- Usa `SUPABASE_SERVICE_ROLE_KEY` solo para `assistant_external_begin` / `assistant_external_end` (que validan el token de la persona y auditan) y `CONNECTIONS_SECRET_KEY` para descifrar el token de la conexión. Sin alguno de los dos, ofrece solo las herramientas propias.
- `connections.js`, `mcp-client.js` y `crypto.js` son copias idénticas de las de `js/data/` y de la función `connections` (lo verifica `tests/assistant-external.test.mjs`).
- Pruebas: `node --test tests/assistant-external.test.mjs tests/mcp.test.mjs` y `supabase/tests/40_assistant_external.test.sql`.

## Search Console, Google Analytics 4 y Google Ads (`connections` + `connections-hook`)

Hace falta un proyecto de Google Cloud de la plataforma (uno solo para todas las agencias):

1. En Google Cloud Console: crear un proyecto, habilitar **Google Search Console API**, **Google Analytics Admin API** y **Google Analytics Data API**, y configurar la pantalla de consentimiento de OAuth con los scopes `https://www.googleapis.com/auth/webmasters.readonly` y `https://www.googleapis.com/auth/analytics.readonly` (además de `openid` y `email`). Para Google Ads, habilitar además **Google Ads API** y sumar el scope `https://www.googleapis.com/auth/adwords`. Todos los servicios usan el mismo cliente de OAuth; cada conexión pide solo el permiso de su servicio.
2. Crear una credencial **ID de cliente de OAuth** de tipo «Aplicación web» con este URI de redirección autorizado: `https://<ref>.supabase.co/functions/v1/connections-hook`.
3. Cargar los secretos y desplegar:

```bash
supabase secrets set GOOGLE_OAUTH_CLIENT_ID=<id> GOOGLE_OAUTH_CLIENT_SECRET=<secreto> --project-ref <ref>
supabase secrets set APP_URLS=https://<dominio-de-la-app> --project-ref <ref>            # orígenes a los que se puede volver después de Google, separados por coma
supabase secrets set CONNECTIONS_SYNC_SECRET=$(openssl rand -hex 32) --project-ref <ref>  # para la sincronización diaria
supabase functions deploy connections --project-ref <ref> --use-api
supabase functions deploy connections-hook --project-ref <ref> --use-api --no-verify-jwt   # la llama Google (GET) y pg_cron (POST con el secreto)
```

- **Google Ads**: no lleva developer token (Google lo retiró en septiembre de 2026). Al habilitar la API el proyecto queda con acceso **Test**, que solo lee cuentas de prueba; para cuentas reales hay que pedir el acceso **Explorer** (revisión automática; 2.880 operaciones por día) o **Basic** (15.000 por día, pide verificar la marca) en la página «Google Ads API» de Cloud Console. Cada sincronización a pedido gasta 13 operaciones por cuenta asignada; la diaria, 3. La versión de la API es `v26` (Google la retira en noviembre de 2027): para pasar a otra, `supabase secrets set GOOGLE_ADS_API_VERSION=v27` y volver a desplegar.
- `connections-hook` usa también `CONNECTIONS_SECRET_KEY` (el mismo de `connections`) para cifrar el refresh token.
- **Modo «Prueba» de Google**: mientras la pantalla de consentimiento no esté publicada, solo pueden conectar las cuentas cargadas como usuarios de prueba y Google vence el acceso a los 7 días (hay que «Volver a conectar»). Para uso real hay que publicarla y pasar la verificación de Google por el scope sensible.
- El acceso es de solo lectura en Search Console y Analytics. En Google Ads el único permiso que existe (`adwords`) también deja escribir; las funciones solo hacen consultas. El refresh token se guarda cifrado y nunca vuelve al navegador; el access token dura una hora y no se guarda.

Sincronización diaria (pg_cron + pg_net; las 9:00 UTC son las 6:00 en Argentina), con el mismo secreto guardado en Vault:

```sql
create extension if not exists pg_cron; create extension if not exists pg_net;
select vault.create_secret('<el valor de CONNECTIONS_SYNC_SECRET>', 'connections_sync_secret');
select cron.schedule('connections-sync', '0 9 * * *', $$
  select net.http_post(
    url := 'https://<ref>.supabase.co/functions/v1/connections-hook',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'connections_sync_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 120000);
$$);
```

### Meta Ads

Hace falta una app de la plataforma en [Meta for Developers](https://developers.facebook.com/apps) (una sola para todas las agencias):

1. Crear la app, sumarle el producto **Facebook Login** y el de **Marketing API**, y cargar en Facebook Login este URI de redirección de OAuth válido: `https://<ref>.supabase.co/functions/v1/connections-hook`.
2. Cargar los secretos y volver a desplegar las dos funciones:

```bash
supabase secrets set META_APP_ID=<id de la app> META_APP_SECRET=<secreto de la app> --project-ref <ref>
supabase functions deploy connections --project-ref <ref> --use-api
supabase functions deploy connections-hook --project-ref <ref> --use-api --no-verify-jwt
```

- **Quién puede conectar**: con la app en desarrollo (acceso estándar a `ads_read`) solo conectan las personas con un rol en la app, y la Marketing API queda con un tope de consultas bajo, pensado para pruebas. Para que conecte cualquier agencia hay que pedir **acceso avanzado a `ads_read`** (revisión de la app) y pasar la **verificación del negocio**.
- **El acceso vence**: Meta entrega accesos de unos 60 días y no tiene refresh token. La sincronización diaria intenta cambiarlo por uno nuevo cuando faltan 30 días o menos; si Meta no lo renueva, la conexión muestra el aviso y hay que «Volver a conectar». Por eso conviene tener programada la sincronización diaria.
- La versión de la Graph API es `v27.0`; para pasar a otra, `supabase secrets set META_API_VERSION=v28.0` y volver a desplegar.
- `APP_URLS`, `CONNECTIONS_SECRET_KEY` y `CONNECTIONS_SYNC_SECRET` son los mismos de arriba. El servidor puede tener solo Google, solo Meta o los dos.

- Pruebas: `node --test tests/meta-ads.test.mjs` y `supabase/tests/46_meta_ads.test.sql`; `node --test tests/search-console.test.mjs tests/ga4.test.mjs tests/google-ads.test.mjs`, `supabase/tests/43_search_console.test.sql`, `44_ga4.test.sql` y `45_google_ads.test.sql`.

#### Publicación en Facebook e Instagram

Las métricas usan `ads_read`. Para habilitar la publicación orgánica, desplegar `connections` y `meta-publish` con verificación de sesión y `connections-hook` con la configuración del callback de arriba. Establecer `META_ENABLE_PUBLISH=true` y mantener `META_ENABLE_CAMPAIGNS=false` para impedir crear campañas pagas. Para suspender la publicación, cambiar `META_ENABLE_PUBLISH` a `false`. El historial y la conciliación permanecen disponibles.

En **Conexiones → Meta Ads → Volver a conectar**, usar la misma cuenta de Facebook y autorizar las páginas y las cuentas profesionales de Instagram vinculadas. Los permisos anteriores no se amplían al cambiar la configuración de Growthfy. Verificar en **Contenidos → Publicar en Meta** que se ofrezcan los destinos esperados antes de elegir uno. Consultar la lista no publica nada.

El servidor verifica los permisos y las tareas de página al listar y al enviar. La cuenta elegida debe pertenecer a la página autorizada. Para las cuentas ajenas al equipo de la app, comprobar en Meta que se hayan aprobado los permisos de publicación. Ver las referencias de [Facebook](https://developers.facebook.com/docs/graph-api/reference/page/feed/) e [Instagram con Facebook Login](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/content-publishing/).

Las pruebas de `node supabase/tests/local/meta-publish-e2e.mjs` usan una API de Meta simulada y PostgreSQL local.
