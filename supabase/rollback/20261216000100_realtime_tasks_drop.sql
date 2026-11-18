-- Vuelta atrás de 20261216000100_realtime_tasks.sql: las tablas salen de Realtime (el panel vuelve a actualizarse solo cada 10 s). Se puede repetir.
BEGIN;
DO $$
DECLARE t text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        FOREACH t IN ARRAY ARRAY['task_comment', 'task', 'task_ai_run'] LOOP
            IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t) THEN
                EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', t);
            END IF;
        END LOOP;
    END IF;
    IF to_regclass('public.task_comment') IS NOT NULL THEN ALTER TABLE public.task_comment REPLICA IDENTITY DEFAULT; END IF;
    IF to_regclass('public.task_ai_run') IS NOT NULL THEN ALTER TABLE public.task_ai_run REPLICA IDENTITY DEFAULT; END IF;
END $$;
COMMIT;
