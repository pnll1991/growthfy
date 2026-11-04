-- Vuelta atrás de 20261110000100_assistant.sql: borra el asistente (tokens, auditoría y funciones). ¡Borra los datos de ai_audit y assistant_token! Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.assistant_call(text, text, jsonb);
DROP FUNCTION IF EXISTS public.assistant_tools();
DROP FUNCTION IF EXISTS public.purge_ai_audit();
DROP FUNCTION IF EXISTS public.issue_assistant_session_token(uuid, int, text);
DROP FUNCTION IF EXISTS public.revoke_assistant_token(uuid);
DROP FUNCTION IF EXISTS public.create_assistant_token(text, int);
DROP VIEW IF EXISTS public.assistant_token_public;
DROP TABLE IF EXISTS public.ai_audit, public.assistant_token CASCADE;
DROP SCHEMA IF EXISTS assistant CASCADE;
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN DROP FUNCTION IF EXISTS private.token_hash(text); END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
