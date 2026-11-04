-- Vuelta atrás de 20261104000500_dev_console.sql: borra la consola de desarrollo (reportes, logs y la lista de desarrolladores). Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.dev_clear_logs(timestamptz);
DROP FUNCTION IF EXISTS public.dev_update_bug_report(uuid, text, text);
DROP FUNCTION IF EXISTS public.log_client_event(text, text, text, text, jsonb);
DROP FUNCTION IF EXISTS public.submit_bug_report(text, text, jsonb);
DROP TABLE IF EXISTS public.app_log, public.bug_report;
DROP FUNCTION IF EXISTS public.is_app_developer();
DROP TABLE IF EXISTS public.app_developer;
NOTIFY pgrst, 'reload schema';
COMMIT;
