-- Vuelta atrás de 20261127000100_connections.sql: borra las conexiones (con sus cuentas y tokens cifrados), saca el módulo `connections`
-- de las agencias que lo tenían en su lista y vuelve modules_for_profile a la regla anterior. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.connection_service(text, uuid, jsonb);
DROP TABLE IF EXISTS private.connection_secret;
DROP TABLE IF EXISTS public.connection_account;
DROP TABLE IF EXISTS public.connection;
DROP FUNCTION IF EXISTS private.connection_biu();
DROP FUNCTION IF EXISTS private.connection_account_biu();
DO $do$ BEGIN
    IF to_regclass('public.tenant_settings') IS NOT NULL THEN
        UPDATE public.tenant_settings SET enabled_modules = array_remove(enabled_modules, 'connections') WHERE 'connections' = ANY (enabled_modules);
    END IF;
    IF to_regprocedure('private.normalize_agency_profile(jsonb)') IS NOT NULL THEN
        EXECUTE $fn$
CREATE OR REPLACE FUNCTION private.modules_for_profile(p jsonb) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
    v jsonb := private.normalize_agency_profile(p);
    v_s text[]; v_t text; v_rec text[] := '{}';
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    v_s := ARRAY(SELECT jsonb_array_elements_text(v -> 'services'));
    v_t := v ->> 'team_size';
    IF 'content' = ANY (v_s) THEN v_rec := v_rec || ARRAY['content', 'strategy']; END IF;
    IF 'branding' = ANY (v_s) THEN v_rec := v_rec || ARRAY['strategy', 'content']; END IF;
    IF 'consulting' = ANY (v_s) THEN v_rec := v_rec || ARRAY['strategy', 'proposals', 'reports']; END IF;
    IF 'ads' = ANY (v_s) OR 'seo' = ANY (v_s) THEN v_rec := v_rec || ARRAY['reports']; END IF;
    IF 'web' = ANY (v_s) THEN v_rec := v_rec || ARRAY['proposals']; END IF;
    IF v_t = '4-10' THEN v_rec := v_rec || ARRAY['capacity']; END IF;
    IF v_t IN ('11-30', '30+') THEN v_rec := v_rec || ARRAY['capacity', 'crm', 'proposals', 'reports']; END IF;
    RETURN ARRAY['home', 'clients', 'projects', 'tasks', 'invoices', 'expenses', 'team', 'agency', 'assistant', 'import']
        || ARRAY(SELECT m.id FROM unnest(ARRAY['time', 'crm', 'proposals', 'content', 'strategy', 'capacity', 'reports']) WITH ORDINALITY AS m(id, o)
                  WHERE m.id = ANY (v_rec) ORDER BY m.o);
END $$;
        $fn$;
    END IF;
END $do$;
NOTIFY pgrst, 'reload schema';
COMMIT;
