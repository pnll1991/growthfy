# Supabase de Growthfy

Base multi-agencia de Growthfy (Postgres + RLS + RPC atómicas). Implementa **exactamente** `docs/DATA-MODEL.md` (el contrato con la demo y los
módulos) y las reglas de `js/rbac.js`, `js/data/agency.js` y `js/data/alerts.js`. Arquitectura y lecciones: `docs/RESEARCH.md` §5.

## Migraciones

| Archivo | Qué hace | Vuelta atrás |
|---|---|---|
| `migrations/20261104000100_baseline.sql` | Todas las tablas del contrato (con CHECK de cada enum, índices y FKs), catálogo `rbac_permission`, esquema `private` con los ayudantes de RLS/RBAC (`current_member()`, `current_tenant()`, `has_perm(code)`, `effective_perms`), vista `member_public`, disparadores (FK del mismo tenant `private.same_tenant`, snapshots de tarifas en `time_entry`, totales de factura desde las líneas, cobrado/estado desde los cobros, `task.client_id` desde el proyecto, onboarding al crear un cliente, primer `project_fee` de un retainer, reglas de dueño/rol/equipo, horas y gastos facturados inmutables) y RLS en todas las tablas | `rollback/20261104000100_baseline_drop.sql` (**borra todo**) |
| `migrations/20261104000200_rpc.sql` | `create_agency`, `effective_permissions`, `current_context`, `issue_invoice`, `void_invoice`, `invoice_from_period`, `record_payment`, `delete_payment`, `apply_fee_adjustment`, `retainer_periods`, `set_alert_state` | `rollback/20261104000200_rpc_drop.sql` |
| `migrations/20261104000300_metrics.sql` | `agency_metrics(p_month)` (Inicio) | `rollback/20261104000300_metrics_drop.sql` |
| `migrations/20261104000400_alerts.sql` | `current_alerts()` (campana) | `rollback/20261104000400_alerts_drop.sql` |
| `migrations/20261104000600_cost_privacy.sql` | `time_entry.cost_rate_cents`/`bill_rate_cents` sin SELECT para authenticated (privilegios de columna; `select('*')` falla, pedir columnas) y `project_usage` | `rollback/20261104000600_cost_privacy_drop.sql` |
| `migrations/20261104000500_dev_console.sql` | Consola de desarrollo: `app_developer`, `bug_report`, `app_log`, `is_app_developer`, `submit_bug_report`, `log_client_event`, `dev_update_bug_report`, `dev_clear_logs` | `rollback/20261104000500_dev_console_drop.sql` |
| `migrations/20261105000100_phase2_schema.sql` | **Fase 2.** Catálogo de permisos renumerado al orden de `CATALOG` (+ `crm:*`, `contenidos:*`, `capacidad:manage`), roles con preset que suman lo nuevo de su preset (sin quitar nada), `create_agency` con los `PRESETS` nuevos; tablas `deal`, `proposal`, `proposal_item`, `content_item`, `content_comment`, `share_link`, `kpi_snapshot`, `allocation` (+ `private.proposal_counter`, `private.portal_action`); `activity` con `deal_id` (al menos uno de los dos); disparadores (probabilidad por etapa, `won_at`/`lost_at`, `last_activity_at`, número de propuesta sin repetidos, totales desde los ítems, estado solo por RPC, aprobada → revisión interna al editar texto/link, token generado por la base, semana desde un lunes) y RLS | `rollback/20261105000100_phase2_schema_drop.sql` (**borra los datos de Fase 2**) |
| `migrations/20261105000200_phase2_rpc.sql` | `move_deal`, `win_deal`, `send_proposal`, `accept_proposal` (conversión), `reject_proposal`, `duplicate_proposal`, `set_content_status`, `create_share_link`, `revoke_share_link` | `rollback/20261105000200_phase2_rpc_drop.sql` |
| `migrations/20261105000300_retainer_counts.sql` | Regla de MRR `agency.retainerCounts` (cancelados/terminados cuentan en los meses que corrieron; pausados solo antes del mes actual) en `private.mrr` y `private.revenue_for` (la usan `agency_metrics` y `agency_reports`); `private.mrr_by_client` | `rollback/20261105000300_retainer_counts_drop.sql` (vuelve a la regla de Fase 1) |
| `migrations/20261105000400_reports.sql` | `agency_reports(p_from, p_to)` (Reportes) | `rollback/20261105000400_reports_drop.sql` |
| `migrations/20261105000500_alerts_phase2.sql` | `current_alerts()` con las reglas de Fase 2 | `rollback/20261105000500_alerts_phase2_drop.sql` (vuelve a la versión de Fase 1) |
| `migrations/20261105000600_portal.sql` | `portal_get` / `portal_act`: las **únicas** funciones con EXECUTE para `anon` | `rollback/20261105000600_portal_drop.sql` |
| `migrations/20261106000100_strategy.sql` | **Fase 3a.** `client_strategy` (una por cliente) y `strategy_revision` (últimas 50), validación de `strategyError` (+ canales/formatos válidos), versión e historial por disparador, `save_strategy`, `set_strategy_status`, `restore_strategy`; RLS: ver con `clientes:view` o `contenidos:view`, editar con `clientes:manage` o `contenidos:manage` | `rollback/20261106000100_strategy_drop.sql` (**borra las estrategias**) |
| `migrations/20261106000200_portal_strategy.sql` | `strategy` en `portal_get` (kind portal) y `strategy_approve` / `strategy_comment` en `portal_act`; vuelve a dejar los GRANT de anon (va última) | `rollback/20261106000200_portal_strategy_drop.sql` |
| `migrations/20261107000100_ux_reports.sql` | **Auditoría UX, tanda 1.** `agency_metrics` con `in_progress`, `elapsed_pct`, `revenue/margin_to_date`, `as_of` y por cobrar / vencido a esa fecha (`private.profit_to_date`); `agency_reports` con lo mismo por mes y pipeline mensual / puntual (`open_/weighted_/won_` × `monthly`/`one_off`; los cerrados cuentan aunque estén archivados); personas con invitación pendiente fuera de la capacidad | `rollback/20261107000100_ux_reports_drop.sql` |
| `migrations/20261107000200_ux_proposals.sql` | `proposal.reject_reason_code`; `reject_proposal(id, motivo, código = null, acción = 'negotiation')` que lleva la oportunidad a Negociación o Perdida (si no tiene otra propuesta vigente); `project_guard` sin revalidar ajuste / rollover / tarifa al cambiar solo el estado; `current_alerts`: `fee_adjust_due` no avisa si el ajuste ya está en `project_fee`, y `timesheet_missing` / `overallocated` ignoran invitaciones pendientes | `rollback/20261107000200_ux_proposals_drop.sql` |
| `migrations/20261107000300_kpi_checks.sql` | `kpi_snapshot`: `clicks ≤ impressions` y `conversions ≤ clicks` (cuando ambos están cargados) | `rollback/20261107000300_kpi_checks_drop.sql` |
| `migrations/20261108000100_portal_docs.sql` | **Tanda 3.** `tenant_settings`: contacto, WhatsApp, sitio, instrucciones y link de pago, pie de documentos (CHECK); `portal_get` con la agencia completa, facturas con líneas e IVA y la propuesta con quién aceptó; `portal_act` `proposal_changes`; `proposal.changes_requested_at`; alertas `proposal_accepted` / `proposal_changes`. Va última: deja los GRANT de anon | `rollback/20261108000100_portal_docs_drop.sql` |
| `migrations/20261109000100_proposal_versions.sql` | `proposal.duplicated_from` / `superseded_at`; `duplicate_proposal` vincula la copia; `send_proposal(id, p_supersede_original = false)`; el portal marca `superseded` y rechaza respuestas; las reemplazadas no avisan. Va última: deja los GRANT de anon | `rollback/20261109000100_proposal_versions_drop.sql` |
| `migrations/20261110000100_assistant.sql` | **Asistente con IA (MCP de solo lectura).** `assistant_token` (solo el hash SHA-256) y `ai_audit` (90 días, `purge_ai_audit()`), vista `assistant_token_public`; RPC `create_assistant_token`, `revoke_assistant_token`, `issue_assistant_session_token` (**solo `service_role`**), `assistant_tools`, `assistant_call` (anon + authenticated: el token es la credencial); esquema `assistant` con las 10 herramientas (SECURITY INVOKER) y las compuertas. Va última: deja los GRANT de anon | `rollback/20261110000100_assistant_drop.sql` (**borra tokens y auditoría**) |
| `migrations/20261111000100_oauth.sql` | **(Se saca en `20261124000100_drop_oauth.sql`.)** **OAuth 2.1 para clientes MCP** (Grok Bot, Claude, ChatGPT): `oauth_client`, `oauth_grant`, `oauth_code`, `oauth_refresh` (solo hashes; sin acceso desde el navegador), `assistant_token.kind = 'oauth'` + `grant_id` (access `gf_oat_…` 1 h, refresh `gf_ort_…` 30 d); RPC `oauth_register_client`, `oauth_client_info`, `oauth_approve`, `oauth_exchange_code`, `oauth_refresh`, `oauth_revoke`, `list_oauth_grants`, `revoke_oauth_grant`; `assistant.gate_begin` rechaza tokens de un grant revocado. Va última: deja los GRANT de anon | `rollback/20261111000100_oauth_drop.sql` |
| `migrations/20261112000100_assistant_write.sql` | **MCP con escritura.** `create_assistant_token(label, días, p_write)` (scopes `read`/`write`), catálogo = `catalog_read()` + `catalog_write()` (8 herramientas `create_*`, `update_client`, `log_hours`), validación de listas anidadas y 16 KB, `write_not_allowed`, 60 cambios/hora por token y errores legibles. Corren como la persona (RLS y permisos de la app) | `rollback/20261112000100_assistant_write_drop.sql` |
| `migrations/20261122000100_arca.sql` | **Factura electrónica de ARCA** (`docs/ARCA.md`). `arca_config` (por emisor: punto de venta, ambiente, proveedor; las columnas del certificado las escribe solo la Edge Function), `private.arca_credential` / `private.arca_ticket` (cifradas, sin acceso desde la API), `arca_document` (comprobantes pedidos: estado, número, CAE, QR, errores; solo lectura), `arca_service` (**solo `service_role`**) y el disparador `invoice_arca_guard` (CAE de ARCA inmutable; anular con CAE de producción exige nota de crédito) | `rollback/20261122000100_arca_drop.sql` (**borra configuración, certificados y registro de comprobantes**; el CAE copiado a cada factura queda) |
| `migrations/20261113000100_backoffice.sql` | **Backoffice del producto** (`admin.html`, ver `docs/BACKOFFICE.md`). `site_visit` (visitas anónimas, sin IP) y `tenant_note` (nota interna por agencia); `track_visit` (anon: registra una visita, nunca falla, con límites); `bo_overview`, `bo_agencies`, `bo_agency`, `bo_set_note`, `bo_users`, `bo_traffic`, `bo_admins`, `bo_add_admin`, `bo_remove_admin` (solo `app_developer`, validado adentro) | `rollback/20261113000100_backoffice_drop.sql` (**borra visitas y notas**) |
| `migrations/20261116000100_notifications.sql` | **Notificaciones fuera de la app** (email y WhatsApp). `notify_settings` (canales y horarios por agencia), `notify_pref` (cada persona la suya; WhatsApp con opt-in fechado por la base), `notify_outbox` (cola con dedupe único; desde el navegador solo lo propio y sin `payload`); `private.enqueue_notification` (la puerta única, idempotente), `notify_enqueue_due` / `notify_claim` / `notify_mark` (solo `service_role`), `send_test_notification`; disparadores de respuestas del cliente en `content_comment`, `proposal`, `client_strategy` y `activity` (sin tocar el portal) | `rollback/20261116000100_notifications_drop.sql` (**borra preferencias y cola**) |
| `migrations/20261117000100_onboarding.sql` | **Alta según el tipo de agencia.** `tenant_settings.agency_profile` (normalizado por disparador), `create_agency(nombre, persona, p_profile = null)` (con perfil fija `enabled_modules` con `private.modules_for_profile`; reemplaza la versión de dos parámetros), `member_ui_pref` + `set_ui_pref` (preferencias de interfaz propias), `sample_record` + `load_sample_data` / `remove_sample_data(p_keep_used)` (datos de ejemplo) | `rollback/20261117000100_onboarding_drop.sql` (vuelve `create_agency` de dos parámetros; los datos de ejemplo quedan como datos comunes) |
| `migrations/20261118000100_import.sql` | **Importador de planillas.** `import_batch` (lote: tipo, archivo, quién, cantidades, deshecho) e `import_row` (qué creó; solo lo escriben las funciones), `invoice.external_number` (facturas históricas sin número interno; `invoice_number_when_issued` acepta número o número externo; disparador `invoice_external_guard`), `import_begin`, `import_rows`, `undo_import` (INVOKER) y los ayudantes `private.import_*` | `rollback/20261118000100_import_drop.sql` (la regla «emitida ⇒ número» vuelve como NOT VALID) |
| `migrations/20261119000100_timesheets.sql` | **Horas con menos fricción.** `tenant_settings.ask_hours_on_done`, `timesheet_lock_days` (0–60), `timesheet_approval`; `timesheet` (semana por persona: enviada / aprobada / rechazada con nota; solo por RPC) con `submit_timesheet`, `reopen_timesheet`, `review_timesheet` (DEFINER); disparador `c_time_entry_week_lock` (sin `horas:manage_all` no se tocan horas de una semana enviada, aprobada o cerrada; textos de `js/data/timesheets.js`); `member_calendar` (dirección iCal: **solo la persona** la ve) | `rollback/20261119000100_timesheets_drop.sql` (**borra semanas y direcciones**) |
| `migrations/20261119000200_task_comments.sql` | `task_comment` (hilo de una tarea: lo ve quien ve la tarea, edita quien lo escribió, borra quien lo escribió o `tareas:manage`; autor y menciones los fija la base); `current_alerts` pasa a ser `private.current_alerts_base()` (sin cambios) + `timesheet_review`, `timesheet_rejected` y `task_mention` | `rollback/20261119000200_task_comments_drop.sql` (**borra los comentarios**; vuelve `current_alerts` a la versión anterior) |
| `migrations/20261120000100_notify_hooks.sql` | **Avisos de menciones y semanas de horas.** Disparadores que encolan con `private.enqueue_notification_safe`: `z_task_comment_notify` (cada persona mencionada por primera vez que ve la tarea, nunca quien escribe) y `z_timesheet_notify` (enviada → quien aprueba, si la agencia exige aprobación; aprobada o devuelta → la persona, con la nota) | `rollback/20261120000100_notify_hooks_drop.sql` |
| `migrations/20261124000100_drop_oauth.sql` | **Sin OAuth.** Borra las tablas y RPC de OAuth, los tokens `kind oauth` y `assistant_token.grant_id`; `assistant.gate_begin` sin grants. El MCP queda solo con tokens `gf_pat_` / `gf_ses_`. |
| `migrations/20261207000100_webhooks.sql` | **Webhooks salientes a «Growthfy Watch»** (`docs/WEBHOOKS.md`). Outbox `private.webhook_event` (queued / delivered / dead, backoff, `dedupe_key` único) y `private.webhook_once` (lo que se avisa una sola vez); `private.webhook_emit` / `webhook_emit_safe` (payload v1 solo con ids, estados, fechas, nombres y la ruta; flag `growthfy.webhooks_mute`); disparadores en `task` (`task.created` diferido, que saltea datos de ejemplo e importados; `task.updated`), `content_item`, `app_log`, `notify_outbox`, `arca_document` y `connection`; RPC `webhook_enqueue_due`, `webhook_claim`, `webhook_mark`, `webhook_purge` (**solo `service_role`**); siembra lo ya vencido para que el primer envío no avise todo lo atrasado | `rollback/20261207000100_webhooks_drop.sql` (**borra la cola**) |
| `migrations/20261208000100_mcp_watch_reads.sql` | **Lecturas del MCP para «Growthfy Watch»** (`docs/DATA-MODEL.md` → «Lecturas para Growthfy Watch»). Herramientas de solo lectura `list_content_calendar`, `get_last_published` y `list_tasks`; `content_item.published_at` (lo fija un disparador; completa las ya publicadas); `private.content_calendar_status`; límite del MCP en `assistant.rate_check` (token de solo lectura 600/h, con escritura 120/h y 60 escrituras/h, agencia 10000/día; también en `assistant_external_begin`); webhook `content.rescheduled` y `detail.calendar_status` / `status_label` / `dates.published_at` en los de contenidos. Deja las versiones anteriores de `gate_begin`, `assistant_external_begin`, `webhook_emit` y `webhook_content_item` como `*_pre_watch` (sin acceso desde la API) | `rollback/20261208000100_mcp_watch_reads_drop.sql` (los `content.rescheduled` en cola pasan a `content.scheduled`; borra `published_at`) |
| `migrations/20261209000100_mcp_limits.sql` | **Límites del MCP más altos.** `assistant.rate_limits()`: 5000 llamadas por hora por token, tenga o no escritura (antes 600 el de solo lectura y 120 el de escritura), 1000 escrituras por hora (antes 60) y 50000 por día por agencia (antes 10000). El mensaje del tope de escrituras de `gate_begin` y `assistant_external_begin` sale de `rate_limits()` (reemplazadas en su lugar) | `rollback/20261209000100_mcp_limits_drop.sql` (vuelve a 600 / 120 / 60 / 10000; no borra nada) |
| `migrations/20261210000100_task_approved.sql` | **Columna «Aprobada» y webhook `task.approved`** (`docs/WEBHOOKS.md` → «`task.approved`», `docs/DATA-MODEL.md` → «Tareas aprobadas»). `task.status` suma `approved` (Pendiente → Aprobada → En curso → En revisión → Terminada); `task.approved_at` / `approved_by` los fija `c_task_approval` al entrar a `approved` (aprobar pide `tareas:manage`); `task.approved` sale una vez por transición (`z_task_approved_webhook`) y también al crear una tarea aprobada (`zz_task_approved_created_webhook`, diferido), con `dedupe_key` `task.approved:<id>:<approved_at>`; el payload lleva el brief (`detail.description`, **única excepción de privacidad**), prioridad, proyecto, quién aprobó y las piezas vinculadas; `list_tasks` del MCP acepta `status = approved`. Deja el catálogo anterior como `assistant.catalog_read_pre_approved` | `rollback/20261210000100_task_approved_drop.sql` (las tareas aprobadas vuelven a `pending` sin avisar; borra `approved_at` / `approved_by` y los `task.approved` de la cola) |
| `migrations/20261211000100_mcp_get_task.sql` | **Detalle de una tarea en el MCP** (`docs/DATA-MODEL.md` → «Detalle de una tarea»). Herramienta de solo lectura `get_task(task_id? \| title?, comments_limit?)`: brief completo (`description_text`, hasta 8000), personas (creó, aprobó, responsable), fechas, piezas vinculadas (sin copy) y comentarios recientes, con la RLS de siempre; `list_tasks` suma `created_by`, `created_at` y `description_excerpt_text` (200); `task.created` suma `detail.created_by` (sin la descripción). Deja `assistant.catalog_read` y `assistant.t_list_tasks` anteriores como `*_pre_get_task` | `rollback/20261211000100_mcp_get_task_drop.sql` (no borra datos) |
| `migrations/20261212000100_task_ai.sql` | **«Que la haga la IA»** (`docs/DATA-MODEL.md` → «La IA trabaja una tarea»). Tabla `task_ai_run` (un pedido por fila: `queued` → `working` → `done`/`failed` o `canceled`, con `requested_at` / `started_at` / `finished_at` para cronometrar; uno activo por tarea; solo lectura desde la API), RPC `request_task_ai` / `cancel_task_ai` (`tareas:manage`), webhooks `task.ai_requested` (con título, brief, prioridad, fechas y piezas: la misma excepción de privacidad que `task.approved`) y `task.ai_canceled`; MCP de escritura `request_task_ai`, `cancel_task_ai`, `set_task_ai_status`, `add_task_comment`; `get_task` suma `ai` y `list_tasks` `ai_status`. Deja `catalog_read`, `catalog_write`, `t_get_task` y `t_list_tasks` anteriores como `*_pre_task_ai` | `rollback/20261212000100_task_ai_drop.sql` (**borra el historial de pedidos**; los comentarios de la IA quedan) |
| `migrations/20261213000100_task_ai_brief.sql` | **«Que la haga la IA», ajustes.** `request_task_ai` cuenta título + descripción (20 caracteres entre los dos; antes, 20 de descripción); al arrancar la IA (`working`) la tarea pasa sola a «En curso» si estaba en «Pendiente» o «Aprobada» (`private.task_ai_start_task`); descripciones de `request_task_ai` y `set_task_ai_status` al día en el catálogo (deja el anterior como `catalog_write_pre_brief`) | `rollback/20261213000100_task_ai_brief_drop.sql` (no borra datos) |
| `migrations/20261214000100_ai_agents.sql` | **Agentes de IA como integrantes** (`docs/DATA-MODEL.md` → «Agentes de IA»). `member.kind` (`human`/`ai`) y `ai_owner_id`; identidad propia sin login; `create_ai_agent`, `update_ai_agent`, `list_ai_agents`, `create_ai_agent_token`, `revoke_ai_agent_tokens`, `ai_agent_service` (solo `service_role`) y `private.ai_agent_endpoint` (rutina de cada agente, key cifrada); `request_task_ai(p_task, p_agent, p_message)`; @agente en un comentario pide o manda `task.ai_message`; si la IA falla vuelve a «Pendiente»; alertas `task_ai_failed` / `task_ai_done`; `webhook_claim` con `dest` (la rutina del agente); los agentes fuera de invitaciones y avisos. Deja `current_alerts`, `t_get_task` y `catalog_write` anteriores como `*_pre_ai` / `*_pre_agents` | `rollback/20261214000100_ai_agents_drop.sql` (**borra los agentes, sus tokens y sus rutinas**) |
| `migrations/20261215000100_ai_teammates.sql` | **Grok como compañero.** Asignar la tarea a un agente se la da (`task.ai_requested`; sacársela, `task.ai_canceled`), @agente es siempre `task.ai_message`, el cronómetro (`task_ai_run`) lo llevan los cambios de estado del tablero; MCP `update_task` (mover / reasignar como una persona), `set_task_ai_status` como atajo, sin `request_task_ai` ni `cancel_task_ai` en el catálogo; `current_alerts` sin las alertas de la IA. Deja el catálogo anterior como `catalog_write_pre_teammates` | `rollback/20261215000100_ai_teammates_drop.sql` (no borra datos) |
| `migrations/20261216000100_realtime_tasks.sql` | **El panel de una tarea se actualiza solo.** `task_comment`, `task` y `task_ai_run` en la publicación `supabase_realtime` (respeta la RLS) y `REPLICA IDENTITY FULL` en `task_comment` / `task_ai_run` para filtrar por tarea; la app se suscribe mientras el panel está abierto (respaldo cada 10 s). Si la base no tiene la publicación, no hace nada | `rollback/20261216000100_realtime_tasks_drop.sql` |
| `migrations/20261217000100_ai_review.sql` | **Cerrar el circuito con la IA.** Alertas `task_ai_review` («terminó: revisala») y `ai_notice_failing` (no le llegan los avisos a una IA); `test_ai_agent` / `ai_agent_test_status` (probar avisos, evento `agent.test`, sin reintentos) | `rollback/20261217000100_ai_review_drop.sql` (borra las pruebas de la cola) |
| `migrations/20261218000100_no_money.sql` | **Acceso sin montos.** Permisos `proyectos:fees` (lo incluye `proyectos:manage`), `ia:manage` (IA de un rol con tus permisos o menos) y `conexiones:manage`; rol de fábrica `OPS` «Operaciones y contenido» (también en las agencias existentes); `project.fee_cents` / `hourly_rate_cents` sin `SELECT` para `authenticated` (`project_money`, `private.project_row`); `project_fee` con `proyectos:fees`; `retainer_periods` y `get_client_overview` sin fees; `member_public.bill_rate_cents` solo con finanzas o equipo | `rollback/20261218000100_no_money_drop.sql` (los roles OPS quedan como roles comunes) |
| `migrations/20261218000200_own_rates.sql` | **Tarifas propias tampoco.** `member` (con costos y tarifas) solo con `finanzas:view` o `equipo:manage`, ni la fila propia; `current_context` sin `cost_rate_cents` ni `bill_rate_cents` sin esos permisos | `rollback/20261218000200_own_rates_drop.sql` |
| `migrations/20261218000300_fee_alert.sql` | **«Toca ajustar el fee» solo para quien ve los fees.** `private.current_alerts_base`: `fee_adjust_due` pide `proyectos:fees` (antes le llegaba también al responsable del proyecto) | `rollback/20261218000300_fee_alert_drop.sql` |
| `migrations/20261218000400_reports_perm.sql` | **Reportes con permiso propio.** `reportes:view` (KPIs de marketing de los clientes); `kpi_snapshot` se lee con él; lo reciben los roles que veían clientes, menos OPS; `create_agency` con los presets nuevos | `rollback/20261218000400_reports_perm_drop.sql` |
| `migrations/20261219000100_client_delete.sql` | **Archivar y eliminar clientes** (`docs/DATA-MODEL.md` → «Archivar y eliminar clientes»). Archivar / restaurar pide además `agencia:manage` (`private.client_guard`); borrar va solo por `delete_client(id, nombre)` (dueño o dirección, nombre escrito, sin facturas, horas ni gastos; se lleva proyectos, tareas, contenidos y lo demás del cliente) con `client_delete_preview(id)` para los conteos; un `DELETE` directo sobre `client` desde la API falla; `undo_import` sigue borrando los clientes que creó | `rollback/20261219000100_client_delete_drop.sql` (vuelve al `DELETE` directo con `clientes:manage`) |

Las vueltas atrás van en orden inverso y se pueden repetir. Las migraciones se aplican una vez cada una (la CLI lleva la cuenta).

## Cómo aplicar

**Con la CLI** (recomendado):

```bash
supabase link --project-ref <ref>
supabase db push                      # aplica supabase/migrations/* en orden
supabase functions deploy invite-member --project-ref <ref> --use-api
supabase functions deploy arca --project-ref <ref> --use-api            # + el secreto ARCA_SECRET_KEY (ver functions/README.md)
```

**Con el SQL Editor**: pegar y ejecutar cada archivo de `migrations/` en orden (cada uno es una transacción: o entra entero o no entra nada).

Después, como `postgres` (SQL Editor), sumar a quienes ven la consola de desarrollo:

```sql
INSERT INTO public.app_developer (email) VALUES ('tu-email@ejemplo.com');
```

`private` **no** tiene que estar en *Settings → API → Exposed schemas* (queda solo `public`): así las funciones internas no se pueden llamar desde la API.

### Auth (Authentication → …)

- **URL Configuration**: *Site URL* = la dirección donde se publica la app; en *Redirect URLs* agregar esa dirección (y `http://127.0.0.1:<puerto>/` para
  desarrollo). La app manda `emailRedirectTo` / `redirectTo` = `location.origin + '/'` en el alta, la recuperación de contraseña y las invitaciones.
- **Email**: con *Confirm email* activado (recomendado), el alta muestra «Te mandamos un email para confirmar la cuenta» y la agencia se crea al
  primer ingreso (`create_agency` desde la pantalla de onboarding). Sin confirmación, se crea en el mismo paso.
- **SMTP**: el SMTP integrado de Supabase tiene un tope muy bajo de correos por hora; para uso real configurar uno propio (*Authentication → SMTP*).
  Las invitaciones de `invite-member` salen por ese SMTP.
- **Plantillas**: personalizar *Invite user*, *Confirm signup* y *Reset password* con la marca (el nombre de cada agencia sale de `tenant`, nunca hardcodeado).

## Modelo de seguridad

- **Agencia**: cada persona (`member`) tiene una sola cuenta de auth (`auth_user_id` único) y una agencia. `private.current_tenant()` sale de esa fila;
  toda política exige `tenant_id = private.current_tenant()`. Una persona desactivada (`active = false`) no ve nada.
- **Permisos**: `private.has_perm(code)` = rol + `grants` − `denies` (gana deny), comodines `módulo:*` y `*`, y `horas:view_all` incluye `horas:own`
  (salvo deny). Mismas reglas que `js/rbac.js` (`tests/rbac.test.mjs` verifica que el catálogo y los roles de fábrica no se desfasen).
- **FKs del mismo tenant**: `private.same_tenant('col:tabla', …)` en cada tabla; vale también para la service_role.
- **Costos**: `member` completo (con `cost_rate_cents`) solo con `finanzas:view` o `equipo:manage` (y la propia fila). El resto lee `member_public`.
- **Columnas que calcula la base** (lo que mande el navegador se ignora): totales y cobrado de `invoice`, `amount_cents` de `invoice_line`, snapshots
  de tarifas de `time_entry`, `task.client_id`, `expense.client_id` (si tiene proyecto), `status`/`number` de factura (solo por RPC).
- **RPC**: `SECURITY INVOKER` (aplican la RLS de quien llama) salvo `create_agency` (quien llama aún no tiene agencia), `retainer_periods`,
  `agency_metrics` y `current_alerts` (agregan datos de toda la agencia que quien llama puede no ver fila por fila) y la consola de desarrollo.
  Todas las DEFINER validan sesión, agencia y permiso adentro y fijan `search_path = ''`. Ninguna función tiene `EXECUTE` para `PUBLIC`; para `anon`, solo `portal_get`, `portal_act`, `assistant_tools`, `assistant_call` y las cinco `oauth_*` anónimas (`oauth_register_client`, `oauth_client_info`, `oauth_exchange_code`, `oauth_refresh`, `oauth_revoke`). En Fase 2 son DEFINER además
  `win_deal`, `accept_proposal`, `reject_proposal` (crean cliente/proyectos aunque quien llama no tenga esos permisos; validan `crm:manage` adentro) y `agency_reports`. Las del importador (`import_begin`, `import_rows`, `undo_import`) son INVOKER: importar pasa por la RLS de quien llama.
- **Portal (Fase 2)**: `portal_get`/`portal_act` son las únicas funciones con EXECUTE para `anon` (lo verifica `08_security_dev`). DEFINER con
  `search_path = ''`; el link se busca por token exacto; desconocido, malformado, revocado, vencido o de un cliente archivado → siempre el mismo
  error («Este link no existe o ya no está disponible.», `P0002`). `portal_get` suma `view_count`/`last_viewed_at` y pasa una propuesta `sent` a
  `viewed` (o a `expired` si pasó `valid_until`). `portal_act` limita a 30 acciones por hora por link (`private.portal_action`, fila del link
  bloqueada), valida el payload con los textos de `js/portal/model.js` (nombre ≤ 120, comentario/motivo ≤ 2000, email para aceptar) y solo toca la
  propuesta del link o piezas **visibles** del cliente del link. Cada campo de la respuesta está elegido: sin costos, tarifas, márgenes, horas
  por persona, notas ni datos de otros clientes (lo verifica `13_portal` recorriendo todas las claves).
- `growthfy.rpc` y `growthfy.today` son ajustes de sesión que solo se fijan desde SQL (PostgREST no los expone): el primero lo usan las RPC para
  cambiar estado/número de una factura; el segundo fija «hoy» en las pruebas.

### Matriz de permisos (roles de fábrica)

| Módulo | Dueño / Dirección (`OWNER`) | Account manager (`ACCOUNT`) | Especialista (`SPECIALIST`) | Administración y finanzas (`FINANCE`) | Solo lectura (`VIEWER`) |
|---|---|---|---|---|---|
| Clientes (contactos, accesos, onboarding, historial) | ver y editar | ver y editar | ver | ver | ver |
| Archivar, restaurar y eliminar clientes (`clientes:manage` + `agencia:manage`) | sí | — | — | — | — |
| Proyectos y retainers (fees, ajustes) | ver y editar | ver y editar | ver | ver | ver |
| Tareas | todas, editar | todas, editar | ve todas; mueve las suyas | solo las asignadas (mueve) | ve todas |
| Horas | todas, editar las de cualquiera | ve todas; carga las suyas | carga y edita las suyas | ve todas; carga las suyas; marca facturadas | — |
| Gastos | ver y editar | ver | — | ver y editar | — |
| Facturación y cobros | emitir, anular, cobrar | ver | — | emitir, anular, cobrar | — |
| Finanzas (MRR, márgenes, `agency_metrics`, costos/hora en `member`) | sí | — | — | sí | — |
| Equipo | invitar, roles, costos | ver (`member_public`) | ver | ver (y costos por finanzas) | ver |
| Agencia (datos fiscales, monedas, alertas, módulos, cotizaciones) | sí | — | — | carga cotizaciones | — |
| Comercial (`deal`, actividades de oportunidad, `proposal`, links de propuesta) | ver y gestionar | ver y gestionar | — | ver | ver |
| Contenidos (`content_item`, comentarios, links de contenidos) | ver y gestionar | ver y gestionar | ver y gestionar | solo las asignadas | ver |
| Capacidad (`allocation`) | planificar | planificar | ve (equipo:view) | ve | ve |
| KPIs (`kpi_snapshot`, con `clientes:*`) y links de portal (`clientes:manage`) | sí | sí | ver KPIs | ver KPIs | ver KPIs |
| Reportes (`agency_reports`, con `finanzas:view`) | sí | — | — | sí | — |

«Mueve las suyas»: sin `tareas:manage`, quien tiene la tarea asignada solo cambia `status`, `position` y `done_at`.
«Solo las asignadas» (contenidos): sin `contenidos:view`, la persona ve sus piezas asignadas; sin `contenidos:manage` solo edita `copy`/`asset_url` y las
mueve **a** `in_progress` o `internal_review` con `set_content_status`. Los tokens de `share_link` los lee solo quien gestiona ese tipo de link
(proposal → `crm:manage`, content → `contenidos:manage`, portal → `clientes:manage`): el token es la llave del cliente.

## Funciones (RPC)

| Función | Permiso | Notas |
|---|---|---|
| `create_agency(p_name, p_member_name, p_profile = null) → uuid` | autenticado sin agencia | tenant, `tenant_settings` (con perfil: `agency_profile` y `enabled_modules` según la regla de `js/data/onboarding.js`), 5 roles de fábrica, la persona dueña, el cliente interno y su proyecto «Gestión interna» |
| `effective_permissions() → text[]` | autenticado | en el orden del catálogo |
| `current_context() → jsonb` | autenticado | `{ member (con role_name), tenant, settings, permissions }`; sin agencia `member: null`; desactivada → error |
| `issue_invoice(p_invoice_id) → invoice` | `facturacion:manage` | número por agencia (fila contador bloqueada: sin repetidos ni huecos con emisiones simultáneas), fecha, vencimiento +15, cambio a moneda base |
| `void_invoice(p_invoice_id, p_reason) → invoice` | `facturacion:manage` | emitida sin cobros; libera el período, los gastos y las horas; el motivo va a `notes` |
| `invoice_from_period(p_project_id, p_period, p_include_expenses = false) → uuid` | `facturacion:manage` | borrador con la línea `fee` (fee vigente del mes); rechaza un período ya facturado en una factura no anulada |
| `record_payment(p_invoice_id, p_date, p_amount_cents, p_fx_rate, p_method, p_reference, p_note, p_idempotency_key) → payment` | `facturacion:manage` | idempotente (misma clave → mismo cobro, también entre dos sesiones a la vez); nunca más que el saldo |
| `delete_payment(p_payment_id)` | `facturacion:manage` | la factura vuelve a `issued` |
| `client_delete_preview(p_id) → jsonb` | `clientes:manage` + `agencia:manage` | DEFINER. Qué impide borrar al cliente (facturas, horas, gastos), qué se borra con él y qué queda sin cliente, en conteos |
| `delete_client(p_id, p_confirm_name) → jsonb` | `clientes:manage` + `agencia:manage` | DEFINER. Única forma de borrar un cliente: nombre escrito tal cual, sin facturas, horas ni gastos (si tiene, `23503`: se archiva); borra sus proyectos y lo que depende de él, todo o nada |
| `apply_fee_adjustment(p_project_id, p_effective_on, p_fee_cents, p_reason)` | `proyectos:manage` | fila en `project_fee` (día 1), `project.fee_cents` = fee vigente hoy, `next_adjust_on` += `adjust_every_months` |
| `retainer_periods(p_project_id, p_from, p_to) → setof jsonb` | `proyectos:view` | por mes: `period, fee_cents, included, rollover_in, available, used, remaining, burn_pct, elapsed_pct, pace, invoice_id` |
| `project_usage(p_from, p_to, p_project_ids = null) → setof jsonb` | `proyectos:view` o `tareas:view` | horas de todo el equipo por (proyecto, tarea, persona, mes, moneda); `labor_cents` solo con `finanzas:view` (DEFINER) |
| `agency_metrics(p_month) → jsonb` | `finanzas:view` | forma de DATA-MODEL «Forma de agency_metrics» |
| `current_alerts() → setof jsonb` | autenticado | reglas y textos de `js/data/alerts.js`, con `read_at`/`snoozed_until` de quien llama |
| `set_alert_state(p_event_key, p_read, p_snoozed_until)` | autenticado | upsert en `alert_state` de quien llama |
| `is_app_developer()`, `submit_bug_report(…)`, `log_client_event(…)`, `dev_update_bug_report(…)`, `dev_clear_logs(…)` | autenticado / desarrolladores | consola de desarrollo |
| `submit_timesheet(p_week) → timesheet` | `horas:own` | DEFINER. Envía la semana propia (lunes, ya empezada); una rechazada se reenvía y se limpia la revisión |
| `reopen_timesheet(p_week, p_member_id = null)` | la persona (su semana enviada o rechazada) o `horas:manage_all` | DEFINER. Borra la fila: la semana vuelve a estar abierta |
| `review_timesheet(p_id, p_approve, p_note = null) → timesheet` | `horas:manage_all` | DEFINER. Aprueba o rechaza (nota de 3 a 1000) una semana enviada |
| `move_deal(p_deal_id, p_stage, p_position, p_lost_reason = null) → deal` | `crm:manage` | probabilidad por defecto si no se tocó (ganada 100, perdida 0), `won_at`/`lost_at`; perder exige motivo; no mueve archivadas |
| `win_deal(p_deal_id, p_position, p_create_client) → { deal, client }` | `crm:manage` (+ `clientes:manage` si crea el cliente) | DEFINER. Ganada y, si se pide, cliente nuevo («Cliente nuevo desde una oportunidad»: CF, AR, onboarding, notas + aviso fiscal, contacto principal del deal); las actividades del deal completan `client_id` |
| `send_proposal(p_proposal_id) → share_link` | `crm:manage` | borrador → enviada (`valid_until` = hoy + 15 si falta), link `proposal` que vence con la propuesta (o el vigente); deal a `proposal` si estaba en lead/qualified |
| `accept_proposal(p_proposal_id, p_name, p_email) → { client_id, project_ids }` | `crm:manage` | DEFINER. Conversión (`private.convert_proposal`, la misma del portal): cliente nuevo si hace falta, un proyecto por ítem (retainer desde el día 1 de este mes si es antes del 10, si no del siguiente; `end_on` por permanencia; capped → tope = horas; ajuste sin frecuencia → 3 meses), deal ganado, actividades al cliente. Mismos textos que `js/data/proposals.js` |
| `reject_proposal(p_proposal_id, p_reason, p_reason_code = null, p_deal_action = 'negotiation')` | `crm:manage` | DEFINER. Código de motivo (+ detalle si es `otro`) o detalle ≥ 3 caracteres; guarda `reject_reason_code`; la oportunidad abierta, sin otra propuesta vigente, pasa a `negotiation` o `lost` |
| `duplicate_proposal(p_proposal_id) → uuid` | `crm:manage` | borrador nuevo con número siguiente y los mismos ítems |
| `set_content_status(p_item_id, p_status, p_comment = null) → content_item` | `contenidos:manage` o la persona asignada (solo a `in_progress`/`internal_review`) | transiciones de `TRANSITIONS` (`js/modules/content.js`); `client_review` fija `sent_to_client_at`; `approved` fija `approved_at`/`approved_by_name`; el comentario queda en `content_comment` (obligatorio para `changes_requested`) |
| `create_share_link(p_kind, p_client_id, p_proposal_id, p_label, p_expires_at) → share_link` / `revoke_share_link(p_id)` | según tipo | token de 32 bytes en base64url generado por la base; no se borran ni se des-revocan |
| `agency_reports(p_from, p_to) → jsonb` | `finanzas:view` | DEFINER. Forma de DATA-MODEL «Reportes»; meses completos, hasta 36; mismos números que `buildAgencyReports` (`js/modules/reports.js`) |
| `save_strategy(p_client_id, p_fields, p_note = null) → client_strategy` / `set_strategy_status(p_client_id, p_status)` / `restore_strategy(p_client_id, p_version)` | `clientes:manage` o `contenidos:manage` | upsert validado; cambio de contenido = versión nueva (+ la anterior al historial) y una aprobada vuelve a borrador; aprobar fija `approved_by_name`; restaurar crea una versión nueva |
| `set_ui_pref(p_key, p_value) → jsonb` | autenticado | DEFINER. Upsert de una preferencia de interfaz de quien llama en `member_ui_pref` (null borra la clave) |
| `load_sample_data() → jsonb` / `remove_sample_data(p_keep_used = false) → jsonb` | `agencia:manage` | DEFINER. Datos de ejemplo registrados en `sample_record`; el borrado falla con `HINT 'keep_used'` si hay datos reales colgando o una factura de ejemplo emitida (ver DATA-MODEL «Datos de ejemplo») |
| `import_begin(p_kind, p_file_name)` / `import_rows(p_batch, p_entity, p_rows)` / `undo_import(p_batch)` | escritura del tipo (`clientes:manage`, `proyectos:manage`, `horas:manage_all` u `horas:own`, `facturacion:manage`) + RLS | INVOKER. Tandas de hasta 500 filas, todas o ninguna, errores «Fila N: …»; facturas históricas con número externo; deshacer borra solo lo del lote y se niega si algo ya se usó (DATA-MODEL «Importación de datos») |
| `arca_service(p_action, p_tenant, p_args) → jsonb` | **solo `service_role`** (Edge Function `arca`) | DEFINER. Configuración y credenciales cifradas de ARCA, `begin` / `mark_number` / `finish` de una emisión (idempotente: guarda el número pedido antes de llamar a ARCA). Ver `docs/ARCA.md` |
| **`portal_get(p_token) → jsonb`** / **`portal_act(p_token, p_action, p_payload) → jsonb`** | **anon** (y authenticated), por token | ver «Portal» abajo |
| `send_test_notification() → uuid[]` | autenticado | encola un aviso de prueba a quien llama por sus canales activos (hasta 5 por hora); la Edge Function `notify` lo envía en el momento |
| `notify_enqueue_due(p_now)`, `notify_claim(p_limit, p_ids)`, `notify_mark(p_id, p_status, p_error, p_provider_id)` | **solo `service_role`** | Edge Function `notify` (pg_cron cada 15 min): encola lo programado por agencia en su hora local (idempotente), reclama lotes con `FOR UPDATE SKIP LOCKED` y marca `sent` / `skipped` / `failed` (3 intentos). Ver `functions/README.md` |
| `private.enqueue_notification(p_member_id, p_kind, p_payload, p_dedupe_key) → int` | interna | la puerta única para avisar por email / WhatsApp (DATA-MODEL → «Notificaciones fuera de la app»); idempotente por `dedupe_key` |

Edge Function `functions/calendar-events` (ver `functions/README.md`): con el JWT de la persona lee su `member_calendar` (RLS), baja el ICS del lado del servidor y devuelve
los eventos de un rango en la zona de la agencia.

**`current_alerts` desde 20261119000200:** la función de siempre vive en `private.current_alerts_base()` y `public.current_alerts()` le suma las reglas nuevas (ordenadas por
severidad; dentro de cada una, primero las de siempre). Para cambiar una regla vieja se reemplaza `private.current_alerts_base()`; para sumar una, `public.current_alerts()`.

Edge Function `functions/arca` (ver `functions/README.md` y `docs/ARCA.md`): emite en ARCA con el JWT de la persona; valida `facturacion:manage`
con `current_context` y guarda todo por `arca_service`.

Edge Function `functions/invite-member` (ver `functions/README.md`): crea la cuenta de auth y el `member` juntos o nada (si falla el `member`, borra la
cuenta), verificando con `current_context` de quien invita que tenga `equipo:manage`.

Errores: mensajes en español para mostrar tal cual. Códigos: `42501` sin permiso, `23514` regla de negocio, `23505` duplicado, `22023` dato inválido,
`P0002` no existe (los mismos que usa `fail()` en `js/demo/db.js`).

## Pruebas

```bash
cd supabase/tests/local && npm install       # una vez (embedded-postgres + pg; node_modules no se versiona)
node supabase/tests/local/run.mjs            # desde la raíz del repo
```

`run.mjs` levanta un Postgres embebido en un puerto libre al azar y una carpeta temporal, aplica `tests/local/bootstrap.sql` (roles
`anon`/`authenticated`/`service_role`, `auth.users`, `auth.uid()`/`auth.jwt()` leyendo `request.jwt.claims` y los privilegios por defecto de
Supabase), todas las migraciones (antes de las de Fase 2 crea una agencia con los roles viejos y después verifica que sumaron lo nuevo de su preset),
todas las `tests/*.sql`, una prueba de **concurrencia real** con dos conexiones (numeración de facturas y de propuestas, mismo cobro
dos veces a la vez, dos cobros que juntos pasan el saldo), las vueltas atrás (y verifica que no quede nada), las migraciones otra vez y las pruebas otra
vez. Apaga Postgres siempre y sale con código ≠ 0 si algo falla.

Cada `tests/NN_*.test.sql` es una transacción que termina en `ROLLBACK` e incluye `tests/_setup.sql` (dos agencias con una persona por rol de fábrica,
impersonadas con `request.jwt.claims` vía `t.as_m('a3')`). Se pueden correr también con psql en una base de pruebas (**no en producción**):
`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/04_billing.test.sql` (psql entiende `\ir`).

| Archivo | Qué prueba |
|---|---|
| `01_tenancy` | A no lee ni escribe nada de B (todas las tablas, RPC), FK del mismo tenant, cuenta sin agencia |
| `02_permissions` | permisos efectivos de cada rol de fábrica; especialista sin facturas/gastos/costos/horas ajenas; finanzas sí; grants/denies; reglas de dueño y equipo; `current_context` |
| `03_tasks_time` | tareas (asignada solo mueve estado/orden, `client_id` del proyecto, `done_at`); horas (snapshot, propias/ajenas, facturadas inmutables, liberadas al anular) |
| `04_billing` | totales, numeración, emitir/anular, cobros (idempotencia, saldo, estado), período facturado una vez, gastos re-facturados, ajustes de fee, `retainer_periods` |
| `05_agency` | `create_agency` de punta a punta; clientes (CUIT, baja, interno), onboarding (fábrica y plantilla), contactos, proyectos |
| `06_metrics` | `agency_metrics` sobre `_fixture_metrics.sql`, contra valores calculados a mano con `agency.js` (rollover, pass-through e internos excluidos, MRR con `retainerCounts` —el retainer cancelado cuenta hasta su fin—, churn, utilización) |
| `07_alerts` | `current_alerts` (mismas claves y textos que `alerts.js` para dueña, especialista, finanzas y solo lectura), `set_alert_state`, umbrales propios |
| `09_cost_privacy` | tarifas de `time_entry` ilegibles, `project_usage` (totales del equipo, labor solo con finanzas), FK `task_id` SET NULL |
| `08_security_dev` | anon solo con EXECUTE sobre `portal_get`/`portal_act` y sin tablas, RLS en todo, DEFINER con `search_path`, RPC expuestas = contrato; consola de desarrollo |
| `10_crm` | oportunidades (probabilidad, perdida con motivo, `last_activity_at`), actividades de oportunidad, propuestas (número, totales, estado solo por RPC), send/accept/reject/duplicate, conversión completa, `win_deal`, permisos y aislamiento |
| `11_content` | RLS de contenidos y regla de la persona asignada, transiciones, aprobación, comentarios, aprobada → revisión interna al editar texto/link |
| `12_share_links` | crear/revocar por tipo de link y permiso, token de la base, columnas protegidas, quién lee tokens, aislamiento |
| `13_portal` | anon solo portal; error genérico; forma de cada tipo; ninguna clave de costos ni datos de otros clientes; acciones (aprobar, cambios, comentar, aceptar, rechazar) solo sobre lo del link; validación; límite 30/h |
| `14_capacity_kpi` | `allocation` (lunes, minutos, única, ver/planificar) y `kpi_snapshot` (día 1, única, ver/cargar), aislamiento |
| `15_reports` | `agency_reports` sobre `_fixture_metrics` + `_fixture_phase2` contra `buildAgencyReports` (incluye el retainer cancelado en meses pasados) |
| `17_strategy` | estrategia: permisos, aislamiento, validación, versión/historial (50), aprobada → borrador, restaurar, portal (sin notas ni `updated_by`), aprobar y comentar desde el link, límite |
| `18_ux_tanda1` | mes en curso («a hoy») y cerrado, `as_of` y por cobrar / vencido a fin de mes (facturas emitidas hasta esa fecha, cobros ≤ esa fecha, anuladas fuera), pipeline mensual / puntual con archivadas, invitación pendiente fuera de capacidad y alertas, `fee_adjust_due` con `project_fee`, pausar sin revalidar |
| `19_reject_proposal` | código + detalle, validaciones, efecto en la oportunidad (negociación / perdida / sin tocar) y rechazo desde el portal |
| `20_portal_docs` | contacto y cobros (CHECK, limpieza), alertas de propuesta aceptada / con cambios (mismos textos y audiencia que `alerts.js`), `portal_get` (agencia, facturas con líneas, solo emitidas o cobradas) y `proposal_changes` (validación, nota en la oportunidad, no toca otras propuestas) |
| `21_proposal_versions` | versiones de propuesta: vínculo, reemplazo al enviar, links, portal y alertas |
| `22_assistant_tokens` | formato y hash de los tokens, límite de 10 activos, vencimientos, RLS, revocar, `issue_assistant_session_token` solo para `service_role`, retención de `ai_audit` |
| `23_assistant_tools` | catálogo, matriz de permisos y paridad con la app, aislamiento entre agencias, tokens inválidos (error único), límites de uso, validación de argumentos, recorte de salida, auditoría y texto libre en `*_text` |
| `29_notifications` | preferencias (solo la propia, opt-in fechado por la base), configuración (lee el equipo, escribe `agencia:manage`), outbox sin `payload` ni escritura desde el navegador, `enqueue_notification` (idempotente, canales, pendientes), recordatorio de horas (ventana de 2 h en la hora local, solo a quien le faltan, nunca pendientes ni inactivas, el lunes la semana anterior), resumen semanal con `current_alerts` por persona (sin finanzas solo lo propio, clientes en riesgo), claim / mark solo `service_role`, prueba (límite) y respuestas del cliente desde el portal |
| `30_onboarding` | regla perfil → módulos (misma tabla de casos que `tests/onboarding.test.mjs`), `create_agency` con y sin perfil, perfil inválido, editar el perfil, `set_ui_pref` (propia, validación, aislamiento), datos de ejemplo: permisos, una sola carga, borrado exacto, datos reales colgando, factura emitida y «quedarme con lo usado» |
| `32_timesheets` | enviar / aprobar / rechazar / reabrir semanas, quién ve y quién aprueba, bloqueo de `time_entry` (textos exactos, `horas:manage_all` pasa, borrar una tarea no cuenta), cierre automático (y la rechazada se corrige igual), alertas `timesheet_review` / `timesheet_rejected`, `member_calendar` (solo la persona, `webcal://` → `https://`) |
| `33_task_comments` | comentarios: autor y menciones de la base, quién ve / comenta / edita / borra, otra agencia, borrado en cascada; alerta `task_mention` (texto de una línea de 140, 7 días, sin ver la tarea no avisa) y las alertas nuevas al final de su severidad |
| `34_arca` | configuración por emisor (columnas del certificado y tablas privadas fuera del alcance del navegador), `arca_service` solo para `service_role`, validaciones de `begin` (borrador, Factura E, CAE manual, otra agencia), error con número pedido → reintento que lo conserva, autorización (CAE y número a la factura, inmutables), cambio de ambiente que borra el certificado, reemisión en producción de una de homologación, rechazo que no consume número, nota de crédito que anula, anulación bloqueada sin nota de crédito o sin confirmar |
| `16_alerts_phase2` | reglas de Fase 2 de `current_alerts` por persona, mismos textos y orden que `alerts.js`, y cómo se resuelven |
| `31_import` | lotes por permiso (especialista solo sus horas), filas con la RLS y los disparadores de siempre (snapshot de tarifas, primer fee, onboarding), errores con número de fila, facturas históricas (cobrada / parcial, sin número interno, número externo único, tipo de cambio, total que no cierra, no se editan a mano), numeración interna intacta, deshacer (se niega con datos nuevos, cobros nuevos u horas facturadas; todo o nada; una sola vez), «adoptar» filas viejas, aislamiento |
| `36_notify_hooks` | avisos de @menciones (quién ve la tarea, quien escribe, edición, preferencias, sin duplicados) y de semanas de horas (enviada a quien aprueba solo con aprobación exigida, devuelta con nota, aprobada), aislamiento |
| `59_client_delete` | archivar y restaurar solo con `clientes:manage` + `agencia:manage` (account manager, especialista, otra agencia y un rol con uno solo de los dos: no), `DELETE` directo rechazado para todos, `delete_client` por rol, nombre de confirmación, facturas (también borrador) / horas / gastos lo impiden con el mensaje que ofrece archivar, qué se borra y qué queda sin cliente, cliente interno, y que el MCP no tenga herramientas de borrado de clientes |

`tests/rbac.test.mjs` (en la raíz, corre con `npm test`) compara el catálogo y los roles de fábrica de las migraciones con `js/rbac.js`
(gana la última definición: el último `INSERT` del catálogo y el último `create_agency`).

Para iterar sobre una suite: `ONLY=13_portal node supabase/tests/local/run.mjs` (sin concurrencia ni vueltas atrás).

## Asistente con IA: cómo funciona (resumen)

- **El token es la credencial** de `assistant_call`. Se guarda solo su SHA-256 (hex); el token en claro se muestra una vez al crearlo (`gf_pat_…` personal, `gf_ses_…` de sesión; 32 bytes aleatorios en base64url).
- Postgres **no deja cambiar de rol dentro de una función `SECURITY DEFINER`**, así que `assistant_call` es un envoltorio `SECURITY INVOKER` sin acceso a datos. Llama a `assistant.gate_begin` (DEFINER: valida token, límites, herramienta y argumentos y deja la fila de `ai_audit`), pone `request.jwt.claims` con la persona y `role = authenticated` **solo mientras corre la herramienta** (una función `SECURITY INVOKER` del esquema `assistant`, así RLS y `has_perm` aplican solos), vuelve al rol de quien llamó y cierra la auditoría con `assistant.gate_end`. El esquema `assistant` no se expone por la API (PostgREST solo publica `public`); anon solo ejecuta las compuertas y los ayudantes puros.
- Errores: siempre `{ ok: false, error: { code, message } }` (`invalid_token` con el mismo mensaje en todos los casos, `rate_limited`, `unknown_tool`, `invalid_args`, `forbidden`, `not_found`, `ambiguous`, `internal_error`). Un token **desconocido** no deja fila de auditoría (no se puede atribuir a nadie); uno conocido pero inválido, sí (`invalid_token`).
- Límites (`assistant.rate_limits()`, desde 20261209000100): 5000 llamadas por hora por token (con o sin escritura), 1000 escrituras por hora por token y 50000 por día por agencia (se cuentan las filas de `ai_audit`; al principio eran 120 por hora y 2000 por día); salida de hasta 100 elementos por lista y 60 KB (`truncated: true`).
- **Retención**: `select public.purge_ai_audit();` (solo `service_role`) borra la auditoría de más de 90 días. En Supabase se programa con pg_cron, por ejemplo `select cron.schedule('purge-ai-audit', '17 3 * * *', 'select public.purge_ai_audit()');`; en local se corre a mano.

