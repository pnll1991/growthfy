-- Growthfy · Fase 3a, estrategia de cliente (docs/DATA-MODEL.md → «Estrategia de cliente»): client_strategy (una por cliente), strategy_revision
-- (historial: la versión anterior en cada cambio de contenido, últimas 50 por cliente) y las RPC save_strategy, set_strategy_status, restore_strategy.
--
--  * Permisos: ver con clientes:view o contenidos:view; editar con clientes:manage o contenidos:manage (sin permisos nuevos).
--  * Validación (private.strategy_error) con las mismas reglas y textos que strategyError de js/data/strategy.js, más canales y formatos válidos;
--    corre en un disparador, así que vale también para escrituras directas.
--  * version, updated_at, updated_by, el estado y la aprobación los maneja la base: el estado solo cambia con set_strategy_status (o el portal);
--    si cambia el contenido de una aprobada, vuelve a borrador.
-- Vuelta atrás: rollback/20261106000100_strategy_drop.sql.

BEGIN;

CREATE TABLE public.client_strategy (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id         uuid NOT NULL UNIQUE REFERENCES public.client(id) ON DELETE CASCADE,
    status            text NOT NULL DEFAULT 'draft' CONSTRAINT strategy_status_check CHECK (status IN ('draft', 'in_review', 'approved')),
    approved_at       timestamptz,
    approved_by_name  text CONSTRAINT strategy_approved_by_len CHECK (length(approved_by_name) <= 120),
    summary           text, objectives text, audience text, value_proposition text, tone_of_voice text, visual_style text,
    brand_colors      jsonb NOT NULL DEFAULT '[]'::jsonb,
    typography        jsonb NOT NULL DEFAULT '[]'::jsonb,
    assets            jsonb NOT NULL DEFAULT '[]'::jsonb,
    dos               text, donts text,
    content_pillars   jsonb NOT NULL DEFAULT '[]'::jsonb,
    channels          jsonb NOT NULL DEFAULT '[]'::jsonb,
    competitors       jsonb NOT NULL DEFAULT '[]'::jsonb,
    hashtags          text, notes text,
    version           integer NOT NULL DEFAULT 1 CONSTRAINT strategy_version_check CHECK (version >= 1),
    updated_by        uuid REFERENCES public.member(id) ON DELETE SET NULL,
    updated_at        timestamptz NOT NULL DEFAULT now(),
    share_in_portal   boolean NOT NULL DEFAULT true,
    created_at        timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT strategy_lists_are_arrays CHECK (jsonb_typeof(brand_colors) = 'array' AND jsonb_typeof(typography) = 'array' AND jsonb_typeof(assets) = 'array'
                                                AND jsonb_typeof(content_pillars) = 'array' AND jsonb_typeof(channels) = 'array' AND jsonb_typeof(competitors) = 'array')
);
CREATE INDEX client_strategy_tenant_idx ON public.client_strategy (tenant_id);

CREATE TABLE public.strategy_revision (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id  uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    version    integer NOT NULL,
    snapshot   jsonb NOT NULL,
    member_id  uuid REFERENCES public.member(id) ON DELETE SET NULL,
    note       text CONSTRAINT strategy_revision_note_len CHECK (length(note) <= 500),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT strategy_revision_uniq UNIQUE (client_id, version)
);

-- ============================================================================================================ ayudantes
CREATE OR REPLACE FUNCTION private.strategy_text_fields() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT ARRAY['summary', 'objectives', 'audience', 'value_proposition', 'tone_of_voice', 'visual_style', 'dos', 'donts', 'hashtags', 'notes']
$$;
CREATE OR REPLACE FUNCTION private.strategy_list_fields() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT ARRAY['brand_colors', 'typography', 'assets', 'content_pillars', 'channels', 'competitors'] $$;
-- Campos de contenido (lo que versiona): textos + listas.
CREATE OR REPLACE FUNCTION private.strategy_content(j jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT coalesce(jsonb_object_agg(k, j -> k), '{}'::jsonb) FROM unnest(private.strategy_text_fields() || private.strategy_list_fields()) k
$$;
CREATE OR REPLACE FUNCTION private.https_url(v text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT coalesce(v ~ '^https://[^\s/?#@]+(\.[^\s/?#@]+)*(:\d+)?([/?#]\S*)?$', false) $$;
CREATE OR REPLACE FUNCTION private.json_num(v jsonb) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE WHEN jsonb_typeof(v) = 'number' THEN (v #>> '{}')::numeric
                WHEN jsonb_typeof(v) = 'string' AND btrim(v #>> '{}') ~ '^-?\d+(\.\d+)?$' THEN btrim(v #>> '{}')::numeric ELSE 0 END
$$;
-- strategyError (js/data/strategy.js): '' o el mensaje. Además: cada canal y cada formato tienen que ser de content_item.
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

CREATE OR REPLACE FUNCTION private.can_edit_strategy() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT private.has_perm('clientes:manage') OR private.has_perm('contenidos:manage') $$;
CREATE OR REPLACE FUNCTION private.can_view_strategy() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT private.has_perm('clientes:view') OR private.has_perm('contenidos:view') $$;

-- ============================================================================================================ disparadores
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.client_strategy FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'updated_by:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.strategy_revision FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'member_id:member');

-- Validación, normalización y versión. Un cambio de contenido sube la versión (y una aprobada vuelve a borrador); el estado solo lo cambian las RPC.
CREATE OR REPLACE FUNCTION private.client_strategy_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_err text; v_changed boolean;
BEGIN
    NEW.summary := nullif(btrim(NEW.summary), ''); NEW.objectives := nullif(btrim(NEW.objectives), ''); NEW.audience := nullif(btrim(NEW.audience), '');
    NEW.value_proposition := nullif(btrim(NEW.value_proposition), ''); NEW.tone_of_voice := nullif(btrim(NEW.tone_of_voice), '');
    NEW.visual_style := nullif(btrim(NEW.visual_style), ''); NEW.dos := nullif(btrim(NEW.dos), ''); NEW.donts := nullif(btrim(NEW.donts), '');
    NEW.hashtags := nullif(btrim(NEW.hashtags), ''); NEW.notes := nullif(btrim(NEW.notes), '');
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
CREATE TRIGGER b_client_strategy_biu BEFORE INSERT OR UPDATE ON public.client_strategy FOR EACH ROW EXECUTE FUNCTION private.client_strategy_biu();

-- Historial: la fila completa anterior a cada cambio de contenido (nota opcional de save_strategy / restore_strategy); últimas 50 por cliente.
CREATE OR REPLACE FUNCTION private.client_strategy_au() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF NEW.version <> OLD.version THEN
        INSERT INTO public.strategy_revision (tenant_id, client_id, version, snapshot, member_id, note)
        VALUES (OLD.tenant_id, OLD.client_id, OLD.version, to_jsonb(OLD), NEW.updated_by, nullif(left(btrim(coalesce(current_setting('growthfy.strategy_note', true), '')), 500), ''))
        ON CONFLICT (client_id, version) DO UPDATE SET snapshot = EXCLUDED.snapshot, member_id = EXCLUDED.member_id, note = EXCLUDED.note, created_at = now();
        DELETE FROM public.strategy_revision r WHERE r.client_id = NEW.client_id
           AND r.id NOT IN (SELECT x.id FROM public.strategy_revision x WHERE x.client_id = NEW.client_id ORDER BY x.version DESC LIMIT 50);
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER c_client_strategy_au AFTER UPDATE ON public.client_strategy FOR EACH ROW EXECUTE FUNCTION private.client_strategy_au();

-- ============================================================================================================ RPC
-- Upsert validado. p_fields: cualquiera de los campos de contenido y share_in_portal (lo demás se ignora). p_note queda en el historial.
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
      FROM unnest(private.strategy_text_fields() || private.strategy_list_fields() || ARRAY['share_in_portal']) k WHERE p_fields ? k;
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
                                      'brand_colors', coalesce(v_f -> 'brand_colors', '[]'), 'typography', coalesce(v_f -> 'typography', '[]'),
                                      'assets', coalesce(v_f -> 'assets', '[]'), 'content_pillars', coalesce(v_f -> 'content_pillars', '[]'),
                                      'channels', coalesce(v_f -> 'channels', '[]'), 'competitors', coalesce(v_f -> 'competitors', '[]')))
        RETURNING * INTO v_s;
    ELSE
        UPDATE public.client_strategy s
           SET (summary, objectives, audience, value_proposition, tone_of_voice, visual_style, brand_colors, typography, assets, dos, donts,
                content_pillars, channels, competitors, hashtags, notes, share_in_portal)
             = (SELECT r.summary, r.objectives, r.audience, r.value_proposition, r.tone_of_voice, r.visual_style, r.brand_colors, r.typography, r.assets,
                       r.dos, r.donts, r.content_pillars, r.channels, r.competitors, r.hashtags, r.notes, r.share_in_portal
                  FROM jsonb_populate_record(v_s, v_f) r)
         WHERE s.id = v_s.id RETURNING * INTO v_s;
    END IF;
    PERFORM set_config('growthfy.strategy_note', '', true);
    RETURN v_s;
END $$;

-- draft / in_review (enviada al cliente) / approved (approved_by_name = quien llama).
CREATE OR REPLACE FUNCTION public.set_strategy_status(p_client_id uuid, p_status text) RETURNS public.client_strategy
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_s public.client_strategy;
BEGIN
    IF NOT private.can_edit_strategy() THEN RAISE EXCEPTION 'No tenés permiso para editar la estrategia.' USING ERRCODE = '42501'; END IF;
    IF p_status IS NULL OR p_status NOT IN ('draft', 'in_review', 'approved') THEN RAISE EXCEPTION 'Estado de estrategia inválido.' USING ERRCODE = '22023'; END IF;
    SELECT * INTO v_s FROM public.client_strategy WHERE client_id = p_client_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'El cliente todavía no tiene estrategia.' USING ERRCODE = 'P0002'; END IF;
    IF v_s.status = p_status THEN RETURN v_s; END IF;
    PERFORM private.rpc(true);
    UPDATE public.client_strategy
       SET status = p_status,
           approved_at = CASE WHEN p_status = 'approved' THEN now() END,
           approved_by_name = CASE WHEN p_status = 'approved' THEN (private.member_row(private.current_member())).name END
     WHERE id = v_s.id RETURNING * INTO v_s;
    PERFORM private.rpc(false);
    RETURN v_s;
END $$;

-- Vuelve al contenido de una versión del historial (crea una versión nueva; una aprobada vuelve a borrador).
CREATE OR REPLACE FUNCTION public.restore_strategy(p_client_id uuid, p_version int) RETURNS public.client_strategy
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_snap jsonb;
BEGIN
    IF NOT private.can_edit_strategy() THEN RAISE EXCEPTION 'No tenés permiso para editar la estrategia.' USING ERRCODE = '42501'; END IF;
    SELECT r.snapshot INTO v_snap FROM public.strategy_revision r WHERE r.client_id = p_client_id AND r.tenant_id = v_tenant AND r.version = p_version;
    IF NOT FOUND THEN RAISE EXCEPTION 'Esa versión no está en el historial.' USING ERRCODE = 'P0002'; END IF;
    RETURN public.save_strategy(p_client_id, private.strategy_content(v_snap), 'Restaurada la versión ' || p_version);
END $$;

-- ============================================================================================================ RLS
ALTER TABLE public.client_strategy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.strategy_revision ENABLE ROW LEVEL SECURITY;
CREATE POLICY strategy_read ON public.client_strategy FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_view_strategy()));
CREATE POLICY strategy_insert ON public.client_strategy FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY strategy_update ON public.client_strategy FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY strategy_delete ON public.client_strategy FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_edit_strategy()));
CREATE POLICY strategy_revision_read ON public.strategy_revision FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.can_view_strategy()));

REVOKE ALL ON public.client_strategy, public.strategy_revision FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.client_strategy, public.strategy_revision FROM anon'; END IF;
END $$;
REVOKE ALL ON public.client_strategy, public.strategy_revision FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.client_strategy TO authenticated;
GRANT SELECT ON public.strategy_revision TO authenticated;
GRANT ALL ON public.client_strategy, public.strategy_revision TO service_role;

DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f'
                AND NOT (n.nspname = 'public' AND p.proname IN ('portal_get', 'portal_act')) LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.save_strategy(uuid, jsonb, text), public.set_strategy_status(uuid, text), public.restore_strategy(uuid, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION private.strategy_text_fields(), private.strategy_list_fields(), private.strategy_content(jsonb), private.https_url(text),
    private.json_num(jsonb), private.strategy_error(jsonb), private.can_edit_strategy(), private.can_view_strategy() TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
