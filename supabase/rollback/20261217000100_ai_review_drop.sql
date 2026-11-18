-- Vuelta atrás de 20261217000100_ai_review.sql: sin las alertas «terminó: revisala» / «no le llegan los avisos» ni la prueba de avisos. Borra los
-- avisos de prueba de la cola. Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regprocedure('public.test_ai_agent(uuid)') IS NULL THEN RETURN; END IF;
    DROP FUNCTION IF EXISTS public.ai_agent_test_status(uuid);
    DROP FUNCTION IF EXISTS public.test_ai_agent(uuid);
    EXECUTE $f$
CREATE OR REPLACE FUNCTION public.current_alerts() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT * FROM private.current_alerts_pre_ai() $$;
$f$;
    DELETE FROM private.webhook_event WHERE event_type = 'agent.test';
    ALTER TABLE private.webhook_event DROP CONSTRAINT IF EXISTS webhook_event_type_check;
    ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
        'task.created', 'task.updated', 'task.overdue', 'task.approved', 'task.ai_requested', 'task.ai_canceled', 'task.ai_message', 'content.status_changed',
        'content.scheduled', 'content.rescheduled', 'content.unscheduled', 'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
