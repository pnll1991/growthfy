-- Growthfy · Estudio Creativo IA (Fase 1, docs/DATA-MODEL.md → «Estudio Creativo IA»):
--  * Extiende client_strategy con source_url (https://) y locale_variant (default 'es-AR'), actualizando save_strategy de forma retrocompatible.
--  * Nuevas tablas con RLS por tenant_id: client_product (catálogo), client_audience (públicos estructurados), content_idea (ideas y repurposing
--    en 7 formatos) y creative_job (auditoría/cuota IA escrita por la Edge Function creative-studio).
-- Vuelta atrás: rollback/20261224000100_creative_studio_phase1_drop.sql.

BEGIN;

-- ============================================================================================================ 1. Extender client_strategy
ALTER TABLE public.client_strategy
    ADD COLUMN IF NOT EXISTS source_url text CONSTRAINT strategy_source_url_https CHECK (source_url IS NULL OR private.https_url(source_url)),
    ADD COLUMN IF NOT EXISTS locale_variant text NOT NULL DEFAULT 'es-AR' CONSTRAINT strategy_locale_variant_len CHECK (length(locale_variant) BETWEEN 2 AND 16);

CREATE OR REPLACE FUNCTION private.strategy_content(j jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT coalesce(jsonb_object_agg(k, j -> k), '{}'::jsonb)
      FROM unnest(private.strategy_text_fields() || private.strategy_list_fields() || ARRAY['source_url', 'locale_variant']) k
$$;

CREATE OR REPLACE FUNCTION private.strategy_error(f jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE k text; e jsonb; x jsonb; v_share numeric := 0;
    v_lim jsonb := '{"brand_colors":12,"typography":6,"assets":20,"content_pillars":8,"channels":10,"competitors":12}';
BEGIN
    FOREACH k IN ARRAY private.strategy_text_fields() LOOP
        IF f ? k AND jsonb_typeof(f -> k) <> 'null' AND length(f ->> k) > 8000 THEN
            RETURN format('El texto de «%s» es demasiado largo (máximo 8000 caracteres).', k);
        END IF;
    END LOOP;
    IF f ? 'source_url' AND jsonb_typeof(f -> 'source_url') <> 'null' AND btrim(coalesce(f ->> 'source_url', '')) <> '' THEN
        IF NOT private.https_url(btrim(f ->> 'source_url')) THEN
            RETURN 'El link del sitio web tiene que empezar con https://';
        END IF;
    END IF;
    IF f ? 'locale_variant' AND jsonb_typeof(f -> 'locale_variant') <> 'null' AND btrim(coalesce(f ->> 'locale_variant', '')) <> '' THEN
        IF btrim(f ->> 'locale_variant') !~ '^[a-z]{2}(-[A-Za-z0-9]{2,4})?$' THEN
            RETURN 'La variante regional no es válida.';
        END IF;
    END IF;
    FOREACH k IN ARRAY private.strategy_list_fields() LOOP
        IF f ? k AND jsonb_typeof(f -> k) <> 'null' AND (jsonb_typeof(f -> k) <> 'array' OR jsonb_array_length(f -> k) > (v_lim ->> k)::int) THEN
            RETURN format('Hay demasiados elementos en «%s» (máximo %s).', k, v_lim ->> k);
        END IF;
    END LOOP;
    FOREACH k IN ARRAY private.strategy_list_fields() LOOP
        IF jsonb_typeof(f -> k) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(f -> k) z WHERE jsonb_typeof(z) <> 'object') THEN
            RETURN format('Hay elementos inválidos en «%s».', k);
        END IF;
    END LOOP;
    FOR e IN SELECT z FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f -> 'brand_colors') = 'array' THEN f -> 'brand_colors' ELSE '[]' END) z LOOP
        IF btrim(coalesce(e ->> 'name', '')) = '' THEN RETURN 'Cada color necesita un nombre.'; END IF;
        IF coalesce(e ->> 'hex', '') !~* '^#[0-9a-f]{6}$' THEN RETURN format('El color «%s» tiene que ser un hex como #15803D.', e ->> 'name'); END IF;
    END LOOP;
    FOR e IN SELECT z FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f -> 'typography') = 'array' THEN f -> 'typography' ELSE '[]' END) z LOOP
        IF btrim(coalesce(e ->> 'name', '')) = '' THEN RETURN 'Cada tipografía necesita un nombre.'; END IF;
        IF coalesce(e ->> 'url', '') <> '' AND NOT private.https_url(e ->> 'url') THEN RETURN format('El link de «%s» tiene que empezar con https://', e ->> 'name'); END IF;
    END LOOP;
    FOR e IN SELECT z FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f -> 'assets') = 'array' THEN f -> 'assets' ELSE '[]' END) z LOOP
        IF btrim(coalesce(e ->> 'label', '')) = '' OR NOT private.https_url(e ->> 'url') THEN RETURN 'Cada archivo de marca necesita un nombre y un link https://'; END IF;
    END LOOP;
    FOR e IN SELECT z FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f -> 'competitors') = 'array' THEN f -> 'competitors' ELSE '[]' END) z LOOP
        IF btrim(coalesce(e ->> 'name', '')) = '' THEN RETURN 'Cada referente necesita un nombre.'; END IF;
        IF coalesce(e ->> 'url', '') <> '' AND NOT private.https_url(e ->> 'url') THEN RETURN format('El link de «%s» tiene que empezar con https://', e ->> 'name'); END IF;
    END LOOP;
    FOR e IN SELECT z FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f -> 'content_pillars') = 'array' THEN f -> 'content_pillars' ELSE '[]' END) z LOOP
        v_share := v_share + private.json_num(e -> 'share_pct');
        IF btrim(coalesce(e ->> 'name', '')) = '' THEN RETURN 'Cada pilar necesita un nombre.'; END IF;
    END LOOP;
    IF v_share > 100 THEN RETURN format('Los pilares suman %s %%: no pueden pasar de 100 %%.', trim_scale(v_share)); END IF;
    FOR e IN SELECT z FROM jsonb_array_elements(CASE WHEN jsonb_typeof(f -> 'channels') = 'array' THEN f -> 'channels' ELSE '[]' END) z LOOP
        IF coalesce(e ->> 'channel', '') = '' THEN RETURN 'Elegí el canal de cada fila.'; END IF;
        IF NOT (e ->> 'channel') = ANY (ARRAY['instagram', 'facebook', 'tiktok', 'linkedin', 'x', 'youtube', 'blog', 'email', 'ads', 'other']) THEN
            RETURN format('El canal «%s» no es válido.', e ->> 'channel');
        END IF;
        IF e ? 'formats' AND jsonb_typeof(e -> 'formats') NOT IN ('array', 'null') THEN RETURN format('Los formatos de «%s» tienen que ser una lista.', e ->> 'channel'); END IF;
        FOR x IN SELECT z FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e -> 'formats') = 'array' THEN e -> 'formats' ELSE '[]' END) z LOOP
            IF NOT coalesce(x #>> '{}', '') = ANY (ARRAY['post', 'carousel', 'reel', 'story', 'video', 'article', 'newsletter', 'ad', 'other']) THEN
                RETURN format('El formato «%s» no es válido.', x #>> '{}');
            END IF;
        END LOOP;
        IF e ? 'frequency_per_week' AND jsonb_typeof(e -> 'frequency_per_week') <> 'null'
           AND NOT (jsonb_typeof(e -> 'frequency_per_week') = 'number' AND (e ->> 'frequency_per_week')::numeric BETWEEN 0 AND 100) THEN
            RETURN format('La frecuencia de «%s» tiene que ser un número de 0 a 100 por semana.', e ->> 'channel');
        END IF;
    END LOOP;
    RETURN '';
END $$;

CREATE OR REPLACE FUNCTION private.client_strategy_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_err text; v_changed boolean;
BEGIN
    NEW.summary := nullif(btrim(NEW.summary), ''); NEW.objectives := nullif(btrim(NEW.objectives), ''); NEW.audience := nullif(btrim(NEW.audience), '');
    NEW.value_proposition := nullif(btrim(NEW.value_proposition), ''); NEW.tone_of_voice := nullif(btrim(NEW.tone_of_voice), '');
    NEW.visual_style := nullif(btrim(NEW.visual_style), ''); NEW.dos := nullif(btrim(NEW.dos), ''); NEW.donts := nullif(btrim(NEW.donts), '');
    NEW.hashtags := nullif(btrim(NEW.hashtags), ''); NEW.notes := nullif(btrim(NEW.notes), '');
    NEW.source_url := nullif(btrim(NEW.source_url), '');
    NEW.locale_variant := coalesce(nullif(btrim(NEW.locale_variant), ''), 'es-AR');
    NEW.brand_colors := coalesce(NEW.brand_colors, '[]'); NEW.typography := coalesce(NEW.typography, '[]'); NEW.assets := coalesce(NEW.assets, '[]');
    NEW.content_pillars := coalesce(NEW.content_pillars, '[]'); NEW.channels := coalesce(NEW.channels, '[]'); NEW.competitors := coalesce(NEW.competitors, '[]');
    v_err := private.strategy_error(to_jsonb(NEW));
    IF v_err <> '' THEN RAISE EXCEPTION '%', v_err USING ERRCODE = '22023'; END IF;
    IF TG_OP = 'INSERT' THEN
        IF private.client_is_internal(NEW.client_id) THEN RAISE EXCEPTION 'El cliente interno no tiene estrategia.' USING ERRCODE = '23514'; END IF;
        IF private.client_write() THEN
            NEW.status := 'draft'; NEW.approved_at := NULL; NEW.approved_by_name := NULL; NEW.version := 1;
            NEW.updated_by := private.current_member(); NEW.updated_at := now();
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.client_id <> OLD.client_id THEN RAISE EXCEPTION 'Una estrategia no se pasa a otro cliente.' USING ERRCODE = '23514'; END IF;
    IF private.client_write() AND (NEW.status, NEW.approved_at, NEW.approved_by_name) IS DISTINCT FROM (OLD.status, OLD.approved_at, OLD.approved_by_name) THEN
        RAISE EXCEPTION 'El estado de la estrategia cambia con set_strategy_status.' USING ERRCODE = '42501';
    END IF;
    v_changed := private.strategy_content(to_jsonb(NEW)) IS DISTINCT FROM private.strategy_content(to_jsonb(OLD));
    IF private.client_write() THEN NEW.version := OLD.version; NEW.updated_by := OLD.updated_by; NEW.updated_at := OLD.updated_at; END IF;
    IF v_changed THEN
        NEW.version := OLD.version + 1; NEW.updated_at := now(); NEW.updated_by := coalesce(private.current_member(), NEW.updated_by);
        IF OLD.status = 'approved' AND NEW.status = 'approved' THEN NEW.status := 'draft'; NEW.approved_at := NULL; NEW.approved_by_name := NULL; END IF;
    ELSIF NEW.share_in_portal IS DISTINCT FROM OLD.share_in_portal THEN
        NEW.updated_at := now();
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.save_strategy(p_client_id uuid, p_fields jsonb, p_note text DEFAULT NULL) RETURNS public.client_strategy
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_s public.client_strategy; v_f jsonb; v_err text;
BEGIN
    IF NOT private.can_edit_strategy() THEN RAISE EXCEPTION 'No tenés permiso para editar la estrategia.' USING ERRCODE = '42501'; END IF;
    IF p_fields IS NULL OR jsonb_typeof(p_fields) <> 'object' THEN RAISE EXCEPTION 'Los datos de la estrategia no son válidos.' USING ERRCODE = '22023'; END IF;
    IF length(p_note) > 500 THEN RAISE EXCEPTION 'La nota puede tener hasta 500 caracteres.' USING ERRCODE = '22023'; END IF;
    IF p_client_id IS NULL OR NOT private.client_in_tenant(p_client_id, v_tenant) THEN
        RAISE EXCEPTION 'El cliente no existe o no tenés acceso.' USING ERRCODE = 'P0002';
    END IF;
    SELECT coalesce(jsonb_object_agg(k, p_fields -> k), '{}'::jsonb) INTO v_f
      FROM unnest(private.strategy_text_fields() || private.strategy_list_fields() || ARRAY['share_in_portal', 'source_url', 'locale_variant']) k WHERE p_fields ? k;
    IF v_f ? 'share_in_portal' AND jsonb_typeof(v_f -> 'share_in_portal') <> 'boolean' THEN v_f := v_f - 'share_in_portal'; END IF;
    v_err := private.strategy_error(v_f);
    IF v_err <> '' THEN RAISE EXCEPTION '%', v_err USING ERRCODE = '22023'; END IF;
    PERFORM set_config('growthfy.strategy_note', coalesce(p_note, ''), true);
    SELECT * INTO v_s FROM public.client_strategy WHERE client_id = p_client_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN
        INSERT INTO public.client_strategy SELECT * FROM jsonb_populate_record(NULL::public.client_strategy,
            v_f || jsonb_build_object('id', gen_random_uuid(), 'tenant_id', v_tenant, 'client_id', p_client_id, 'status', 'draft', 'version', 1,
                                      'updated_at', now(), 'created_at', now(),
                                      'share_in_portal', coalesce(v_f -> 'share_in_portal', 'true'::jsonb),
                                      'locale_variant', to_jsonb(coalesce(nullif(btrim(v_f ->> 'locale_variant'), ''), 'es-AR')),
                                      'brand_colors', coalesce(v_f -> 'brand_colors', '[]'), 'typography', coalesce(v_f -> 'typography', '[]'),
                                      'assets', coalesce(v_f -> 'assets', '[]'), 'content_pillars', coalesce(v_f -> 'content_pillars', '[]'),
                                      'channels', coalesce(v_f -> 'channels', '[]'), 'competitors', coalesce(v_f -> 'competitors', '[]')))
        RETURNING * INTO v_s;
    ELSE
        UPDATE public.client_strategy s
           SET (summary, objectives, audience, value_proposition, tone_of_voice, visual_style, brand_colors, typography, assets, dos, donts,
                content_pillars, channels, competitors, hashtags, notes, share_in_portal, source_url, locale_variant)
             = (SELECT r.summary, r.objectives, r.audience, r.value_proposition, r.tone_of_voice, r.visual_style, r.brand_colors, r.typography, r.assets,
                       r.dos, r.donts, r.content_pillars, r.channels, r.competitors, r.hashtags, r.notes, r.share_in_portal, r.source_url, r.locale_variant
                  FROM jsonb_populate_record(v_s, v_f) r)
         WHERE s.id = v_s.id RETURNING * INTO v_s;
    END IF;
    PERFORM set_config('growthfy.strategy_note', '', true);
    RETURN v_s;
END $$;

-- ============================================================================================================ 2. Tablas del Estudio Creativo
CREATE OR REPLACE FUNCTION private.creative_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END $$;

-- Catálogo de productos / servicios por cliente
CREATE TABLE public.client_product (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id   uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    name        text NOT NULL CONSTRAINT client_product_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 160),
    url         text CONSTRAINT client_product_url_https CHECK (url IS NULL OR private.https_url(url)),
    summary     text CONSTRAINT client_product_summary_len CHECK (length(summary) <= 2000),
    price_text  text CONSTRAINT client_product_price_len CHECK (length(price_text) <= 80),
    image_url   text CONSTRAINT client_product_image_https CHECK (image_url IS NULL OR private.https_url(image_url)),
    highlights  jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT client_product_highlights_arr CHECK (jsonb_typeof(highlights) = 'array'),
    active      boolean NOT NULL DEFAULT true,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX client_product_tenant_client_idx ON public.client_product (tenant_id, client_id);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.client_product FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client');
CREATE TRIGGER b_touch_updated_at BEFORE UPDATE ON public.client_product FOR EACH ROW EXECUTE FUNCTION private.creative_touch_updated_at();

-- Públicos objetivo estructurados (de marca o de un producto específico)
CREATE TABLE public.client_audience (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id         uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    product_id        uuid REFERENCES public.client_product(id) ON DELETE SET NULL,
    name              text NOT NULL CONSTRAINT client_audience_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 160),
    description       text CONSTRAINT client_audience_desc_len CHECK (length(description) <= 2000),
    pain_points       jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT client_audience_pains_arr CHECK (jsonb_typeof(pain_points) = 'array'),
    desired_outcomes  jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT client_audience_desires_arr CHECK (jsonb_typeof(desired_outcomes) = 'array'),
    objections        jsonb NOT NULL DEFAULT '[]'::jsonb CONSTRAINT client_audience_obj_arr CHECK (jsonb_typeof(objections) = 'array'),
    approved          boolean NOT NULL DEFAULT true,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX client_audience_tenant_client_idx ON public.client_audience (tenant_id, client_id);
CREATE INDEX client_audience_product_idx ON public.client_audience (product_id) WHERE product_id IS NOT NULL;
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.client_audience FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'product_id:client_product');
CREATE TRIGGER b_touch_updated_at BEFORE UPDATE ON public.client_audience FOR EACH ROW EXECUTE FUNCTION private.creative_touch_updated_at();

-- Ideas y repurposing multiformato (hasta 7 formatos en outputs jsonb)
CREATE TABLE public.content_idea (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id    uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    product_id   uuid REFERENCES public.client_product(id) ON DELETE SET NULL,
    audience_id  uuid REFERENCES public.client_audience(id) ON DELETE SET NULL,
    source_kind  text NOT NULL DEFAULT 'free' CONSTRAINT content_idea_source_kind_check CHECK (source_kind IN ('free', 'url', 'product', 'headline')),
    source_url   text CONSTRAINT content_idea_source_url_https CHECK (source_url IS NULL OR private.https_url(source_url)),
    angle        text NOT NULL DEFAULT 'auto' CONSTRAINT content_idea_angle_len CHECK (length(btrim(angle)) BETWEEN 1 AND 40),
    title        text NOT NULL CONSTRAINT content_idea_title_len CHECK (length(btrim(title)) BETWEEN 1 AND 240),
    brief        text CONSTRAINT content_idea_brief_len CHECK (length(brief) <= 4000),
    outputs      jsonb NOT NULL DEFAULT '{}'::jsonb CONSTRAINT content_idea_outputs_obj CHECK (jsonb_typeof(outputs) = 'object'),
    created_by   uuid REFERENCES public.member(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX content_idea_tenant_client_idx ON public.content_idea (tenant_id, client_id, created_at DESC);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.content_idea FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'product_id:client_product', 'audience_id:client_audience', 'created_by:member');
CREATE TRIGGER b_touch_updated_at BEFORE UPDATE ON public.content_idea FOR EACH ROW EXECUTE FUNCTION private.creative_touch_updated_at();

-- Auditoría y cuota de uso IA por agencia
CREATE TABLE public.creative_job (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id   uuid REFERENCES public.member(id) ON DELETE SET NULL,
    client_id   uuid REFERENCES public.client(id) ON DELETE SET NULL,
    kind        text NOT NULL CONSTRAINT creative_job_kind_check CHECK (kind IN ('research_brand', 'research_product', 'suggest_headlines', 'generate_repurpose')),
    status      text NOT NULL DEFAULT 'done' CONSTRAINT creative_job_status_check CHECK (status IN ('queued', 'running', 'done', 'error')),
    provider    text,
    model       text,
    tokens_in   integer NOT NULL DEFAULT 0,
    tokens_out  integer NOT NULL DEFAULT 0,
    error       text,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX creative_job_tenant_created_idx ON public.creative_job (tenant_id, created_at DESC);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.creative_job FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member', 'client_id:client');

-- ============================================================================================================ 3. RLS y privilegios
ALTER TABLE public.client_product  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_audience ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_idea    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.creative_job    ENABLE ROW LEVEL SECURITY;

-- client_product: lectura con clientes:view o contenidos:view; escritura con clientes:manage o contenidos:manage
CREATE POLICY client_product_read ON public.client_product FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_view_strategy()));
CREATE POLICY client_product_insert ON public.client_product FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY client_product_update ON public.client_product FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY client_product_delete ON public.client_product FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));

-- client_audience: mismos permisos que client_product
CREATE POLICY client_audience_read ON public.client_audience FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_view_strategy()));
CREATE POLICY client_audience_insert ON public.client_audience FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY client_audience_update ON public.client_audience FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY client_audience_delete ON public.client_audience FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));

-- content_idea: lectura con contenidos:view; escritura con contenidos:manage
CREATE POLICY content_idea_read ON public.content_idea FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:view')));
CREATE POLICY content_idea_insert ON public.content_idea FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY content_idea_update ON public.content_idea FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY content_idea_delete ON public.content_idea FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));

-- creative_job: solo lectura para contenidos:view o agencia:manage (escribe la Edge Function con service_role)
CREATE POLICY creative_job_read ON public.creative_job FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('contenidos:view')) OR (SELECT private.has_perm('agencia:manage'))));

REVOKE ALL ON public.client_product, public.client_audience, public.content_idea, public.creative_job FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.client_product, public.client_audience, public.content_idea, public.creative_job FROM anon';
    END IF;
END $$;
REVOKE ALL ON public.client_product, public.client_audience, public.content_idea, public.creative_job FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.client_product, public.client_audience, public.content_idea TO authenticated;
GRANT SELECT ON public.creative_job TO authenticated;
GRANT ALL ON public.client_product, public.client_audience, public.content_idea, public.creative_job TO service_role;

REVOKE ALL ON FUNCTION private.creative_touch_updated_at() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.creative_touch_updated_at() FROM anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION private.creative_touch_updated_at() TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
