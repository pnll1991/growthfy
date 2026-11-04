-- Vuelta atrás de 20261106000100_strategy.sql: borra la estrategia de los clientes y su historial (¡con sus datos!) y sus funciones. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.restore_strategy(uuid, integer);
DROP FUNCTION IF EXISTS public.set_strategy_status(uuid, text);
DROP FUNCTION IF EXISTS public.save_strategy(uuid, jsonb, text);
DROP TABLE IF EXISTS public.strategy_revision, public.client_strategy CASCADE;
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.client_strategy_au();
        DROP FUNCTION IF EXISTS private.client_strategy_biu();
        DROP FUNCTION IF EXISTS private.can_view_strategy();
        DROP FUNCTION IF EXISTS private.can_edit_strategy();
        DROP FUNCTION IF EXISTS private.strategy_error(jsonb);
        DROP FUNCTION IF EXISTS private.json_num(jsonb);
        DROP FUNCTION IF EXISTS private.https_url(text);
        DROP FUNCTION IF EXISTS private.strategy_content(jsonb);
        DROP FUNCTION IF EXISTS private.strategy_list_fields();
        DROP FUNCTION IF EXISTS private.strategy_text_fields();
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
