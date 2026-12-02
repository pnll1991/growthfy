-- Rollback de 20261224000700_creative_studio_polish.sql (idempotente).

BEGIN;

DO $do$ BEGIN
    -- 1. Quitar RPC atómica de pack item
    DROP FUNCTION IF EXISTS public.patch_creative_pack_item(uuid, integer, jsonb);

    -- 2. Restaurar portal_payload previo (20261202000100_ga4.sql) solo si existe la base del portal
    IF to_regclass('public.share_link') IS NOT NULL AND to_regprocedure('private.portal_payload_base(public.share_link)') IS NOT NULL THEN
        EXECUTE $fn$
CREATE OR REPLACE FUNCTION private.portal_payload(p_link public.share_link) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    j jsonb := private.portal_payload_base(p_link);
    v_set public.tenant_settings := private.settings_of(p_link.tenant_id);
    v_hours boolean;
    v_period date := private.period_of(private.tenant_today(p_link.tenant_id));
BEGIN
    v_hours := v_set.enabled_modules IS NULL OR 'time' = ANY (v_set.enabled_modules);
    j := jsonb_set(j, '{agency,hours_enabled}', to_jsonb(v_hours));
    IF jsonb_typeof(j -> 'projects') = 'array' THEN
        j := jsonb_set(j, '{projects}', (
            SELECT coalesce(jsonb_agg((CASE WHEN v_hours THEN e.pr ELSE e.pr || '{"included":null,"used":null,"available":null}'::jsonb END)
                                      || jsonb_build_object('deliverables', private.portal_deliverables((e.pr ->> 'id')::uuid, v_period)) ORDER BY e.ord), '[]'::jsonb)
              FROM jsonb_array_elements(j -> 'projects') WITH ORDINALITY AS e(pr, ord)));
    END IF;
    IF jsonb_typeof(j -> 'kpis') = 'array' THEN
        j := jsonb_set(j, '{kpis}', (
            SELECT coalesce(jsonb_agg(jsonb_build_object('period', k.period, 'channel', k.channel, 'spend_cents', k.spend_cents, 'currency', k.currency,
                       'impressions', k.impressions, 'clicks', k.clicks, 'leads', k.leads, 'conversions', k.conversions, 'revenue_cents', k.revenue_cents, 'sessions', k.sessions)
                       ORDER BY k.period, k.channel), '[]'::jsonb)
              FROM public.kpi_snapshot k
             WHERE k.tenant_id = p_link.tenant_id AND k.client_id = p_link.client_id AND k.period >= private.add_months(v_period, -6) AND k.period < v_period));
    END IF;
    IF NOT v_hours AND jsonb_typeof(j #> '{proposal,items}') = 'array' THEN
        j := jsonb_set(j, '{proposal,items}', (
            SELECT coalesce(jsonb_agg(e.it || '{"hours_minutes":null}'::jsonb || CASE WHEN e.it ? 'rollover' THEN '{"rollover":null}'::jsonb ELSE '{}'::jsonb END ORDER BY e.ord), '[]'::jsonb)
              FROM jsonb_array_elements(j #> '{proposal,items}') WITH ORDINALITY AS e(it, ord)));
    END IF;
    RETURN j;
END $$;
$fn$;
        EXECUTE 'REVOKE ALL ON FUNCTION private.portal_payload(public.share_link) FROM PUBLIC';
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE 'REVOKE ALL ON FUNCTION private.portal_payload(public.share_link) FROM anon';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE 'REVOKE ALL ON FUNCTION private.portal_payload(public.share_link) FROM authenticated';
        END IF;
    END IF;

    -- 3. Restaurar content_item_biu previo y quitar columna asset_urls solo si content_item existe
    IF to_regclass('public.content_item') IS NOT NULL THEN
        EXECUTE $fn$
CREATE OR REPLACE FUNCTION private.content_item_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.title := btrim(NEW.title);
    IF NEW.project_id IS NOT NULL AND private.project_client(NEW.project_id) IS DISTINCT FROM NEW.client_id THEN
        RAISE EXCEPTION 'El proyecto es de otro cliente.' USING ERRCODE = '23514';
    END IF;
    IF private.client_write() THEN
        IF TG_OP = 'INSERT' THEN
            IF NEW.status NOT IN ('idea', 'in_progress', 'internal_review') THEN
                RAISE EXCEPTION 'Una pieza nueva arranca como idea, en producción o en revisión interna.' USING ERRCODE = '23514';
            END IF;
            NEW.sent_to_client_at := NULL; NEW.approved_at := NULL; NEW.approved_by_name := NULL;
            IF private.client_is_internal(NEW.client_id) THEN
                RAISE EXCEPTION 'El cliente interno no tiene calendario de contenidos.' USING ERRCODE = '23514';
            END IF;
        ELSE
            IF (NEW.status, NEW.sent_to_client_at, NEW.approved_at, NEW.approved_by_name)
               IS DISTINCT FROM (OLD.status, OLD.sent_to_client_at, OLD.approved_at, OLD.approved_by_name) THEN
                RAISE EXCEPTION 'El estado de una pieza cambia con set_content_status.' USING ERRCODE = '42501';
            END IF;
            IF NOT private.has_perm('contenidos:manage')
               AND (to_jsonb(NEW) - ARRAY['copy', 'asset_url']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['copy', 'asset_url']) THEN
                RAISE EXCEPTION 'Solo podés editar el texto y el link de tus piezas.' USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved' AND NEW.status = 'approved'
       AND (NEW.copy, NEW.asset_url) IS DISTINCT FROM (OLD.copy, OLD.asset_url) THEN
        NEW.status := 'internal_review'; NEW.approved_at := NULL; NEW.approved_by_name := NULL;
    END IF;
    RETURN NEW;
END $$;
$fn$;
        ALTER TABLE public.content_item
            DROP CONSTRAINT IF EXISTS content_asset_urls_https,
            DROP COLUMN IF EXISTS asset_urls;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'private') THEN
        DROP FUNCTION IF EXISTS private.https_url_array(jsonb, integer);
    END IF;

    -- 4. Restaurar creative_asset.kind previo (migrar 'logo' a 'product_ref' si hubiera filas)
    IF to_regclass('public.creative_asset') IS NOT NULL THEN
        UPDATE public.creative_asset SET kind = 'product_ref' WHERE kind = 'logo';
        ALTER TABLE public.creative_asset
            DROP CONSTRAINT IF EXISTS creative_asset_kind_check,
            ADD CONSTRAINT creative_asset_kind_check CHECK (kind IN (
                'persona', 'place', 'outfit', 'moodboard', 'product_ref'
            ));
    END IF;
END $do$;

NOTIFY pgrst, 'reload schema';

COMMIT;
