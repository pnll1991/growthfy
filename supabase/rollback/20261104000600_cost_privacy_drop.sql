-- Vuelta atrás de 20261104000600_cost_privacy.sql: quita project_usage y devuelve el SELECT de toda la tabla time_entry. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.project_usage(date, date, uuid[]);
DO $$ BEGIN
    IF to_regclass('public.time_entry') IS NOT NULL THEN
        REVOKE SELECT ON public.time_entry FROM authenticated;
        GRANT SELECT ON public.time_entry TO authenticated;
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
