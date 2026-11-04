-- Vuelta atrás de 20261112000100_assistant_write.sql: quita las herramientas de escritura y deja el asistente de solo lectura como antes. Se puede repetir.
-- Los tokens con escritura que existan pasan a ser de solo lectura (scopes = {read}). Si la migración no está aplicada, no hace nada.
BEGIN;
DO $rb$ BEGIN
IF to_regprocedure('assistant.catalog_write()') IS NOT NULL THEN
UPDATE public.assistant_token SET scopes = ARRAY['read'] WHERE scopes <> ARRAY['read'];
DROP FUNCTION IF EXISTS public.create_assistant_token(text, int, boolean);
EXECUTE $fn$
CREATE OR REPLACE FUNCTION public.create_assistant_token(p_label text, p_expires_in_days int DEFAULT 90) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require(); v_me uuid := private.current_member(); v_m public.member;
    v_label text := btrim(coalesce(p_label, '')); v_days int := coalesce(p_expires_in_days, 90);
    v_token text; v_id uuid; v_exp timestamptz;
BEGIN
    SELECT * INTO v_m FROM public.member WHERE id = v_me AND active AND auth_user_id IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Tu usuario no puede crear tokens.' USING ERRCODE = '42501'; END IF;
    IF length(v_label) NOT BETWEEN 1 AND 60 THEN RAISE EXCEPTION 'El nombre del token necesita entre 1 y 60 caracteres.' USING ERRCODE = '22023'; END IF;
    IF v_days NOT BETWEEN 1 AND 365 THEN RAISE EXCEPTION 'La duración del token va de 1 a 365 días.' USING ERRCODE = '22023'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('assistant_token:' || v_me::text, 0));
    IF (SELECT count(*) FROM public.assistant_token t WHERE t.member_id = v_me AND t.kind = 'personal' AND t.revoked_at IS NULL AND t.expires_at > now()) >= 10 THEN
        RAISE EXCEPTION 'Ya tenés 10 tokens activos: revocá alguno antes de crear otro.' USING ERRCODE = '23514';
    END IF;
    v_token := 'gf_pat_' || private.new_token();
    v_exp := now() + make_interval(days => v_days);
    INSERT INTO public.assistant_token (tenant_id, member_id, kind, label, token_hash, token_prefix, scopes, expires_at, created_by)
    VALUES (v_tenant, v_me, 'personal', v_label, private.token_hash(v_token), left(v_token, 10), ARRAY['read'], v_exp, v_me) RETURNING id INTO v_id;
    RETURN jsonb_build_object('id', v_id, 'token', v_token, 'prefix', left(v_token, 10), 'expires_at', v_exp);
END $$;
$fn$;
REVOKE ALL ON FUNCTION public.create_assistant_token(text, int) FROM PUBLIC;
IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON FUNCTION public.create_assistant_token(text, int) FROM anon; END IF;
GRANT EXECUTE ON FUNCTION public.create_assistant_token(text, int) TO authenticated, service_role;
DROP FUNCTION assistant.catalog();
ALTER FUNCTION assistant.catalog_read() RENAME TO catalog;
DROP FUNCTION assistant.catalog_write();
EXECUTE $fn$
CREATE OR REPLACE FUNCTION assistant.gate_begin(p_token text, p_tool text, p_args jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_invalid jsonb := assistant.err('invalid_token', 'Token inválido o vencido.');
    v_t public.assistant_token; v_m public.member; v_tool jsonb; v_msg text; v_id uuid := gen_random_uuid();
    v_tool_name text := left(coalesce(p_tool, '(vacío)'), 60);
BEGIN
    IF p_token IS NULL OR length(p_token) NOT BETWEEN 10 AND 200 THEN RETURN v_invalid; END IF;
    SELECT * INTO v_t FROM public.assistant_token WHERE token_hash = private.token_hash(p_token) FOR UPDATE;   -- el bloqueo serializa las llamadas de un mismo token
    IF NOT FOUND THEN RETURN v_invalid; END IF;
    SELECT * INTO v_m FROM public.member WHERE id = v_t.member_id;
    IF v_t.revoked_at IS NOT NULL OR v_t.expires_at <= now() OR NOT ('read' = ANY (v_t.scopes))
       OR NOT FOUND OR NOT v_m.active OR v_m.auth_user_id IS NULL
       OR (v_t.grant_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.oauth_grant g WHERE g.id = v_t.grant_id AND g.revoked_at IS NOT NULL)) THEN   -- (token OAuth: el grant revocado lo mata)
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'invalid_token', 0);
        RETURN v_invalid;
    END IF;

    IF (SELECT count(*) FROM public.ai_audit a WHERE a.token_id = v_t.id AND a.created_at >= clock_timestamp() - interval '1 hour' AND a.error_code IS DISTINCT FROM 'rate_limited') >= 120
       OR (SELECT count(*) FROM public.ai_audit a WHERE a.tenant_id = v_t.tenant_id AND a.created_at >= clock_timestamp() - interval '1 day' AND a.error_code IS DISTINCT FROM 'rate_limited') >= 2000 THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'rate_limited', 0);
        RETURN assistant.err('rate_limited', 'Demasiadas consultas seguidas. Probá de nuevo más tarde.');
    END IF;

    SELECT e INTO v_tool FROM jsonb_array_elements(assistant.catalog()) e WHERE e ->> 'name' = p_tool;
    IF v_tool IS NULL THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'unknown_tool', 0);
        RETURN assistant.err('unknown_tool', 'Esa herramienta no existe.');
    END IF;
    v_msg := assistant.validate_args(v_tool -> 'input_schema', p_args);
    IF v_msg IS NOT NULL THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'invalid_args', 0);
        RETURN assistant.err('invalid_args', v_msg);
    END IF;

    INSERT INTO public.ai_audit (id, tenant_id, member_id, token_id, tool, args, ok, error_code)
    VALUES (v_id, v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'pending');
    RETURN jsonb_build_object('ok', true, 'audit_id', v_id, 'auth_user_id', v_m.auth_user_id);
END $$;
$fn$;
EXECUTE $fn$
CREATE OR REPLACE FUNCTION assistant.validate_args(p_schema jsonb, p_args jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE k text; spec jsonb; v jsonb; s text; n numeric;
BEGIN
    IF p_args IS NULL THEN RETURN NULL; END IF;
    IF jsonb_typeof(p_args) <> 'object' THEN RETURN 'Los argumentos tienen que ser un objeto JSON.'; END IF;
    IF octet_length(p_args::text) > 4096 THEN RETURN 'Los argumentos son demasiado largos.'; END IF;
    FOR k IN SELECT jsonb_object_keys(p_args) LOOP
        IF NOT (p_schema -> 'properties') ? k THEN RETURN format('Campo desconocido: «%s».', left(k, 40)); END IF;
    END LOOP;
    FOR k IN SELECT jsonb_array_elements_text(coalesce(p_schema -> 'required', '[]'::jsonb)) LOOP
        IF NOT p_args ? k OR jsonb_typeof(p_args -> k) = 'null' THEN RETURN format('Falta el campo «%s».', k); END IF;
    END LOOP;
    FOR k, spec IN SELECT key, value FROM jsonb_each(p_schema -> 'properties') LOOP
        v := p_args -> k;
        CONTINUE WHEN v IS NULL OR jsonb_typeof(v) = 'null';
        IF spec ->> 'type' = 'string' THEN
            IF jsonb_typeof(v) <> 'string' THEN RETURN format('«%s» tiene que ser texto.', k); END IF;
            s := v #>> '{}';
            IF spec ? 'minLength' AND length(s) < (spec ->> 'minLength')::int THEN RETURN format('«%s» necesita al menos %s caracteres.', k, spec ->> 'minLength'); END IF;
            IF spec ? 'maxLength' AND length(s) > (spec ->> 'maxLength')::int THEN RETURN format('«%s» puede tener hasta %s caracteres.', k, spec ->> 'maxLength'); END IF;
            IF spec ? 'enum' AND NOT (spec -> 'enum') @> to_jsonb(s) THEN RETURN format('«%s» tiene que ser uno de: %s.', k, (SELECT string_agg(e, ', ') FROM jsonb_array_elements_text(spec -> 'enum') e)); END IF;
            IF spec ? 'pattern' AND s !~ (spec ->> 'pattern') THEN RETURN format('«%s» no tiene el formato esperado.', k); END IF;
        ELSIF spec ->> 'type' = 'integer' THEN
            IF jsonb_typeof(v) <> 'number' THEN RETURN format('«%s» tiene que ser un número entero.', k); END IF;
            n := (v #>> '{}')::numeric;
            IF n <> trunc(n) THEN RETURN format('«%s» tiene que ser un número entero.', k); END IF;
            IF spec ? 'minimum' AND n < (spec ->> 'minimum')::numeric THEN RETURN format('«%s» tiene que ser al menos %s.', k, spec ->> 'minimum'); END IF;
            IF spec ? 'maximum' AND n > (spec ->> 'maximum')::numeric THEN RETURN format('«%s» puede ser como máximo %s.', k, spec ->> 'maximum'); END IF;
        END IF;
    END LOOP;
    RETURN NULL;
END $$;
$fn$;
EXECUTE $fn$
CREATE OR REPLACE FUNCTION public.assistant_call(p_token text, p_tool text, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_gate jsonb; v_prev_role text := coalesce(current_setting('role', true), 'none'); v_prev_claims text := coalesce(current_setting('request.jwt.claims', true), '');
    v_data jsonb; v_state text; v_msg text; v_code text; v_capped jsonb; v_audit uuid;
BEGIN
    v_gate := assistant.gate_begin(p_token, p_tool, coalesce(p_args, '{}'::jsonb));
    IF NOT (v_gate ->> 'ok')::boolean THEN RETURN v_gate; END IF;
    v_audit := (v_gate ->> 'audit_id')::uuid;
    BEGIN
        PERFORM set_config('request.jwt.claims', json_build_object('sub', v_gate ->> 'auth_user_id', 'role', 'authenticated')::text, true);
        PERFORM set_config('role', 'authenticated', true);
        EXECUTE format('SELECT assistant.%I($1)', 't_' || p_tool) INTO v_data USING coalesce(p_args, '{}'::jsonb);
        PERFORM set_config('role', v_prev_role, true);
        PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
        PERFORM set_config('role', v_prev_role, true);
        PERFORM set_config('request.jwt.claims', v_prev_claims, true);
        v_data := NULL;
    END;
    IF v_state IS NOT NULL THEN
        v_code := CASE WHEN v_state = '42501' THEN 'forbidden' WHEN v_state = 'P0002' THEN 'not_found' WHEN v_state = 'AF409' THEN 'ambiguous'
                       WHEN v_state IN ('22023', '22007', '22008', '22P02', '22003') THEN 'invalid_args' ELSE 'internal_error' END;
        IF v_code = 'forbidden' AND v_msg NOT LIKE 'No tenés permiso para %' THEN v_msg := 'No tenés permiso para esa consulta.'; END IF;
        IF v_code IN ('invalid_args') AND v_state <> '22023' THEN v_msg := 'Los argumentos no son válidos.'; END IF;
        IF v_code = 'internal_error' THEN v_msg := 'No se pudo completar la consulta.'; END IF;
        PERFORM assistant.gate_end(v_audit, false, v_code, NULL);
        RETURN assistant.err(v_code, v_msg);
    END IF;
    v_capped := assistant.cap(v_data);
    PERFORM assistant.gate_end(v_audit, true, NULL, (v_capped ->> 'rows')::int);
    RETURN jsonb_build_object('ok', true, 'data', v_capped -> 'data');
END $$;
$fn$;
DROP FUNCTION IF EXISTS assistant.t_create_deal(jsonb), assistant.t_create_task(jsonb), assistant.t_create_retainer_invoice(jsonb), assistant.t_create_invoice(jsonb),
    assistant.t_log_hours(jsonb), assistant.t_create_project(jsonb), assistant.t_update_client(jsonb), assistant.t_create_client(jsonb),
    assistant.resolve_project(text, uuid), assistant.resolve_client(text), assistant.resolve_member(text), assistant.validate_obj(jsonb, jsonb, text);
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant FROM PUBLIC;
IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant FROM anon;
    GRANT EXECUTE ON FUNCTION assistant.gate_begin(text, text, jsonb), assistant.gate_end(uuid, boolean, text, int), assistant.cap(jsonb), assistant.err(text, text) TO anon;
END IF;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO authenticated, service_role;
END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
