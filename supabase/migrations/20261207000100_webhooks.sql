-- Growthfy · webhooks salientes hacia «Growthfy Watch» (un solo receptor para todas las agencias). Contrato: docs/WEBHOOKS.md.
--
-- Mismo patrón que los avisos (20261116000100_notifications): la base deja cada evento en una outbox y la Edge Function `webhook-dispatch`
-- (pg_cron cada minuto) encola lo programado, reclama lotes, hace el POST y marca el resultado. Así un webhook nunca rompe una escritura,
-- hay reintentos y la migración no depende de pg_net ni de pg_cron.
--   * private.webhook_event : la cola (queued / delivered / dead, intentos, backoff, último código y error sin datos sensibles, dedupe único).
--   * private.webhook_once  : lo que se avisa UNA sola vez (tareas y facturas vencidas, posteos no publicados). No se purga mientras exista la entidad.
--   * private.webhook_emit(...) / webhook_emit_safe(...) : la puerta única. Arma el payload v1 (solo ids, estados, fechas, nombres y la ruta) y
--     respeta `growthfy.webhooks_mute` (flag de transacción, de reserva para cargas masivas).
--   * Disparadores en task, content_item, app_log, notify_outbox, arca_document y connection (todos por webhook_emit_safe).
--   * task.created sale de un disparador de constraint DIFERIDO: corre al confirmar, cuando load_sample_data (o un importador) ya registró la
--     fila en sample_record / import_row, y así no avisa los datos de ejemplo ni los importados sin tocar esas funciones.
--   * public.webhook_enqueue_due / webhook_claim / webhook_mark / webhook_purge : solo service_role (la Edge Function).
-- Nunca sale en un payload: descripciones, copys, notas, comentarios, emails, teléfonos, montos, tokens ni textos de error.
-- Vuelta atrás: rollback/20261207000100_webhooks_drop.sql.

BEGIN;

-- ---------------------------------------------------------------- tablas
CREATE TABLE private.webhook_event (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type       text NOT NULL CONSTRAINT webhook_event_type_check CHECK (event_type IN (
                         'task.created', 'task.updated', 'task.overdue', 'content.status_changed', 'content.scheduled', 'content.unscheduled',
                         'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error')),
    tenant_id        uuid,
    client_id        uuid,
    entity_type      text NOT NULL,
    entity_id        text,                       -- texto: app_log.id es bigint
    occurred_at      timestamptz NOT NULL DEFAULT now(),
    payload          jsonb NOT NULL,
    dedupe_key       text CONSTRAINT webhook_event_dedupe UNIQUE CONSTRAINT webhook_event_dedupe_len CHECK (length(dedupe_key) BETWEEN 1 AND 300),
    status           text NOT NULL DEFAULT 'queued' CONSTRAINT webhook_event_status_check CHECK (status IN ('queued', 'delivered', 'dead')),
    attempts         integer NOT NULL DEFAULT 0,
    next_attempt_at  timestamptz NOT NULL DEFAULT now(),
    locked_until     timestamptz,
    last_status_code integer,
    last_error       text CONSTRAINT webhook_event_error_len CHECK (length(last_error) <= 300),
    delivered_at     timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_event_queue_idx ON private.webhook_event (next_attempt_at) WHERE status = 'queued';
CREATE INDEX webhook_event_closed_idx ON private.webhook_event (status, created_at) WHERE status <> 'queued';

CREATE TABLE private.webhook_once (
    dedupe_key  text PRIMARY KEY,
    entity_type text NOT NULL,
    entity_id   uuid NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_once_entity_idx ON private.webhook_once (entity_type, entity_id);

-- Las vencidas se buscan por agencia y fecha.
CREATE INDEX task_open_end_idx ON public.task (tenant_id, end_date) WHERE status <> 'done';

-- Sin acceso desde la API (private no está expuesto); RLS activa y sin políticas por las dudas.
ALTER TABLE private.webhook_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.webhook_once ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.webhook_event, private.webhook_once FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON private.webhook_event, private.webhook_once FROM anon'; END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON private.webhook_event, private.webhook_once FROM authenticated'; END IF;
END $$;

-- ---------------------------------------------------------------- ayudantes
-- ¿La fila es de los datos de ejemplo o vino de una importación? (sample_record.table_name / import_row.entity = nombre de la tabla)
CREATE FUNCTION private.webhook_is_seed(p_table text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (SELECT 1 FROM public.sample_record s WHERE s.table_name = p_table AND s.row_id = p_id)
        OR EXISTS (SELECT 1 FROM public.import_row r WHERE r.entity = p_table AND r.entity_id = p_id)
$$;
-- Día y hora locales de la agencia → instante (sin hora: 23:59), como private.end_of_day.
CREATE FUNCTION private.webhook_local_ts(p_tenant uuid, p_d date, p_t time) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT CASE WHEN p_d IS NULL THEN NULL
                ELSE (p_d + coalesce(p_t, time '23:59'))
                     AT TIME ZONE coalesce((SELECT s.timezone FROM public.tenant_settings s WHERE s.tenant_id = p_tenant), 'America/Argentina/Buenos_Aires') END
$$;
-- Instante en ISO 8601 UTC con milisegundos («2026-11-13T14:05:12.345Z»).
CREATE FUNCTION private.webhook_iso(p timestamptz) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$;
-- { id, name } de una persona (o null). Solo el nombre: nunca el email.
CREATE FUNCTION private.webhook_member(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT jsonb_build_object('id', m.id, 'name', m.name) FROM public.member m WHERE m.id = p_id
$$;
-- Intentos máximos según la respuesta (docs/WEBHOOKS.md → «Reintentos»): sin respuesta, 408, 429 y 5xx → 20; 401/403 → 6; otros → 3.
CREATE FUNCTION private.webhook_max_attempts(p_code integer) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE WHEN p_code IS NULL OR p_code = 0 OR p_code IN (408, 429) OR p_code BETWEEN 500 AND 599 THEN 20
                WHEN p_code IN (401, 403) THEN 6
                ELSE 3 END
$$;

-- ---------------------------------------------------------------- emisor (la puerta única)
-- Arma el payload v1 y lo encola. Devuelve el id del evento (null si estaba silenciado o ya existía esa dedupe_key).
--   p_path : ruta interna («#/tareas/<id>»); la URL absoluta la arma la Edge Function con APP_URL.
--   system.error con dedupe_key: si ya hay uno en cola con esa clave, suma 1 a detail.count en lugar de crear otro.
CREATE FUNCTION private.webhook_emit(p_type text, p_tenant uuid, p_client uuid, p_entity_type text, p_entity_id text, p_name text, p_status text,
                                     p_responsible uuid, p_dates jsonb, p_path text, p_detail jsonb, p_dedupe text DEFAULT NULL,
                                     p_occurred timestamptz DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid := gen_random_uuid(); v_at timestamptz := coalesce(p_occurred, now()); v_payload jsonb; v_ret uuid;
BEGIN
    IF coalesce(current_setting('growthfy.webhooks_mute', true), '') = 'on' THEN RETURN NULL; END IF;
    v_payload := jsonb_build_object(
        'id', v_id,
        'version', 1,
        'event_type', p_type,
        'occurred_at', private.webhook_iso(v_at),
        'tenant', (SELECT jsonb_build_object('id', x.id, 'name', x.name) FROM public.tenant x WHERE x.id = p_tenant),
        'client', (SELECT jsonb_build_object('id', c.id, 'name', c.name) FROM public.client c WHERE c.id = p_client),
        'entity', jsonb_build_object('type', p_entity_type, 'id', p_entity_id, 'name', p_name),
        'entity_id', p_entity_id,
        'status', p_status,
        'responsible', private.webhook_member(p_responsible),
        'actor', private.webhook_member(private.current_member()),
        'dates', jsonb_strip_nulls(coalesce(p_dates, '{}'::jsonb)),
        'path', p_path,
        'detail', coalesce(p_detail, '{}'::jsonb));
    IF p_type = 'system.error' AND p_dedupe IS NOT NULL THEN
        INSERT INTO private.webhook_event AS e (id, event_type, tenant_id, client_id, entity_type, entity_id, occurred_at, payload, dedupe_key)
        VALUES (v_id, p_type, p_tenant, p_client, p_entity_type, p_entity_id, v_at, v_payload, p_dedupe)
        ON CONFLICT (dedupe_key) DO UPDATE
           SET payload = jsonb_set(e.payload, '{detail,count}', to_jsonb(coalesce((e.payload #>> '{detail,count}')::int, 1) + 1))
         WHERE e.status = 'queued'
        RETURNING e.id INTO v_ret;
    ELSE
        INSERT INTO private.webhook_event (id, event_type, tenant_id, client_id, entity_type, entity_id, occurred_at, payload, dedupe_key)
        VALUES (v_id, p_type, p_tenant, p_client, p_entity_type, p_entity_id, v_at, v_payload, p_dedupe)
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING id INTO v_ret;
    END IF;
    RETURN v_ret;
END $$;

-- Variante que nunca falla (para disparadores): un problema con el webhook no puede cortar la escritura.
CREATE FUNCTION private.webhook_emit_safe(p_type text, p_tenant uuid, p_client uuid, p_entity_type text, p_entity_id text, p_name text, p_status text,
                                          p_responsible uuid, p_dates jsonb, p_path text, p_detail jsonb, p_dedupe text DEFAULT NULL,
                                          p_occurred timestamptz DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN private.webhook_emit(p_type, p_tenant, p_client, p_entity_type, p_entity_id, p_name, p_status, p_responsible, p_dates, p_path, p_detail, p_dedupe, p_occurred);
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'webhook: no se pudo encolar % (%): %', p_type, coalesce(p_entity_id, '-'), SQLERRM;
    RETURN NULL;
END $$;

-- Una tarea → evento (mismas fechas, ruta y responsable para los tres task.*).
CREATE FUNCTION private.webhook_task_emit(p_t public.task, p_type text, p_detail jsonb, p_dedupe text, p_occurred timestamptz, p_safe boolean) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_dates jsonb := jsonb_build_object('start_date', p_t.start_date, 'due_date', p_t.end_date, 'done_at', private.webhook_iso(p_t.done_at));
BEGIN
    IF p_safe THEN
        RETURN private.webhook_emit_safe(p_type, p_t.tenant_id, p_t.client_id, 'task', p_t.id::text, p_t.title, p_t.status, p_t.assigned_to,
                                         v_dates, '#/tareas/' || p_t.id, p_detail, p_dedupe, p_occurred);
    END IF;
    RETURN private.webhook_emit(p_type, p_t.tenant_id, p_t.client_id, 'task', p_t.id::text, p_t.title, p_t.status, p_t.assigned_to,
                                v_dates, '#/tareas/' || p_t.id, p_detail, p_dedupe, p_occurred);
END $$;

-- system.error agrupado: uno cada 10 minutos por origen, source y agencia; si se repite, suma a detail.count.
CREATE FUNCTION private.webhook_error(p_origin text, p_source text, p_tenant uuid, p_client uuid, p_entity_type text, p_entity_id text,
                                      p_path text, p_detail jsonb, p_occurred timestamptz) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_at timestamptz := coalesce(p_occurred, now());
BEGIN
    RETURN private.webhook_emit_safe('system.error', p_tenant, p_client, p_entity_type, p_entity_id, p_origin, 'error', NULL, '{}'::jsonb, p_path,
        jsonb_build_object('origin', p_origin, 'source', p_source, 'count', 1) || coalesce(p_detail, '{}'::jsonb),
        'system.error:' || p_origin || ':' || coalesce(p_source, '-') || ':' || coalesce(p_tenant::text, '-') || ':' || floor(extract(epoch FROM v_at) / 600)::bigint,
        v_at);
END $$;

-- ---------------------------------------------------------------- tareas
-- task.created: al confirmar la transacción (diferido). Lee la fila como quedó; si se borró o es de ejemplo / importada, no avisa.
CREATE FUNCTION private.webhook_task_created() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task;
BEGIN
    SELECT * INTO v_t FROM public.task WHERE id = NEW.id;
    IF v_t.id IS NULL OR private.webhook_is_seed('task', v_t.id) THEN RETURN NULL; END IF;
    PERFORM private.webhook_task_emit(v_t, 'task.created', '{}'::jsonb, 'task.created:' || v_t.id, v_t.created_at, true);
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER zz_task_created_webhook AFTER INSERT ON public.task DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION private.webhook_task_created();

-- task.updated: solo si cambia el responsable, el estado o el vencimiento.
CREATE FUNCTION private.webhook_task_updated() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_ch jsonb := '{}'::jsonb;
BEGIN
    IF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN
        v_ch := v_ch || jsonb_build_object('assigned_to', jsonb_build_object('from', private.webhook_member(OLD.assigned_to), 'to', private.webhook_member(NEW.assigned_to)));
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
        v_ch := v_ch || jsonb_build_object('status', jsonb_build_object('from', OLD.status, 'to', NEW.status));
    END IF;
    IF NEW.end_date IS DISTINCT FROM OLD.end_date THEN
        v_ch := v_ch || jsonb_build_object('due_date', jsonb_build_object('from', OLD.end_date, 'to', NEW.end_date));
    END IF;
    IF v_ch = '{}'::jsonb OR private.webhook_is_seed('task', NEW.id) THEN RETURN NULL; END IF;
    PERFORM private.webhook_task_emit(NEW, 'task.updated', jsonb_build_object('changes', v_ch), NULL, now(), true);
    RETURN NULL;
END $$;
CREATE TRIGGER z_task_updated_webhook AFTER UPDATE OF assigned_to, status, end_date ON public.task
    FOR EACH ROW EXECUTE FUNCTION private.webhook_task_updated();

-- ---------------------------------------------------------------- contenidos
--   client_review / changes_requested / approved → content.status_changed (salvo scheduled → approved, que es content.unscheduled)
--   → scheduled, o nueva fecha/hora de una programada → content.scheduled · → published → post.published · DELETE de una programada → content.unscheduled
CREATE FUNCTION private.webhook_content_item() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.content_item; v_type text; v_reason text; v_prev timestamptz; v_detail jsonb;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status IS DISTINCT FROM 'scheduled' THEN RETURN NULL; END IF;
        r := OLD; v_type := 'content.unscheduled'; v_reason := 'deleted';
    ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
        r := NEW;
        IF OLD.status = 'scheduled' AND NEW.status = 'approved' THEN v_type := 'content.unscheduled'; v_reason := 'unscheduled';
        ELSIF NEW.status IN ('client_review', 'changes_requested', 'approved') THEN v_type := 'content.status_changed';
        ELSIF NEW.status = 'scheduled' THEN v_type := 'content.scheduled';
        ELSIF NEW.status = 'published' THEN v_type := 'post.published';
        ELSE RETURN NULL;
        END IF;
    ELSIF NEW.status = 'scheduled' AND (NEW.publish_on, NEW.publish_time) IS DISTINCT FROM (OLD.publish_on, OLD.publish_time) THEN
        r := NEW; v_type := 'content.scheduled';
        v_prev := private.webhook_local_ts(OLD.tenant_id, OLD.publish_on, OLD.publish_time);
    ELSE
        RETURN NULL;
    END IF;
    IF private.webhook_is_seed('content_item', r.id) THEN RETURN NULL; END IF;
    v_detail := jsonb_build_object('channel', r.channel, 'format', r.format);
    IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
        v_detail := v_detail || jsonb_build_object('changes', jsonb_build_object('status', jsonb_build_object(
            'from', OLD.status, 'to', NEW.status, 'from_label', private.content_status_label(OLD.status), 'to_label', private.content_status_label(NEW.status))));
    END IF;
    IF v_reason IS NOT NULL THEN v_detail := v_detail || jsonb_build_object('reason', v_reason); END IF;
    IF v_type = 'post.published' THEN v_detail := v_detail || jsonb_build_object('published_url', r.published_url); END IF;
    PERFORM private.webhook_emit_safe(v_type, r.tenant_id, r.client_id, 'content', r.id::text, r.title,
        CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE r.status END, r.assigned_to,
        jsonb_build_object('publish_at', private.webhook_iso(private.webhook_local_ts(r.tenant_id, r.publish_on, r.publish_time)),
                           'previous_publish_at', private.webhook_iso(v_prev), 'approved_at', private.webhook_iso(r.approved_at)),
        '#/contenidos/' || r.id, v_detail, NULL, now());
    RETURN NULL;
END $$;
CREATE TRIGGER z_content_item_webhook AFTER UPDATE OF status, publish_on, publish_time OR DELETE ON public.content_item
    FOR EACH ROW EXECUTE FUNCTION private.webhook_content_item();

-- ---------------------------------------------------------------- errores del sistema (sin el texto del error: se lee en la consola)
CREATE FUNCTION private.webhook_app_log() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM private.webhook_error('app_log', NEW.source, NEW.tenant_id, NULL, 'app_log', NEW.id::text, '#/dev', jsonb_build_object('page', NEW.page), NEW.created_at);
    RETURN NULL;
END $$;
CREATE TRIGGER z_app_log_webhook AFTER INSERT ON public.app_log
    FOR EACH ROW WHEN (NEW.level = 'error') EXECUTE FUNCTION private.webhook_app_log();

CREATE FUNCTION private.webhook_notify_outbox() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM private.webhook_error('notify', NEW.kind, NEW.tenant_id, NULL, 'notify_outbox', NEW.id::text, '#/dev',
        jsonb_build_object('kind', NEW.kind, 'channel', NEW.channel), now());
    RETURN NULL;
END $$;
CREATE TRIGGER z_notify_outbox_webhook AFTER UPDATE OF status ON public.notify_outbox
    FOR EACH ROW WHEN (NEW.status = 'failed' AND OLD.status IS DISTINCT FROM 'failed') EXECUTE FUNCTION private.webhook_notify_outbox();

CREATE FUNCTION private.webhook_arca_document() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM 'error' THEN RETURN NULL; END IF;
    PERFORM private.webhook_error('arca', NEW.provider, NEW.tenant_id, (SELECT i.client_id FROM public.invoice i WHERE i.id = NEW.invoice_id),
        'arca_document', NEW.id::text, '#/facturacion/' || NEW.invoice_id,
        jsonb_build_object('provider', NEW.provider, 'kind', NEW.kind, 'environment', NEW.environment, 'invoice_id', NEW.invoice_id), now());
    RETURN NULL;
END $$;
CREATE TRIGGER z_arca_document_webhook AFTER INSERT OR UPDATE OF status ON public.arca_document
    FOR EACH ROW WHEN (NEW.status = 'error') EXECUTE FUNCTION private.webhook_arca_document();

CREATE FUNCTION private.webhook_connection() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_check text;
BEGIN
    v_check := CASE WHEN NEW.last_sync_ok IS FALSE AND OLD.last_sync_ok IS DISTINCT FROM false THEN 'sync' ELSE 'check' END;
    PERFORM private.webhook_error('connection', NEW.provider, NEW.tenant_id, NULL, 'connection', NEW.id::text, '#/conexiones',
        jsonb_build_object('provider', NEW.provider, 'check', v_check), now());
    RETURN NULL;
END $$;
CREATE TRIGGER z_connection_webhook AFTER UPDATE OF last_sync_ok, last_check_ok ON public.connection
    FOR EACH ROW WHEN ((NEW.last_sync_ok IS FALSE AND OLD.last_sync_ok IS DISTINCT FROM false)
                    OR (NEW.last_check_ok IS FALSE AND OLD.last_check_ok IS DISTINCT FROM false))
    EXECUTE FUNCTION private.webhook_connection();

-- ---------------------------------------------------------------- programados (una sola vez por entidad / horario)
-- p_emit = false: solo anota en webhook_once (la siembra de la migración: lo ya vencido el día que se aplica no se avisa).
CREATE FUNCTION private.webhook_due(p_now timestamptz, p_emit boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record; v_key text; v_k int; v_tasks int := 0; v_invs int := 0; v_posts int := 0; v_t public.task; v_at timestamptz;
BEGIN
    -- tareas vencidas: fin < hoy (zona de la agencia) y no terminadas. Una vez por tarea, aunque después cambie la fecha.
    FOR r IN SELECT x.id, x.end_date, private.tenant_today(x.tenant_id) AS today
               FROM public.task x
              WHERE x.status <> 'done' AND x.end_date IS NOT NULL AND x.end_date < private.tenant_today(x.tenant_id)
                AND NOT EXISTS (SELECT 1 FROM private.webhook_once o WHERE o.dedupe_key = 'task.overdue:' || x.id)
                AND NOT private.webhook_is_seed('task', x.id)
              ORDER BY x.end_date, x.id LOOP
        v_key := 'task.overdue:' || r.id;
        INSERT INTO private.webhook_once (dedupe_key, entity_type, entity_id) VALUES (v_key, 'task', r.id) ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS v_k = ROW_COUNT;
        IF v_k = 0 THEN CONTINUE; END IF;
        v_tasks := v_tasks + 1;
        IF p_emit THEN
            SELECT * INTO v_t FROM public.task WHERE id = r.id;
            PERFORM private.webhook_task_emit(v_t, 'task.overdue', jsonb_build_object('days_overdue', r.today - r.end_date), v_key, p_now, false);
        END IF;
    END LOOP;

    -- facturas vencidas: emitidas, con saldo y due_date < hoy. Sin las de ejemplo ni las importadas que ya venían vencidas.
    FOR r IN SELECT i.id, i.tenant_id, i.client_id, i.number, i.external_number, i.status, i.issue_date, i.due_date, c.owner_id,
                    private.tenant_today(i.tenant_id) AS today
               FROM public.invoice i LEFT JOIN public.client c ON c.id = i.client_id
              WHERE i.status = 'issued' AND i.total_cents > i.paid_cents AND i.due_date IS NOT NULL AND i.due_date < private.tenant_today(i.tenant_id)
                AND NOT EXISTS (SELECT 1 FROM private.webhook_once o WHERE o.dedupe_key = 'invoice.overdue:' || i.id)
                AND NOT EXISTS (SELECT 1 FROM public.sample_record s WHERE s.table_name = 'invoice' AND s.row_id = i.id)
                AND NOT EXISTS (SELECT 1 FROM public.import_row ir
                                 WHERE ir.entity = 'invoice' AND ir.entity_id = i.id
                                   AND i.due_date < (ir.created_at AT TIME ZONE coalesce((SELECT s.timezone FROM public.tenant_settings s WHERE s.tenant_id = i.tenant_id),
                                                                                        'America/Argentina/Buenos_Aires'))::date)
              ORDER BY i.due_date, i.id LOOP
        v_key := 'invoice.overdue:' || r.id;
        INSERT INTO private.webhook_once (dedupe_key, entity_type, entity_id) VALUES (v_key, 'invoice', r.id) ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS v_k = ROW_COUNT;
        IF v_k = 0 THEN CONTINUE; END IF;
        v_invs := v_invs + 1;
        IF p_emit THEN
            PERFORM private.webhook_emit('invoice.overdue', r.tenant_id, r.client_id, 'invoice', r.id::text,
                'Factura ' || coalesce(r.number::text, r.external_number, ''), r.status, r.owner_id,
                jsonb_build_object('issue_date', r.issue_date, 'due_date', r.due_date), '#/facturacion/' || r.id,
                jsonb_build_object('number', coalesce(r.number::text, r.external_number), 'days_overdue', r.today - r.due_date), v_key, p_now);
        END IF;
    END LOOP;

    -- posteos no publicados: siguen programados 1 h después de su horario (sin hora: 23:59). Una vez por horario.
    FOR r IN SELECT q.* FROM (
                SELECT ci.id, ci.tenant_id, ci.client_id, ci.title, ci.status, ci.channel, ci.format, ci.assigned_to, ci.approved_at,
                       private.webhook_local_ts(ci.tenant_id, ci.publish_on, ci.publish_time) AS publish_at
                  FROM public.content_item ci
                 WHERE ci.status = 'scheduled' AND ci.publish_on IS NOT NULL AND ci.publish_on <= (p_now AT TIME ZONE 'UTC')::date + 1) q
              WHERE q.publish_at + interval '1 hour' < p_now
                AND NOT EXISTS (SELECT 1 FROM private.webhook_once o WHERE o.dedupe_key = 'content.publish_missed:' || q.id || ':' || private.webhook_iso(q.publish_at))
                AND NOT private.webhook_is_seed('content_item', q.id)
              ORDER BY q.publish_at, q.id LOOP
        v_at := r.publish_at;
        v_key := 'content.publish_missed:' || r.id || ':' || private.webhook_iso(v_at);
        INSERT INTO private.webhook_once (dedupe_key, entity_type, entity_id) VALUES (v_key, 'content_item', r.id) ON CONFLICT DO NOTHING;
        GET DIAGNOSTICS v_k = ROW_COUNT;
        IF v_k = 0 THEN CONTINUE; END IF;
        v_posts := v_posts + 1;
        IF p_emit THEN
            PERFORM private.webhook_emit('content.publish_missed', r.tenant_id, r.client_id, 'content', r.id::text, r.title, r.status, r.assigned_to,
                jsonb_build_object('publish_at', private.webhook_iso(v_at), 'approved_at', private.webhook_iso(r.approved_at)), '#/contenidos/' || r.id,
                jsonb_build_object('channel', r.channel, 'format', r.format), v_key, p_now);
        END IF;
    END LOOP;
    RETURN jsonb_build_object('task_overdue', v_tasks, 'invoice_overdue', v_invs, 'publish_missed', v_posts);
END $$;

-- ---------------------------------------------------------------- RPC de la Edge Function (solo service_role)
CREATE FUNCTION public.webhook_enqueue_due(p_now timestamptz DEFAULT now()) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ SELECT private.webhook_due(coalesce(p_now, now()), true) $$;

-- Reclama un lote: FOR UPDATE SKIP LOCKED (dos corridas a la vez no se pisan), +1 intento y bloqueo de 5 minutos. Más viejos primero.
CREATE FUNCTION public.webhook_claim(p_limit integer DEFAULT 50, p_ids uuid[] DEFAULT NULL) RETURNS SETOF jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN QUERY
    WITH c AS (
        SELECT e.id FROM private.webhook_event e
         WHERE e.status = 'queued' AND e.next_attempt_at <= now() AND (e.locked_until IS NULL OR e.locked_until < now())
           AND (p_ids IS NULL OR e.id = ANY (p_ids))
         ORDER BY e.occurred_at, e.id
         LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
         FOR UPDATE SKIP LOCKED
    ), u AS (
        UPDATE private.webhook_event e SET attempts = e.attempts + 1, locked_until = now() + interval '5 minutes'
          FROM c WHERE e.id = c.id
        RETURNING e.*
    )
    SELECT jsonb_build_object('id', u.id, 'event_type', u.event_type, 'payload', u.payload, 'attempts', u.attempts)
      FROM u ORDER BY u.occurred_at, u.id;
END $$;

-- Resultado de un envío. 2xx → delivered. Si no, reintenta con backoff min(2^intentos, 60) minutos + hasta 10 % al azar hasta el tope
-- de private.webhook_max_attempts y después queda dead. Un 401/403 se guarda como «Autorización rechazada»: nunca el texto de la respuesta.
CREATE FUNCTION public.webhook_mark(p_id uuid, p_ok boolean, p_status_code integer DEFAULT NULL, p_error text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v private.webhook_event; v_st text; v_err text;
BEGIN
    SELECT * INTO v FROM private.webhook_event WHERE id = p_id FOR UPDATE;
    IF v.id IS NULL THEN RAISE EXCEPTION 'No existe ese evento.' USING ERRCODE = 'P0002'; END IF;
    IF v.status <> 'queued' THEN RETURN v.status; END IF;   -- ya estaba cerrado: no se toca
    IF coalesce(p_ok, false) THEN
        UPDATE private.webhook_event SET status = 'delivered', delivered_at = now(), locked_until = NULL, last_status_code = p_status_code, last_error = NULL
         WHERE id = p_id;
        RETURN 'delivered';
    END IF;
    v_err := CASE WHEN p_status_code IN (401, 403) THEN 'Autorización rechazada (' || p_status_code || ')'
                  ELSE left(coalesce(nullif(btrim(p_error), ''), CASE WHEN p_status_code IS NULL THEN 'Sin respuesta del receptor' ELSE 'HTTP ' || p_status_code END), 300) END;
    v_st := CASE WHEN v.attempts >= private.webhook_max_attempts(p_status_code) THEN 'dead' ELSE 'queued' END;
    UPDATE private.webhook_event SET
        status = v_st, last_status_code = p_status_code, last_error = v_err, locked_until = NULL,
        next_attempt_at = CASE WHEN v_st = 'queued'
                               THEN now() + make_interval(mins => least(power(2, greatest(v.attempts, 1)), 60)::int) * (1 + random() * 0.1)
                               ELSE next_attempt_at END
     WHERE id = p_id;
    RETURN v_st;
END $$;

-- Limpieza: entregados a los 14 días, muertos (y lo que nunca salió) a los 30; webhook_once solo si la entidad ya no existe.
CREATE FUNCTION public.webhook_purge() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_del int; v_dead int; v_old int; v_once int;
BEGIN
    DELETE FROM private.webhook_event WHERE status = 'delivered' AND delivered_at < now() - interval '14 days';
    GET DIAGNOSTICS v_del = ROW_COUNT;
    DELETE FROM private.webhook_event WHERE status = 'dead' AND created_at < now() - interval '30 days';
    GET DIAGNOSTICS v_dead = ROW_COUNT;
    DELETE FROM private.webhook_event WHERE status = 'queued' AND created_at < now() - interval '30 days';
    GET DIAGNOSTICS v_old = ROW_COUNT;
    DELETE FROM private.webhook_once o
     WHERE (o.entity_type = 'task' AND NOT EXISTS (SELECT 1 FROM public.task x WHERE x.id = o.entity_id))
        OR (o.entity_type = 'invoice' AND NOT EXISTS (SELECT 1 FROM public.invoice x WHERE x.id = o.entity_id))
        OR (o.entity_type = 'content_item' AND NOT EXISTS (SELECT 1 FROM public.content_item x WHERE x.id = o.entity_id));
    GET DIAGNOSTICS v_once = ROW_COUNT;
    RETURN jsonb_build_object('delivered', v_del, 'dead', v_dead, 'expired', v_old, 'once', v_once);
END $$;

-- ---------------------------------------------------------------- arranque sin avalancha
-- Lo que ya está vencido (tareas, facturas, posteos) el día que se aplica la migración queda anotado y no se avisa.
SELECT private.webhook_due(now(), false);

-- ---------------------------------------------------------------- permisos
REVOKE ALL ON FUNCTION private.webhook_is_seed(text, uuid), private.webhook_local_ts(uuid, date, time), private.webhook_iso(timestamptz),
    private.webhook_member(uuid), private.webhook_max_attempts(integer),
    private.webhook_emit(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz),
    private.webhook_emit_safe(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz),
    private.webhook_task_emit(public.task, text, jsonb, text, timestamptz, boolean),
    private.webhook_error(text, text, uuid, uuid, text, text, text, jsonb, timestamptz),
    private.webhook_task_created(), private.webhook_task_updated(), private.webhook_content_item(), private.webhook_app_log(),
    private.webhook_notify_outbox(), private.webhook_arca_document(), private.webhook_connection(), private.webhook_due(timestamptz, boolean),
    public.webhook_enqueue_due(timestamptz), public.webhook_claim(integer, uuid[]), public.webhook_mark(uuid, boolean, integer, text),
    public.webhook_purge() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.webhook_enqueue_due(timestamptz), public.webhook_claim(integer, uuid[]), public.webhook_mark(uuid, boolean, integer, text), public.webhook_purge() FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.webhook_enqueue_due(timestamptz), public.webhook_claim(integer, uuid[]), public.webhook_mark(uuid, boolean, integer, text), public.webhook_purge() FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.webhook_enqueue_due(timestamptz), public.webhook_claim(integer, uuid[]), public.webhook_mark(uuid, boolean, integer, text), public.webhook_purge() TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
