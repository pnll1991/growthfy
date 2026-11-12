-- Sin OAuth: el servidor MCP se conecta solo con tokens de Growthfy (gf_pat_, y gf_ses_ para la sesión del navegador).
-- Quita los clientes, grants, códigos y refresh de OAuth, los tokens de acceso kind 'oauth' y la columna grant_id,
-- y deja assistant.gate_begin como en 20261112000100_assistant_write.sql pero sin mirar grants.
-- Vuelta atrás: rollback/20261124000100_drop_oauth_drop.sql (no restaura OAuth).
BEGIN;
DROP FUNCTION IF EXISTS public.revoke_oauth_grant(uuid);
DROP FUNCTION IF EXISTS public.list_oauth_grants();
DROP FUNCTION IF EXISTS public.oauth_revoke(text);
DROP FUNCTION IF EXISTS public.oauth_refresh(text, text);
DROP FUNCTION IF EXISTS public.oauth_exchange_code(text, text, text, text);
DROP FUNCTION IF EXISTS public.oauth_approve(text, text, text, text, text);
DROP FUNCTION IF EXISTS public.oauth_client_info(text);
DROP FUNCTION IF EXISTS public.oauth_register_client(text, text[]);

DELETE FROM public.assistant_token WHERE kind = 'oauth';

CREATE OR REPLACE FUNCTION assistant.gate_begin(p_token text, p_tool text, p_args jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_invalid jsonb := assistant.err('invalid_token', 'Token inválido o vencido.');
    v_t public.assistant_token; v_m public.member; v_tool jsonb; v_msg text; v_id uuid := gen_random_uuid();
    v_tool_name text := left(coalesce(p_tool, '(vacío)'), 60); v_write boolean;
BEGIN
    IF p_token IS NULL OR length(p_token) NOT BETWEEN 10 AND 200 THEN RETURN v_invalid; END IF;
    SELECT * INTO v_t FROM public.assistant_token WHERE token_hash = private.token_hash(p_token) FOR UPDATE;   -- el bloqueo serializa las llamadas de un mismo token
    IF NOT FOUND THEN RETURN v_invalid; END IF;
    SELECT * INTO v_m FROM public.member WHERE id = v_t.member_id;
    IF v_t.revoked_at IS NOT NULL OR v_t.expires_at <= now() OR NOT ('read' = ANY (v_t.scopes))
       OR NOT FOUND OR NOT v_m.active OR v_m.auth_user_id IS NULL THEN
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

    v_write := NOT coalesce((v_tool ->> 'read_only')::boolean, true);
    IF v_write AND NOT ('write' = ANY (v_t.scopes)) THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'write_not_allowed', 0);
        RETURN assistant.err('write_not_allowed', 'Este token es de solo lectura. Creá uno con permiso de escritura en «Conectar con IA».');
    END IF;
    IF v_write AND (SELECT count(*) FROM public.ai_audit a
                     WHERE a.token_id = v_t.id AND a.created_at >= clock_timestamp() - interval '1 hour' AND a.error_code IS DISTINCT FROM 'rate_limited'
                       AND a.tool IN (SELECT w ->> 'name' FROM jsonb_array_elements(assistant.catalog_write()) w)) >= 60 THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'rate_limited', 0);
        RETURN assistant.err('rate_limited', 'Demasiados cambios seguidos (máximo 60 por hora). Probá de nuevo más tarde.');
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

CREATE OR REPLACE VIEW public.assistant_token_public WITH (security_invoker = true) AS
    SELECT id, tenant_id, member_id, kind, label, token_prefix, scopes, expires_at, revoked_at, last_used_at, use_count, created_by, created_at
      FROM public.assistant_token;
ALTER TABLE public.assistant_token DROP CONSTRAINT IF EXISTS assistant_token_grant_check;
DROP INDEX IF EXISTS public.assistant_token_grant_idx;
ALTER TABLE public.assistant_token DROP COLUMN IF EXISTS grant_id;
ALTER TABLE public.assistant_token DROP CONSTRAINT IF EXISTS assistant_token_kind_check;
ALTER TABLE public.assistant_token ADD CONSTRAINT assistant_token_kind_check CHECK (kind IN ('personal', 'session'));

DROP TABLE IF EXISTS public.oauth_refresh, public.oauth_code, public.oauth_grant, public.oauth_client CASCADE;
DO $$ BEGIN
    IF to_regnamespace('private') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS private.oauth_issue(public.oauth_grant, text);
        DROP FUNCTION IF EXISTS private.oauth_revoke_grant(uuid);
        DROP FUNCTION IF EXISTS private.oauth_audit(uuid, uuid, text, boolean, text, text);
        DROP FUNCTION IF EXISTS private.pkce_s256(text);
        DROP FUNCTION IF EXISTS private.oauth_uri_error(text);
        DROP FUNCTION IF EXISTS private.oauth_custom_schemes();
        DROP FUNCTION IF EXISTS private.oauth_err(text, text);
    END IF;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
