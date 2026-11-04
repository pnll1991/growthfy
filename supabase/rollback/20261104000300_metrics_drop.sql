-- Vuelta atrás de 20261104000300_metrics.sql: quita agency_metrics y sus ayudantes. Se puede repetir sin errores.
BEGIN;
DROP FUNCTION IF EXISTS public.agency_metrics(date);
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.mrr(uuid, date, text, text);
        DROP FUNCTION IF EXISTS private.profitability(uuid, uuid[], date, text, text);
        DROP FUNCTION IF EXISTS private.revenue_for(public.project, date);
        DROP FUNCTION IF EXISTS private.billable_minutes(uuid, date, date);
        DROP FUNCTION IF EXISTS private.workdays(date, date);
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
