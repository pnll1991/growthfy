-- Vuelta atrás de 20261212000100_task_ai.sql: sin «Que la haga la IA». BORRA el historial de pedidos a la IA (task_ai_run, con sus tiempos) y los
-- task.ai_requested / task.ai_canceled que sigan en la outbox (entregados o no: los tipos dejan de existir). El MCP vuelve a su catálogo anterior
-- (sin request_task_ai, cancel_task_ai, set_task_ai_status ni add_task_comment; get_task sin `ai`, list_tasks sin `ai_status`). Los comentarios que haya dejado la IA quedan.
-- Se puede repetir; si no está aplicada, no hace nada.
BEGIN;
DO $rb$ BEGIN
    IF to_regprocedure('assistant.catalog_read_pre_task_ai()') IS NOT NULL THEN
        DROP FUNCTION assistant.catalog_read();
        ALTER FUNCTION assistant.catalog_read_pre_task_ai() RENAME TO catalog_read;
    END IF;
    IF to_regprocedure('assistant.catalog_write_pre_task_ai()') IS NOT NULL THEN
        DROP FUNCTION assistant.catalog_write();
        ALTER FUNCTION assistant.catalog_write_pre_task_ai() RENAME TO catalog_write;
    END IF;
    IF to_regprocedure('assistant.t_get_task_pre_task_ai(jsonb)') IS NOT NULL THEN
        DROP FUNCTION assistant.t_get_task(jsonb);
        ALTER FUNCTION assistant.t_get_task_pre_task_ai(jsonb) RENAME TO t_get_task;
    END IF;
    IF to_regprocedure('assistant.t_list_tasks_pre_task_ai(jsonb)') IS NOT NULL THEN
        DROP FUNCTION assistant.t_list_tasks(jsonb);
        ALTER FUNCTION assistant.t_list_tasks_pre_task_ai(jsonb) RENAME TO t_list_tasks;
    END IF;
    DROP FUNCTION IF EXISTS assistant.t_set_task_ai_status(jsonb);
    DROP FUNCTION IF EXISTS assistant.t_add_task_comment(jsonb);
    DROP FUNCTION IF EXISTS assistant.t_request_task_ai(jsonb);
    DROP FUNCTION IF EXISTS assistant.t_cancel_task_ai(jsonb);
    IF to_regclass('public.task_ai_run') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS assistant.ai_run_json(public.task_ai_run, timestamptz);
        DROP FUNCTION IF EXISTS private.task_ai_report(uuid, text, text);
        DROP FUNCTION IF EXISTS public.cancel_task_ai(uuid);
        DROP FUNCTION IF EXISTS public.request_task_ai(uuid);
        DROP FUNCTION IF EXISTS private.webhook_task_ai_emit(public.task, public.task_ai_run, text);
    END IF;
    DROP FUNCTION IF EXISTS private.task_ai_task(uuid);
    DROP FUNCTION IF EXISTS private.task_ai_status_label(text);
    DROP TABLE IF EXISTS public.task_ai_run;

    IF to_regclass('private.webhook_event') IS NOT NULL THEN
        DELETE FROM private.webhook_event WHERE event_type IN ('task.ai_requested', 'task.ai_canceled');
        ALTER TABLE private.webhook_event DROP CONSTRAINT IF EXISTS webhook_event_type_check;
        ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
            'task.created', 'task.updated', 'task.overdue', 'task.approved', 'content.status_changed', 'content.scheduled', 'content.rescheduled',
            'content.unscheduled', 'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));
    END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
