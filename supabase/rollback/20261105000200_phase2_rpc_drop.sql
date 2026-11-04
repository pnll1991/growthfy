-- Vuelta atrás de 20261105000200_phase2_rpc.sql: quita las RPC de Fase 2 y sus ayudantes (las tablas quedan). Se puede repetir sin errores.
BEGIN;
DROP FUNCTION IF EXISTS public.revoke_share_link(uuid);
DROP FUNCTION IF EXISTS public.create_share_link(text, uuid, uuid, text, timestamptz);
DROP FUNCTION IF EXISTS public.set_content_status(uuid, text, text);
DROP FUNCTION IF EXISTS public.duplicate_proposal(uuid);
DROP FUNCTION IF EXISTS public.reject_proposal(uuid, text);
DROP FUNCTION IF EXISTS public.accept_proposal(uuid, text, text);
DROP FUNCTION IF EXISTS public.send_proposal(uuid);
DROP FUNCTION IF EXISTS public.win_deal(uuid, double precision, boolean);
DROP FUNCTION IF EXISTS public.move_deal(uuid, text, double precision, text);
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.reject_proposal(uuid, uuid, text, boolean);
        IF to_regclass('public.deal') IS NOT NULL THEN DROP FUNCTION IF EXISTS private.client_from_deal(uuid, public.deal, text, text); END IF;
        DROP FUNCTION IF EXISTS private.convert_proposal(uuid, uuid, text, text);
        DROP FUNCTION IF EXISTS private.content_can_move(text, text);
        DROP FUNCTION IF EXISTS private.content_status_label(text);
        DROP FUNCTION IF EXISTS private.client_in_tenant(uuid, uuid);
        DROP FUNCTION IF EXISTS private.end_of_day(uuid, date);
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
