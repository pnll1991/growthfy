-- Vuelta atrás de 20261224000100_creative_studio_phase1.sql: elimina las tablas del Estudio Creativo IA y restaura client_strategy y save_strategy.
BEGIN;

DROP TABLE IF EXISTS public.creative_job, public.content_idea, public.client_audience, public.client_product CASCADE;

DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.creative_touch_updated_at();
    END IF;
END $$;

DO $$ BEGIN
    IF to_regclass('public.client_strategy') IS NOT NULL THEN
        ALTER TABLE public.client_strategy
            DROP COLUMN IF EXISTS source_url,
            DROP COLUMN IF EXISTS locale_variant;

        CREATE OR REPLACE FUNCTION private.strategy_content(j jsonb) RETURNS jsonb
        LANGUAGE sql IMMUTABLE SET search_path = '' AS $fn$
            SELECT coalesce(jsonb_object_agg(k, j -> k), '{}'::jsonb) FROM unnest(private.strategy_text_fields() || private.strategy_list_fields()) k
        $fn$;

        CREATE OR REPLACE FUNCTION private.strategy_error(f jsonb) RETURNS text
        LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $fn$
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
        END $fn$;

        CREATE OR REPLACE FUNCTION private.client_strategy_biu() RETURNS trigger
        LANGUAGE plpgsql SET search_path = '' AS $fn$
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
        END $fn$;

        CREATE OR REPLACE FUNCTION public.save_strategy(p_client_id uuid, p_fields jsonb, p_note text DEFAULT NULL) RETURNS public.client_strategy
        LANGUAGE plpgsql VOLATILE SET search_path = '' AS $fn$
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
        END $fn$;
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
