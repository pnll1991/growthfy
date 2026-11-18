-- Growthfy · el panel de una tarea se actualiza solo (Supabase Realtime): comentarios nuevos (de una persona o de un agente de IA), cambios de
-- estado o responsable y el cronómetro de la IA, sin recargar el navegador (js/modules/tasks.js → watchTask).
--   * task_comment, task y task_ai_run entran en la publicación supabase_realtime. Realtime respeta la RLS de siempre: cada persona recibe solo
--     los cambios de lo que puede ver (una tarea ajena, un comentario de una tarea que no ve: nada).
--   * REPLICA IDENTITY FULL en task_comment y task_ai_run: la app filtra por task_id, y para que un borrado también llegue filtrado Postgres
--     tiene que mandar la fila entera (son tablas chicas).
-- Si la base no tiene la publicación (Postgres local sin Supabase Realtime), no hace nada. Vuelta atrás: rollback/20261216000100_realtime_tasks_drop.sql.
BEGIN;
DO $$
DECLARE t text;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN RETURN; END IF;
    FOREACH t IN ARRAY ARRAY['task_comment', 'task', 'task_ai_run'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t) THEN
            EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
        END IF;
    END LOOP;
END $$;
ALTER TABLE public.task_comment REPLICA IDENTITY FULL;
ALTER TABLE public.task_ai_run REPLICA IDENTITY FULL;
COMMIT;
