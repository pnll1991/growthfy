-- Vuelta atrás de 20261104000200_rpc.sql: quita las RPC y sus ayudantes (las tablas quedan). Se puede repetir sin errores.
BEGIN;
DROP FUNCTION IF EXISTS public.create_agency(text, text);
DROP FUNCTION IF EXISTS public.effective_permissions();
DROP FUNCTION IF EXISTS public.current_context();
DROP FUNCTION IF EXISTS public.issue_invoice(uuid);
DROP FUNCTION IF EXISTS public.void_invoice(uuid, text);
DROP FUNCTION IF EXISTS public.invoice_from_period(uuid, date, boolean);
DROP FUNCTION IF EXISTS public.record_payment(uuid, date, bigint, numeric, text, text, text, uuid);
DROP FUNCTION IF EXISTS public.delete_payment(uuid);
DROP FUNCTION IF EXISTS public.apply_fee_adjustment(uuid, date, bigint, text);
DROP FUNCTION IF EXISTS public.retainer_periods(uuid, date, date);
DROP FUNCTION IF EXISTS public.set_alert_state(text, boolean, timestamptz);
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.next_invoice_number(uuid);
        DROP FUNCTION IF EXISTS private.member_by_auth(uuid);
        DROP FUNCTION IF EXISTS private.billed_invoice(uuid, date);
        DROP FUNCTION IF EXISTS private.retainer_period(public.project, date, date, numeric, numeric);
        DROP FUNCTION IF EXISTS private.elapsed_share(date, date);
        DROP FUNCTION IF EXISTS private.rollover_in(public.project, date);
        DROP FUNCTION IF EXISTS private.used_minutes(uuid, date);
        DROP FUNCTION IF EXISTS private.runs_in(date, date, date);
        DROP FUNCTION IF EXISTS private.fee_for(uuid, date);
        DROP FUNCTION IF EXISTS private.require(text, text);
        DROP FUNCTION IF EXISTS private.tenant_today(uuid);
        DROP FUNCTION IF EXISTS private.settings_of(uuid);
        DROP FUNCTION IF EXISTS private.month_name(date);
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
