-- Vuelta atrás de 20261119000200_task_comments.sql: borra los comentarios de las tareas y vuelve current_alerts a la versión anterior
-- (sin las alertas de horas ni de menciones). Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regprocedure('private.current_alerts_base()') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS public.current_alerts();
        ALTER FUNCTION private.current_alerts_base() SET SCHEMA public;
        ALTER FUNCTION public.current_alerts_base() RENAME TO current_alerts;
        REVOKE ALL ON FUNCTION public.current_alerts() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.current_alerts() TO authenticated;
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.alert_snippet(text);
DROP TABLE IF EXISTS public.task_comment;
DROP FUNCTION IF EXISTS private.task_comment_biu();
NOTIFY pgrst, 'reload schema';
COMMIT;
