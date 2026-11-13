-- Growthfy · el asistente sin horas (docs/DATA-MODEL.md → «Entregables y sin horas»): si la agencia apagó el módulo Horas
-- (tenant_settings.enabled_modules sin 'time'), el servidor MCP no ofrece ni ejecuta las herramientas que dependen de horas cargadas.
--   * assistant.hours_tools()          : cuáles son (get_hours, log_hours, list_retainers_at_risk). Misma lista que assistant.HOURS_TOOLS en JS.
--   * assistant_tools_for(p_token)     : el catálogo para ese token (sin las de horas si su agencia no las usa). Un token que no sirve ve
--                                        el catálogo completo, como assistant_tools(): no revela nada y la llamada lo va a rechazar igual.
--   * assistant_call                   : la versión anterior queda como assistant.call_base; la nueva rechaza antes las herramientas de
--                                        horas (`module_off`, auditado) y delega el resto.
-- Vuelta atrás: rollback/20261130000100_assistant_hours_off_drop.sql.

BEGIN;

CREATE FUNCTION assistant.hours_tools() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT ARRAY['get_hours', 'log_hours', 'list_retainers_at_risk'] $$;

-- ¿La agencia de ese token apagó Horas? (false también si el token no sirve: ahí decide la compuerta de siempre)
CREATE FUNCTION assistant.hours_off(p_token text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce((SELECT s.enabled_modules IS NOT NULL AND NOT ('time' = ANY (s.enabled_modules))
                       FROM public.tenant_settings s WHERE s.tenant_id = (private.assistant_token_member(p_token)).tenant_id), false)
$$;

CREATE FUNCTION public.assistant_tools_for(p_token text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT CASE WHEN assistant.hours_off(p_token)
                THEN (SELECT coalesce(jsonb_agg(e ORDER BY o), '[]'::jsonb) FROM jsonb_array_elements(assistant.catalog()) WITH ORDINALITY z(e, o)
                       WHERE NOT (e ->> 'name' = ANY (assistant.hours_tools())))
                ELSE assistant.catalog() END
$$;

-- Compuerta previa: NULL si la herramienta se puede llamar; si es de horas y la agencia no las usa, deja el rechazo en la auditoría y devuelve el error.
CREATE FUNCTION assistant.hours_gate(p_token text, p_tool text, p_args jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.assistant_token;
BEGIN
    IF p_tool IS NULL OR NOT (p_tool = ANY (assistant.hours_tools())) OR NOT assistant.hours_off(p_token) THEN RETURN NULL; END IF;
    v_t := private.assistant_token_member(p_token);
    INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
    VALUES (v_t.tenant_id, v_t.member_id, v_t.id, p_tool, assistant.audit_args(coalesce(p_args, '{}'::jsonb)), false, 'module_off', 0);
    RETURN assistant.err('module_off', 'La agencia no usa el módulo Horas: no hay horas cargadas ni consumo de horas. Para ver cómo viene un proyecto usá list_deliverables.');
END $$;

ALTER FUNCTION public.assistant_call(text, text, jsonb) RENAME TO call_base;
ALTER FUNCTION public.call_base(text, text, jsonb) SET SCHEMA assistant;

-- Envoltorio SECURITY INVOKER, como el anterior: las compuertas validan y auditan; la herramienta corre como la persona.
CREATE FUNCTION public.assistant_call(p_token text, p_tool text, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_block jsonb := assistant.hours_gate(p_token, p_tool, p_args);
BEGIN
    IF v_block IS NOT NULL THEN RETURN v_block; END IF;
    RETURN assistant.call_base(p_token, p_tool, p_args);
END $$;

REVOKE ALL ON FUNCTION assistant.hours_tools(), assistant.hours_off(text), assistant.hours_gate(text, text, jsonb), assistant.call_base(text, text, jsonb),
    public.assistant_tools_for(text), public.assistant_call(text, text, jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION assistant.hours_tools(), assistant.hours_off(text) FROM anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION assistant.hours_gate(text, text, jsonb), assistant.call_base(text, text, jsonb), public.assistant_tools_for(text), public.assistant_call(text, text, jsonb) TO anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION assistant.hours_tools(), assistant.hours_off(text), assistant.hours_gate(text, text, jsonb), assistant.call_base(text, text, jsonb),
    public.assistant_tools_for(text), public.assistant_call(text, text, jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
