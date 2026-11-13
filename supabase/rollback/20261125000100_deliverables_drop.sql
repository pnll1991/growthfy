-- Vuelta atrás de 20261125000100_deliverables.sql: borra los entregables, vuelve current_alerts a la versión anterior (con las reglas de horas
-- siempre encendidas) y modules_for_profile a la regla con Horas como módulo base. Se puede repetir.
BEGIN;
DO $$ BEGIN
    IF to_regprocedure('private.current_alerts_hours()') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS public.current_alerts();
        ALTER FUNCTION private.current_alerts_hours() SET SCHEMA public;
        ALTER FUNCTION public.current_alerts_hours() RENAME TO current_alerts;
        REVOKE ALL ON FUNCTION public.current_alerts() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.current_alerts() TO authenticated;
    END IF;
END $$;
DROP FUNCTION IF EXISTS public.set_deliverable_done(uuid, date, integer);
DROP FUNCTION IF EXISTS private.deliverable_progress(public.project, date, date);
DROP TABLE IF EXISTS public.deliverable_log;
DROP TABLE IF EXISTS public.project_deliverable;
DO $do$ BEGIN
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
    RETURN ARRAY['home', 'clients', 'projects', 'tasks', 'time', 'invoices', 'expenses', 'team', 'agency', 'assistant', 'import']
        || ARRAY(SELECT m.id FROM unnest(ARRAY['crm', 'proposals', 'content', 'strategy', 'capacity', 'reports']) WITH ORDINALITY AS m(id, o)
                  WHERE m.id = ANY (v_rec) ORDER BY m.o);
END $$;
        $fn$;
    END IF;
END $do$;
NOTIFY pgrst, 'reload schema';
COMMIT;
