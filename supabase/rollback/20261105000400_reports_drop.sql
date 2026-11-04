-- Vuelta atrás de 20261105000400_reports.sql: quita agency_reports. Se puede repetir sin errores.
BEGIN;
DROP FUNCTION IF EXISTS public.agency_reports(date, date);
NOTIFY pgrst, 'reload schema';
COMMIT;
