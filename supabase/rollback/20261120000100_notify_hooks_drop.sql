-- Vuelta atrás de 20261120000100_notify_hooks.sql: las menciones y las semanas de horas dejan de avisar por email/WhatsApp
-- (la campana sigue igual). Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regclass('public.task_comment') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_task_comment_notify ON public.task_comment; END IF;
    IF to_regclass('public.timesheet') IS NOT NULL THEN DROP TRIGGER IF EXISTS z_timesheet_notify ON public.timesheet; END IF;
END $$;
DROP FUNCTION IF EXISTS private.task_comment_notify();
DROP FUNCTION IF EXISTS private.timesheet_notify();
COMMIT;
