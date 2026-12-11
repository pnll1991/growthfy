BEGIN;
DROP FUNCTION IF EXISTS public.resolve_meta_publish(uuid,uuid,uuid,uuid,text,text,text,text);
DROP FUNCTION IF EXISTS public.reserve_meta_publish(uuid,uuid,uuid,uuid,uuid,text,jsonb);
DO $$ BEGIN
    IF to_regclass('public.publish_job') IS NULL THEN RETURN; END IF;
    UPDATE public.publish_job SET status = 'queued', error = 'Verificá este envío en Meta antes de repetirlo.'
        WHERE status IN ('sending','uncertain');
    ALTER TABLE public.publish_job DROP CONSTRAINT IF EXISTS publish_job_status_check,
        ADD CONSTRAINT publish_job_status_check CHECK (status IN ('queued','scheduled','published','paused','error')),
        DROP COLUMN IF EXISTS intent_hash, DROP COLUMN IF EXISTS item_revision,
        DROP COLUMN IF EXISTS reconciled_by, DROP COLUMN IF EXISTS reconciled_at;
    GRANT INSERT, UPDATE, DELETE ON public.publish_job TO authenticated;
END $$;
DROP INDEX IF EXISTS public.publish_job_sending_item;
NOTIFY pgrst, 'reload schema';
COMMIT;
