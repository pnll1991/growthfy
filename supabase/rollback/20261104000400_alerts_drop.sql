-- Vuelta atrás de 20261104000400_alerts.sql: quita current_alerts y sus ayudantes (alert_state queda: es de la base). Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.current_alerts();
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.days_word(bigint);
        DROP FUNCTION IF EXISTS private.fmt_money_ar(bigint);
        DROP FUNCTION IF EXISTS private.js_round(double precision);
        DROP FUNCTION IF EXISTS private.fmt_duration(numeric);
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
