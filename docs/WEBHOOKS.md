# Webhooks salientes → «Growthfy Watch»

Growthfy manda un `POST` JSON a **un solo receptor** (la rutina webhook «Growthfy Watch») cada vez que pasa algo relevante en cualquier agencia.
Es el contrato para quien recibe: qué eventos salen, con qué datos, cómo se autentican, cuándo se reintentan y cómo descartar duplicados.

Implementación: `supabase/migrations/20261207000100_webhooks.sql` (outbox y disparadores), `supabase/functions/webhook-dispatch/` (envío),
`scripts/webhook-receiver.mjs` (receptor local de prueba). Despliegue: `supabase/functions/README.md` → «Desplegar `webhook-dispatch`».

## Cómo funciona
1. Un disparador de la base deja el evento en la outbox `private.webhook_event`, **en la misma transacción** que el cambio. Si encolar falla,
   la escritura sigue igual (`private.webhook_emit_safe` lo captura y deja un `WARNING`): un webhook nunca rompe una escritura.
2. pg_cron llama a la Edge Function `webhook-dispatch` **cada minuto**: encola lo programado (vencidas, posteos no publicados), reclama lotes,
   hace el `POST` de cada evento y marca el resultado. Demora: hasta ~1 minuto.
3. Entrega **al menos una vez y sin orden garantizado** (en general, por `occurred_at`). El `id` del evento es estable entre reintentos.

## Eventos
| `event_type` | Cuándo |
|---|---|
| `task.created` | Se crea una tarea. **No** sale para los datos de ejemplo (`load_sample_data`) ni para filas importadas (se mira `sample_record` / `import_row` al confirmar la transacción). Sí sale para `create_task` del asistente. |
| `task.updated` | Cambia el responsable (`assigned_to`), el estado (`status`) o el vencimiento (`end_date`). Cambiar título, prioridad, orden o descripción no avisa. |
| `task.overdue` | `end_date` < hoy (zona horaria de la agencia) y `status` ≠ `done`. **Una sola vez por tarea**, aunque después cambie la fecha y vuelva a vencer. |
| `content.status_changed` | Una pieza pasa a `client_review` («Esperando al cliente»), `changes_requested` («Cambios pedidos») o `approved` («Aprobado»), salvo `scheduled → approved`. |
| `content.scheduled` | Una pieza pasa a `scheduled`. |
| `content.rescheduled` | Cambia `publish_on`/`publish_time` de una pieza que **sigue** programada (con `previous_publish_at`). Desde la migración 20261208000100; antes salía como `content.scheduled` (ver «Compatibilidad»). |
| `content.unscheduled` | `scheduled → approved` (`reason: "unscheduled"`) o se borra una pieza programada (`reason: "deleted"`, `status: null`). |
| `content.publish_missed` | Sigue `scheduled` 1 h después de su horario (sin hora: 23:59 en la zona de la agencia). Una vez por horario. |
| `post.published` | Una pieza pasa a `published` (con `published_url` si está cargado). |
| `invoice.overdue` | Factura `issued`, con saldo y `due_date` < hoy. Una vez por factura. No avisa las de ejemplo ni las importadas que ya venían vencidas. |
| `system.error` | `app_log` con `level = 'error'`; un aviso de `notify` que queda `failed`; un comprobante de ARCA en `error`; una conexión cuyo `last_sync_ok` o `last_check_ok` pasa a `false`. **Agrupado**: uno cada 10 minutos por origen, `source` y agencia, con `detail.count`. |

Lo que ya estaba vencido el día que se aplicó la migración (tareas, facturas, posteos) no se avisa: la migración lo anota como ya avisado.

## Payload (v1)
```json
{
  "id": "0b6c1c9e-…",
  "version": 1,
  "event_type": "task.updated",
  "occurred_at": "2026-11-13T14:05:12.345Z",
  "tenant":      { "id": "…", "name": "Agencia X" },
  "client":      { "id": "…", "name": "Marca Y" },
  "entity":      { "type": "task", "id": "…", "name": "Grilla diciembre" },
  "entity_id":   "…",
  "status":      "in_progress",
  "responsible": { "id": "…", "name": "Ana" },
  "actor":       { "id": "…", "name": "Juan" },
  "dates":       { "start_date": "2026-11-10", "due_date": "2026-11-22" },
  "url":         "https://app…/#/tareas/0b6c1c9e-…",
  "detail":      { "changes": { "status": { "from": "pending", "to": "in_progress" } } }
}
```
- `client`, `responsible` y `actor` pueden ser `null` (`actor` es `null` si lo hizo el cron o un servicio). En `dates` solo van las fechas que existen.
- `url` abre esa entidad en Growthfy (la persona tiene que tener sesión y permiso; si no, la app avisa).

| Evento | `entity` | `responsible` | `dates` | `url` | `detail` |
|---|---|---|---|---|---|
| `task.*` | `task`, título | asignada | `start_date`, `due_date`, `done_at` | `#/tareas/<id>` | `task.updated`: `changes` con `from`/`to` de `status`, `due_date` y `assigned_to` (`{id, name}`); `task.overdue`: `days_overdue` |
| `content.*`, `post.published` | `content`, título | asignada | `publish_at`, `previous_publish_at`, `approved_at`, `published_at` (ISO UTC) | `#/contenidos/<id>` | `channel`, `format`, `calendar_status`, `status_label`; si cambió el estado `changes.status` con `from`, `to`, `from_label`, `to_label`; `reason`; `published_url` |
| `invoice.overdue` | `invoice`, «Factura <número>» | responsable del cliente | `issue_date`, `due_date` | `#/facturacion/<id>` | `number`, `days_overdue`. **Sin montos** |
| `system.error` | `app_log` / `notify_outbox` / `arca_document` / `connection`, nombre = origen | `null` | — | `#/dev`; ARCA → `#/facturacion/<factura>`; conexión → `#/conexiones` | `origin` (`app_log`, `notify`, `arca`, `connection`), `source`, `count`; `page` (app_log), `kind`/`channel` (notify), `provider`/`kind`/`environment`/`invoice_id` (arca), `provider`/`check` (`sync` o `check`, conexión). **Sin el texto del error**: se lee en la consola |

### Contenidos: los mismos campos que `list_content_calendar` del MCP
Para que el bot cruce un aviso con la lectura del calendario sin traducir nombres (migración 20261208000100):

| `list_content_calendar` | payload |
|---|---|
| `id`, `title` | `entity_id`, `entity.name` |
| `client` `{ id, name }`, `responsible` `{ id, name }` | `client`, `responsible` |
| `status`, `status_label`, `calendar_status` | `status`, `detail.status_label`, `detail.calendar_status` |
| `channel`, `format` | `detail.channel`, `detail.format` |
| `publish_at`, `approved_at`, `published_at` | `dates.publish_at`, `dates.approved_at`, `dates.published_at` |
| `path` | `url` (= `APP_URL` + `path`) |

`calendar_status` ∈ `draft` (borrador: idea, en producción o revisión interna), `pending_approval` (por aprobar: esperando al cliente),
`approved`, `scheduled`, `published`, `rejected` (el cliente pidió cambios). En un `content.unscheduled` por borrado, `status`, `calendar_status` y
`status_label` son `null`. `published_at` es la fecha real de publicación (solo en piezas publicadas).

### Compatibilidad
Todo lo nuevo se **suma** al payload v1 (`version` sigue en 1). El único cambio de comportamiento: la reprogramación de una pieza programada ahora es
`content.rescheduled` y ya no `content.scheduled`. Los `content.scheduled` que estaban en la cola antes de aplicar la migración se entregan como estaban:
un `content.scheduled` con `dates.previous_publish_at` es una reprogramación del formato anterior y se trata igual que un `content.rescheduled`.

**Nunca sale**: descripciones de tareas, copys, notas, comentarios (`review_note` incluido), emails, teléfonos, montos, tokens ni mensajes de error
(`last_*_message`, `app_log.message`). Lo verifica `supabase/tests/49_webhooks.test.sql`.

## Headers y autenticación
| Header | Valor |
|---|---|
| `Content-Type` | `application/json` |
| `Authorization` | el **valor completo** de `WATCH_WEBHOOK_AUTH` (la sender key del panel de la rutina), sin tocarlo |
| `X-Growthfy-Event` | `event_type` |
| `X-Growthfy-Event-Id` | `id` del evento |
| `X-Growthfy-Signature` | solo si está `WATCH_WEBHOOK_HMAC_SECRET`: `t=<unix>,v1=<hex>`, con `hex = HMAC-SHA256(secreto, "<t>.<cuerpo>")`. Grok Bot lo ignora; queda para un receptor propio |

La key nunca se loguea, nunca se guarda en la base (`last_error` dice «Autorización rechazada (401)») y nunca va en la respuesta de la función.
**Rotar**: regenerarla en el panel de la rutina y cargarla en `WATCH_WEBHOOK_AUTH` (`supabase secrets set`), sin redeploy.

## Reintentos
| Respuesta | Qué pasa |
|---|---|
| 2xx | `delivered` |
| 408, 429, 5xx, timeout (10 s), error de red | backoff `min(2^intentos, 60)` minutos + hasta 10 % al azar, hasta **20 intentos**; después `dead` |
| 401, 403 | igual, con tope de **6 intentos** (~1 h): cubre una rotación de key y una key mal cargada se nota rápido |
| otros 4xx (y 3xx: no se siguen redirecciones) | **3 intentos** y `dead` |

- Si los 3 primeros envíos de una corrida fallan por red, la corrida corta: el resto vuelve con backoff. Los eventos se acumulan y no se pierden;
  cuando el receptor vuelve se drenan, más viejos primero.
- Sin `WATCH_WEBHOOK_URL` o sin `WATCH_WEBHOOK_AUTH` la función responde `{ "skipped": "not_configured" }` y los eventos esperan.
- Retención: `delivered` 14 días, `dead` 30 días (y lo que nunca se pudo enviar, 30 días). Los fallos del envío quedan en la fila, nunca en `app_log`
  (no hay bucle de `system.error`).

## Duplicados
Puede llegar el mismo evento más de una vez (un envío que llegó pero cuya respuesta se perdió, dos corridas superpuestas al vencer un bloqueo).
Descartá por `id` (o `X-Growthfy-Event-Id`). Un `system.error` agrupado mantiene su `id`; si se repite antes de enviarse, solo sube `detail.count`.

## Silenciar una carga masiva
Una función de la base que cargue datos en masa puede hacer `set_config('growthfy.webhooks_mute', 'on', true)`: en esa transacción no se encola
nada. Hoy no lo usa nadie (los datos de ejemplo y las importaciones se filtran por su registro de origen).

## Probar en local
```bash
node scripts/webhook-receiver.mjs --port 8787 --auth "Bearer test-key"            # imita a la rutina: 401 si Authorization no coincide
node scripts/webhook-receiver.mjs --port 8787 --auth "Bearer test-key" --fail=down  # receptor caído (también --fail=500 / --fail=401, --hmac <secreto>)
```
De punta a punta sin Docker (Postgres embebido + migraciones + la lógica de la función + este receptor, con COMMIT reales):
`node supabase/tests/local/webhook-e2e.mjs`. Nunca usar receptores públicos (webhook.site y similares): los payloads llevan nombres reales.
