BEGIN;
DROP FUNCTION IF EXISTS public.creative_image(uuid,uuid,uuid,uuid,bigint,bigint,text,text);
DROP FUNCTION IF EXISTS private.creative_item_versions() CASCADE;
-- Los campos de versión son aditivos. Se conservan para no reescribir los packs.
NOTIFY pgrst, 'reload schema';
COMMIT;
