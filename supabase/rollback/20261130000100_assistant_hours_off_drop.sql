-- Vuelta atrás de 20261130000100_assistant_hours_off.sql: assistant_call vuelve a la versión anterior y el catálogo deja de depender del módulo Horas. Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regprocedure('assistant.call_base(text, text, jsonb)') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS public.assistant_call(text, text, jsonb);
        ALTER FUNCTION assistant.call_base(text, text, jsonb) SET SCHEMA public;
        ALTER FUNCTION public.call_base(text, text, jsonb) RENAME TO assistant_call;
    END IF;
END $$;
DROP FUNCTION IF EXISTS public.assistant_tools_for(text);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'assistant') THEN
        DROP FUNCTION IF EXISTS assistant.hours_gate(text, text, jsonb);
        DROP FUNCTION IF EXISTS assistant.hours_off(text);
        DROP FUNCTION IF EXISTS assistant.hours_tools();
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
