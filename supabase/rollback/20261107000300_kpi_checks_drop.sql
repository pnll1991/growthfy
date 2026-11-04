-- Vuelta atrás de 20261107000300_kpi_checks.sql. Se puede repetir sin errores.
BEGIN;
DO $$ BEGIN
    IF to_regclass('public.kpi_snapshot') IS NOT NULL THEN
        ALTER TABLE public.kpi_snapshot DROP CONSTRAINT IF EXISTS kpi_clicks_le_impressions, DROP CONSTRAINT IF EXISTS kpi_conversions_le_clicks;
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
