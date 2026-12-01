-- Vuelta atrás de 20261224000400_creative_studio_phase4.sql: elimina publish_job.
BEGIN;
DROP TABLE IF EXISTS public.publish_job CASCADE;
NOTIFY pgrst, 'reload schema';
COMMIT;
