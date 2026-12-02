-- Growthfy · Estudio Creativo IA — Fase 6 (Pulido integral Producto, Velocidad, Usabilidad y UX):
--  * Extiende `creative_asset.kind` con `'logo'` para persistir logotipos oficiales e identidad visual.
--  * Suma `content_item.asset_urls` (jsonb array de hasta 20 URLs https://) para preservar todas las láminas de carruseles e historias.
--  * Actualiza `private.content_item_biu()` y `private.portal_payload()` para soportar `asset_urls` en edición, aprobación y portal público.
--  * Crea RPC atómica `public.patch_creative_pack_item(uuid, int, jsonb)` con bloqueo por fila (`FOR UPDATE`) para generación paralela sin carreras.
-- Vuelta atrás: rollback/20261224000700_creative_studio_polish_drop.sql.

BEGIN;

-- ============================================================================================================ 1. Tipo 'logo' en creative_asset
ALTER TABLE public.creative_asset
    DROP CONSTRAINT IF EXISTS creative_asset_kind_check,
    ADD CONSTRAINT creative_asset_kind_check CHECK (kind IN (
        'logo', 'persona', 'place', 'outfit', 'moodboard', 'product_ref'
    ));

-- ============================================================================================================ 2. Galería multi-lámina en content_item
CREATE OR REPLACE FUNCTION private.https_url_array(p_arr jsonb, p_max integer DEFAULT 20) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
    v_el jsonb;
    v_txt text;
BEGIN
    IF p_arr IS NULL OR jsonb_typeof(p_arr) <> 'array' OR jsonb_array_length(p_arr) > p_max THEN
        RETURN false;
    END IF;
    FOR v_el IN SELECT value FROM jsonb_array_elements(p_arr) LOOP
        IF jsonb_typeof(v_el) <> 'string' THEN RETURN false; END IF;
        v_txt := v_el #>> '{}';
        IF v_txt !~ '^https://' OR length(v_txt) > 2000 THEN RETURN false; END IF;
    END LOOP;
    RETURN true;
END $$;

ALTER TABLE public.content_item
    ADD COLUMN IF NOT EXISTS asset_urls jsonb NOT NULL DEFAULT '[]'::jsonb
        CONSTRAINT content_asset_urls_https CHECK (private.https_url_array(asset_urls, 20));

-- Sincronizar piezas previas que ya tenían asset_url individual
UPDATE public.content_item
   SET asset_urls = jsonb_build_array(asset_url)
 WHERE asset_url IS NOT NULL
   AND jsonb_array_length(asset_urls) = 0;

CREATE OR REPLACE FUNCTION private.content_item_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.title := btrim(NEW.title);
    IF NEW.asset_urls IS NULL THEN NEW.asset_urls := '[]'::jsonb; END IF;
    -- Si vienen varias láminas y asset_url quedó vacío, la primera lámina queda como portada principal
    IF NEW.asset_url IS NULL AND jsonb_typeof(NEW.asset_urls) = 'array' AND jsonb_array_length(NEW.asset_urls) > 0 THEN
        NEW.asset_url := NEW.asset_urls ->> 0;
    ELSIF NEW.asset_url IS NOT NULL AND jsonb_typeof(NEW.asset_urls) = 'array' AND jsonb_array_length(NEW.asset_urls) = 0 THEN
        NEW.asset_urls := jsonb_build_array(NEW.asset_url);
    END IF;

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
               AND (to_jsonb(NEW) - ARRAY['copy', 'asset_url', 'asset_urls']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['copy', 'asset_url', 'asset_urls']) THEN
                RAISE EXCEPTION 'Solo podés editar el texto y el link de tus piezas.' USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved' AND NEW.status = 'approved'
       AND (NEW.copy, NEW.asset_url, NEW.asset_urls) IS DISTINCT FROM (OLD.copy, OLD.asset_url, OLD.asset_urls) THEN
        NEW.status := 'internal_review'; NEW.approved_at := NULL; NEW.approved_by_name := NULL;
    END IF;
    RETURN NEW;
END $$;

-- ============================================================================================================ 3. Portal del cliente: exponer asset_urls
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
    IF jsonb_typeof(j -> 'content') = 'array' THEN
        j := jsonb_set(j, '{content}', (
            SELECT coalesce(jsonb_agg(e.ci || jsonb_build_object('asset_urls',
                       CASE
                           WHEN c.asset_urls IS NOT NULL AND jsonb_typeof(c.asset_urls) = 'array' AND jsonb_array_length(c.asset_urls) > 0 THEN c.asset_urls
                           WHEN c.asset_url IS NOT NULL THEN jsonb_build_array(c.asset_url)
                           ELSE '[]'::jsonb
                       END) ORDER BY e.ord), '[]'::jsonb)
              FROM jsonb_array_elements(j -> 'content') WITH ORDINALITY AS e(ci, ord)
              LEFT JOIN public.content_item c ON c.id = (e.ci ->> 'id')::uuid AND c.tenant_id = p_link.tenant_id));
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

-- ============================================================================================================ 4. RPC atómica para generación paralela de imágenes
CREATE OR REPLACE FUNCTION public.patch_creative_pack_item(p_pack_id uuid, p_index integer, p_patch jsonb)
RETURNS public.creative_pack
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    v_pack public.creative_pack;
    v_cur jsonb;
BEGIN
    IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
        RAISE EXCEPTION 'El parche de la pieza tiene que ser un objeto JSON.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_pack FROM public.creative_pack WHERE id = p_pack_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'No encontramos ese pack visual.' USING ERRCODE = 'P0002';
    END IF;
    IF p_index < 0 OR p_index >= jsonb_array_length(v_pack.items) THEN
        RAISE EXCEPTION 'El índice de la pieza no existe en el pack.' USING ERRCODE = '22023';
    END IF;
    v_cur := coalesce(v_pack.items -> p_index, '{}'::jsonb) || p_patch;
    UPDATE public.creative_pack
       SET items = jsonb_set(v_pack.items, ARRAY[p_index::text], v_cur, false)
     WHERE id = p_pack_id
     RETURNING * INTO v_pack;
    RETURN v_pack;
END $$;

-- ============================================================================================================ 5. Privilegios
REVOKE ALL ON FUNCTION private.https_url_array(jsonb, integer), private.portal_payload(public.share_link), public.patch_creative_pack_item(uuid, integer, jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.https_url_array(jsonb, integer), private.portal_payload(public.share_link), public.patch_creative_pack_item(uuid, integer, jsonb) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.portal_payload(public.share_link) FROM authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION private.https_url_array(jsonb, integer), public.patch_creative_pack_item(uuid, integer, jsonb) TO authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION private.https_url_array(jsonb, integer), public.patch_creative_pack_item(uuid, integer, jsonb) TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
