-- Vuelta atrás de 20261113000100_backoffice.sql: borra las visitas, las notas internas y las funciones del backoffice. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.bo_remove_admin(text);
DROP FUNCTION IF EXISTS public.bo_add_admin(text);
DROP FUNCTION IF EXISTS public.bo_admins();
DROP FUNCTION IF EXISTS public.bo_traffic(int);
DROP FUNCTION IF EXISTS public.bo_users();
DROP FUNCTION IF EXISTS public.bo_set_note(uuid, text);
DROP FUNCTION IF EXISTS public.bo_agency(uuid);
DROP FUNCTION IF EXISTS public.bo_agencies();
DROP FUNCTION IF EXISTS public.bo_overview(int);
DROP FUNCTION IF EXISTS public.track_visit(text, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS private.bo_days(int);
DROP FUNCTION IF EXISTS private.bo_guard();
DROP TABLE IF EXISTS public.tenant_note, public.site_visit;
NOTIFY pgrst, 'reload schema';
COMMIT;
