-- Vuelta atrás de 20261208000100_mcp_watch_reads.sql: sin list_content_calendar, get_last_published ni list_tasks; el límite del MCP vuelve a
-- 120 por hora por token y 2000 por día por agencia; los webhooks vuelven a avisar la reprogramación como content.scheduled (los
-- content.rescheduled que estén en la cola pasan a content.scheduled, con el mismo payload) y se borra content_item.published_at.
-- Las compuertas y el emisor vuelven a las versiones `_pre_watch` que dejó la migración. Se puede repetir; si no está aplicada, no hace nada.
BEGIN;
DO $rb$ BEGIN
    -- webhooks
    IF to_regprocedure('private.webhook_content_item_pre_watch()') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS z_content_item_webhook ON public.content_item;
        DROP FUNCTION private.webhook_content_item();
        ALTER FUNCTION private.webhook_content_item_pre_watch() RENAME TO webhook_content_item;
        CREATE TRIGGER z_content_item_webhook AFTER UPDATE OF status, publish_on, publish_time OR DELETE ON public.content_item
            FOR EACH ROW EXECUTE FUNCTION private.webhook_content_item();
    END IF;
    IF to_regprocedure('private.webhook_emit_pre_watch(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz)') IS NOT NULL THEN
        DROP FUNCTION private.webhook_emit(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz);
        ALTER FUNCTION private.webhook_emit_pre_watch(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz) RENAME TO webhook_emit;
    END IF;
    IF to_regclass('private.webhook_event') IS NOT NULL THEN
        UPDATE private.webhook_event SET event_type = 'content.scheduled', payload = jsonb_set(payload, '{event_type}', '"content.scheduled"')
         WHERE event_type = 'content.rescheduled';
        ALTER TABLE private.webhook_event DROP CONSTRAINT IF EXISTS webhook_event_type_check;
        ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
            'task.created', 'task.updated', 'task.overdue', 'content.status_changed', 'content.scheduled', 'content.unscheduled',
            'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));
    END IF;

    -- compuertas del MCP
    IF to_regprocedure('assistant.external_begin_pre_watch(text, text, jsonb)') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS public.assistant_external_begin(text, text, jsonb);
        ALTER FUNCTION assistant.external_begin_pre_watch(text, text, jsonb) SET SCHEMA public;
        ALTER FUNCTION public.external_begin_pre_watch(text, text, jsonb) RENAME TO assistant_external_begin;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            GRANT EXECUTE ON FUNCTION public.assistant_external_begin(text, text, jsonb) TO service_role;
        END IF;
    END IF;
    IF to_regprocedure('assistant.gate_begin_pre_watch(text, text, jsonb)') IS NOT NULL THEN
        DROP FUNCTION assistant.gate_begin(text, text, jsonb);
        ALTER FUNCTION assistant.gate_begin_pre_watch(text, text, jsonb) RENAME TO gate_begin;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN GRANT EXECUTE ON FUNCTION assistant.gate_begin(text, text, jsonb) TO anon; END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN GRANT EXECUTE ON FUNCTION assistant.gate_begin(text, text, jsonb) TO authenticated; END IF;
    END IF;
    IF to_regnamespace('assistant') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS assistant.rate_check(public.assistant_token);
        DROP FUNCTION IF EXISTS assistant.wait_text(timestamptz);
        DROP FUNCTION IF EXISTS assistant.rate_limits();
        DROP FUNCTION IF EXISTS assistant.t_list_tasks(jsonb);
        DROP FUNCTION IF EXISTS assistant.t_get_last_published(jsonb);
        DROP FUNCTION IF EXISTS assistant.t_list_content_calendar(jsonb);
        DROP FUNCTION IF EXISTS assistant.arg_limit100(jsonb);
        DROP FUNCTION IF EXISTS assistant.local_ts(date, time);
        DROP FUNCTION IF EXISTS assistant.iso(timestamptz);
        DROP FUNCTION IF EXISTS assistant.person(uuid);
        IF to_regprocedure('assistant.catalog_read_pre_watch()') IS NOT NULL THEN
            DROP FUNCTION assistant.catalog_read();
            ALTER FUNCTION assistant.catalog_read_pre_watch() RENAME TO catalog_read;
        END IF;
    END IF;

    -- contenidos
    IF to_regclass('public.content_item') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS c_content_item_published_at ON public.content_item;
        DROP INDEX IF EXISTS public.content_item_published_idx;
        ALTER TABLE public.content_item DROP COLUMN IF EXISTS published_at;
    END IF;
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.content_item_published_at();
        DROP FUNCTION IF EXISTS private.content_published_guess(uuid, date, time);
        DROP FUNCTION IF EXISTS private.content_calendar_status(text);
    END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
