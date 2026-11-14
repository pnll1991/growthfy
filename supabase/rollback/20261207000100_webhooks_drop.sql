-- Vuelta atrás de 20261207000100_webhooks.sql: se pierde la cola de webhooks y el registro de lo ya avisado una vez. Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regclass('public.task') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS zz_task_created_webhook ON public.task;
        DROP TRIGGER IF EXISTS z_task_updated_webhook ON public.task;
        DROP INDEX IF EXISTS public.task_open_end_idx;
    END IF;
    IF to_regclass('public.content_item') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_content_item_webhook ON public.content_item; END IF;
    IF to_regclass('public.app_log') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_app_log_webhook ON public.app_log; END IF;
    IF to_regclass('public.notify_outbox') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_notify_outbox_webhook ON public.notify_outbox; END IF;
    IF to_regclass('public.arca_document') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_arca_document_webhook ON public.arca_document; END IF;
    IF to_regclass('public.connection') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_connection_webhook ON public.connection; END IF;
END $$;
DROP FUNCTION IF EXISTS public.webhook_purge();
DROP FUNCTION IF EXISTS public.webhook_mark(uuid, boolean, integer, text);
DROP FUNCTION IF EXISTS public.webhook_claim(integer, uuid[]);
DROP FUNCTION IF EXISTS public.webhook_enqueue_due(timestamptz);
DROP FUNCTION IF EXISTS private.webhook_due(timestamptz, boolean);
DROP FUNCTION IF EXISTS private.webhook_connection();
DROP FUNCTION IF EXISTS private.webhook_arca_document();
DROP FUNCTION IF EXISTS private.webhook_notify_outbox();
DROP FUNCTION IF EXISTS private.webhook_app_log();
DROP FUNCTION IF EXISTS private.webhook_content_item();
DROP FUNCTION IF EXISTS private.webhook_task_updated();
DROP FUNCTION IF EXISTS private.webhook_task_created();
DROP FUNCTION IF EXISTS private.webhook_error(text, text, uuid, uuid, text, text, text, jsonb, timestamptz);
DO $$ BEGIN
    IF to_regtype('public.task') IS NOT NULL THEN
        EXECUTE 'DROP FUNCTION IF EXISTS private.webhook_task_emit(public.task, text, jsonb, text, timestamptz, boolean)';
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.webhook_emit_safe(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz);
DROP FUNCTION IF EXISTS private.webhook_emit(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz);
DROP FUNCTION IF EXISTS private.webhook_max_attempts(integer);
DROP FUNCTION IF EXISTS private.webhook_member(uuid);
DROP FUNCTION IF EXISTS private.webhook_iso(timestamptz);
DROP FUNCTION IF EXISTS private.webhook_local_ts(uuid, date, time);
DROP FUNCTION IF EXISTS private.webhook_is_seed(text, uuid);
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP TABLE IF EXISTS private.webhook_once;
        DROP TABLE IF EXISTS private.webhook_event;
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
