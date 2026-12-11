BEGIN;
DROP FUNCTION IF EXISTS public.request_task_changes(uuid, bigint, text, double precision);
DROP FUNCTION IF EXISTS private.task_review_version() CASCADE;
ALTER TABLE IF EXISTS public.task DROP COLUMN IF EXISTS review_version;
NOTIFY pgrst, 'reload schema';
COMMIT;
