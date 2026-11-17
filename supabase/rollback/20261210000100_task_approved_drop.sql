-- Vuelta atrás de 20261210000100_task_approved.sql: sin la columna «Aprobada» ni el webhook task.approved.
-- Las tareas que estén en `approved` vuelven a `pending` («Pendiente»); se borran task.approved_at / approved_by y los task.approved que sigan
-- en la outbox (entregados o no: el tipo deja de existir). list_tasks del MCP vuelve a su catálogo anterior (`_pre_approved`).
-- Se puede repetir; si no está aplicada, no hace nada.
BEGIN;
DO $rb$ BEGIN
    -- MCP
    IF to_regprocedure('assistant.catalog_read_pre_approved()') IS NOT NULL THEN
        DROP FUNCTION assistant.catalog_read();
        ALTER FUNCTION assistant.catalog_read_pre_approved() RENAME TO catalog_read;
    END IF;

    -- webhooks
    IF to_regclass('public.task') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS zz_task_approved_created_webhook ON public.task;
        DROP TRIGGER IF EXISTS z_task_approved_webhook ON public.task;
        DROP TRIGGER IF EXISTS c_task_approval ON public.task;
    END IF;
    IF to_regclass('private.webhook_event') IS NOT NULL THEN
        DELETE FROM private.webhook_event WHERE event_type = 'task.approved';
        ALTER TABLE private.webhook_event DROP CONSTRAINT IF EXISTS webhook_event_type_check;
        ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
            'task.created', 'task.updated', 'task.overdue', 'content.status_changed', 'content.scheduled', 'content.rescheduled', 'content.unscheduled',
            'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));
    END IF;
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.webhook_task_created_approved();
        DROP FUNCTION IF EXISTS private.webhook_task_approved();
        DROP FUNCTION IF EXISTS private.webhook_task_approved_emit(public.task);
        DROP FUNCTION IF EXISTS private.task_priority_label(text);
        DROP FUNCTION IF EXISTS private.task_status_label(text);
        DROP FUNCTION IF EXISTS private.task_approval();
    END IF;

    -- tareas
    IF to_regclass('public.task') IS NOT NULL THEN
        DROP INDEX IF EXISTS public.task_approved_idx;
        -- en silencio: la vuelta atrás no es un cambio de estado de nadie (sin task.updated hacia el bot)
        PERFORM set_config('growthfy.webhooks_mute', 'on', true);
        UPDATE public.task SET status = 'pending' WHERE status = 'approved';
        PERFORM set_config('growthfy.webhooks_mute', '', true);
        ALTER TABLE public.task DROP COLUMN IF EXISTS approved_by;
        ALTER TABLE public.task DROP COLUMN IF EXISTS approved_at;
        ALTER TABLE public.task DROP CONSTRAINT IF EXISTS task_status_check;
        ALTER TABLE public.task ADD CONSTRAINT task_status_check CHECK (status IN ('pending', 'in_progress', 'review', 'done'));
    END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
