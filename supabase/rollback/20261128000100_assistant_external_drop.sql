-- Vuelta atrás de 20261128000100_assistant_external.sql: el asistente deja de ofrecer herramientas de las conexiones. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.assistant_external_end(uuid, boolean, text);
DROP FUNCTION IF EXISTS public.assistant_external_begin(text, text, jsonb);
DROP FUNCTION IF EXISTS public.assistant_external_tools(text);
DO $$ BEGIN
    IF to_regclass('public.assistant_token') IS NOT NULL THEN DROP FUNCTION IF EXISTS private.assistant_external_catalog(public.assistant_token); END IF;
    IF to_regclass('public.connection') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS c_connection_slug ON public.connection;
        DROP INDEX IF EXISTS public.connection_slug_uniq;
        ALTER TABLE public.connection DROP COLUMN IF EXISTS slug, DROP COLUMN IF EXISTS assistant_enabled, DROP COLUMN IF EXISTS assistant_write;
    END IF;
END $$;
DROP FUNCTION IF EXISTS private.assistant_token_member(text);
DROP FUNCTION IF EXISTS private.connection_slug_biu();
DROP FUNCTION IF EXISTS private.connection_slug(uuid, text, uuid);
NOTIFY pgrst, 'reload schema';
COMMIT;
