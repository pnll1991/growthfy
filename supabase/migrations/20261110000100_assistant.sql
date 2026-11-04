-- Growthfy · Asistente con IA: servidor MCP de solo lectura (docs/DATA-MODEL.md → «Asistente con IA», docs/ASSISTANT.md).
-- Toda la seguridad vive en la base: el servidor MCP (Edge Function) solo llama a assistant_call con el token de la persona. Dentro, la herramienta corre COMO
-- esa persona (rol `authenticated` + request.jwt.claims con su auth_user_id), así que RLS y private.has_perm aplican solos. Nunca se lee con la clave de servicio.
--
--  * Tablas assistant_token (solo el hash SHA-256 del token) y ai_audit (una fila por llamada, también las rechazadas), vista assistant_token_public.
--  * RPC: create_assistant_token, revoke_assistant_token, issue_assistant_session_token (SOLO service_role), assistant_tools (catálogo), assistant_call.
--  * Postgres no deja cambiar de rol dentro de una función SECURITY DEFINER («cannot set parameter "role" within security-definer function»), así que assistant_call
--    es un envoltorio SECURITY INVOKER sin acceso a datos: llama a dos compuertas SECURITY DEFINER (assistant.gate_begin valida token, límites, herramienta y
--    argumentos y deja la fila de auditoría; assistant.gate_end la cierra), cambia al rol de la persona solo para ejecutar la herramienta (función SECURITY INVOKER
--    del esquema `assistant`) y vuelve al rol de quien llamó. El esquema `assistant` no está expuesto por la API; anon solo ejecuta las compuertas y `cap`.
--  * Las herramientas reutilizan la lógica existente (agency_metrics, retainer_periods, current_alerts, tablas bajo RLS): no repiten fórmulas.
-- Retención de ai_audit: public.purge_ai_audit() borra lo de más de 90 días (service_role; pg_cron o la CLI la llaman; no hace falta cron en local).
-- Vuelta atrás: rollback/20261110000100_assistant_drop.sql.

BEGIN;

CREATE SCHEMA assistant;
REVOKE ALL ON SCHEMA assistant FROM PUBLIC;
GRANT USAGE ON SCHEMA assistant TO anon, authenticated, service_role;

-- ============================================================================================================ tablas
CREATE TABLE public.assistant_token (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id    uuid NOT NULL REFERENCES public.member(id) ON DELETE CASCADE,
    kind         text NOT NULL CONSTRAINT assistant_token_kind_check CHECK (kind IN ('personal', 'session')),
    label        text NOT NULL CONSTRAINT assistant_token_label_len CHECK (length(btrim(label)) BETWEEN 1 AND 60),
    token_hash   text NOT NULL UNIQUE CONSTRAINT assistant_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    token_prefix text NOT NULL CONSTRAINT assistant_token_prefix_len CHECK (length(token_prefix) = 10),
    scopes       text[] NOT NULL DEFAULT ARRAY['read'] CONSTRAINT assistant_token_scopes_check CHECK (cardinality(scopes) >= 1 AND scopes <@ ARRAY['read', 'write']),
    expires_at   timestamptz NOT NULL,
    revoked_at   timestamptz,
    last_used_at timestamptz,
    use_count    integer NOT NULL DEFAULT 0 CONSTRAINT assistant_token_use_count_check CHECK (use_count >= 0),
    created_by   uuid REFERENCES public.member(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT assistant_token_max_life CHECK (expires_at <= created_at + CASE kind WHEN 'personal' THEN interval '365 days' ELSE interval '1 hour' END)
);
CREATE INDEX assistant_token_member_idx ON public.assistant_token (member_id, expires_at);
CREATE INDEX assistant_token_tenant_idx ON public.assistant_token (tenant_id);

CREATE TABLE public.ai_audit (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id   uuid NOT NULL REFERENCES public.member(id) ON DELETE CASCADE,
    token_id    uuid REFERENCES public.assistant_token(id) ON DELETE SET NULL,
    tool        text NOT NULL CONSTRAINT ai_audit_tool_len CHECK (length(tool) <= 60),
    args        jsonb NOT NULL DEFAULT '{}'::jsonb,
    ok          boolean NOT NULL,
    error_code  text,
    duration_ms integer,
    rows        integer,
    created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ai_audit_token_idx ON public.ai_audit (token_id, created_at);
CREATE INDEX ai_audit_tenant_idx ON public.ai_audit (tenant_id, created_at);
CREATE INDEX ai_audit_member_idx ON public.ai_audit (member_id, created_at DESC);

CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.assistant_token FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member', 'created_by:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.ai_audit FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member', 'token_id:assistant_token');

-- RLS: cada persona ve (y revoca, por RPC) lo suyo; equipo:manage ve lo de toda la agencia. Nadie escribe desde el navegador: no hay privilegios de escritura.
ALTER TABLE public.assistant_token ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_audit ENABLE ROW LEVEL SECURITY;
CREATE POLICY assistant_token_read ON public.assistant_token FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (member_id = (SELECT private.current_member()) OR (SELECT private.has_perm('equipo:manage'))));
CREATE POLICY ai_audit_read ON public.ai_audit FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (member_id = (SELECT private.current_member()) OR (SELECT private.has_perm('equipo:manage'))));

REVOKE ALL ON public.assistant_token, public.ai_audit FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.assistant_token, public.ai_audit FROM anon'; END IF;
END $$;
REVOKE ALL ON public.assistant_token, public.ai_audit FROM authenticated;
-- sin token_hash: ni la tabla ni la vista lo exponen
GRANT SELECT (id, tenant_id, member_id, kind, label, token_prefix, scopes, expires_at, revoked_at, last_used_at, use_count, created_by, created_at) ON public.assistant_token TO authenticated;
GRANT SELECT ON public.ai_audit TO authenticated;
GRANT ALL ON public.assistant_token, public.ai_audit TO service_role;

CREATE VIEW public.assistant_token_public WITH (security_invoker = true) AS
    SELECT id, tenant_id, member_id, kind, label, token_prefix, scopes, expires_at, revoked_at, last_used_at, use_count, created_by, created_at
      FROM public.assistant_token;
REVOKE ALL ON public.assistant_token_public FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.assistant_token_public FROM anon'; END IF;
END $$;
GRANT SELECT ON public.assistant_token_public TO authenticated;
GRANT ALL ON public.assistant_token_public TO service_role;

-- ============================================================================================================ tokens
CREATE OR REPLACE FUNCTION private.token_hash(p_token text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex') $$;

-- Token personal de quien llama. Devuelve el token en claro UNA sola vez. Máximo 10 activos por persona; por defecto 90 días, hasta 365.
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

CREATE OR REPLACE FUNCTION public.revoke_assistant_token(p_id uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_me uuid := private.current_member(); v_t public.assistant_token;
BEGIN
    SELECT * INTO v_t FROM public.assistant_token WHERE id = p_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND OR (v_t.member_id <> v_me AND NOT private.has_perm('equipo:manage')) THEN
        RAISE EXCEPTION 'El token no existe o no tenés acceso.' USING ERRCODE = 'P0002';
    END IF;
    UPDATE public.assistant_token SET revoked_at = coalesce(revoked_at, now()) WHERE id = v_t.id;
END $$;

-- SOLO service_role (el backend de un bot): token `session` de vida corta a nombre de una persona (máx. 3600 s). Sin EXECUTE para anon ni authenticated.
CREATE OR REPLACE FUNCTION public.issue_assistant_session_token(p_member_id uuid, p_ttl_seconds int DEFAULT 300, p_label text DEFAULT 'bot') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_m public.member; v_ttl int := coalesce(p_ttl_seconds, 300); v_label text := btrim(coalesce(p_label, 'bot')); v_token text; v_exp timestamptz;
BEGIN
    IF v_ttl NOT BETWEEN 1 AND 3600 THEN RAISE EXCEPTION 'La vida de un token de sesión va de 1 a 3600 segundos.' USING ERRCODE = '22023'; END IF;
    IF length(v_label) NOT BETWEEN 1 AND 60 THEN RAISE EXCEPTION 'El nombre del token necesita entre 1 y 60 caracteres.' USING ERRCODE = '22023'; END IF;
    SELECT * INTO v_m FROM public.member WHERE id = p_member_id AND active AND auth_user_id IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'La persona no existe, está inactiva o no aceptó la invitación.' USING ERRCODE = 'P0002'; END IF;
    v_token := 'gf_ses_' || private.new_token();
    v_exp := now() + make_interval(secs => v_ttl);
    INSERT INTO public.assistant_token (tenant_id, member_id, kind, label, token_hash, token_prefix, scopes, expires_at, created_by)
    VALUES (v_m.tenant_id, v_m.id, 'session', v_label, private.token_hash(v_token), left(v_token, 10), ARRAY['read'], v_exp, v_m.id);
    RETURN jsonb_build_object('token', v_token, 'expires_at', v_exp);
END $$;

-- Retención: ai_audit se conserva 90 días. Devuelve cuántas filas borró. La llaman pg_cron / la CLI con service_role.
CREATE OR REPLACE FUNCTION public.purge_ai_audit() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer;
BEGIN
    DELETE FROM public.ai_audit WHERE created_at < now() - interval '90 days';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END $$;

-- ============================================================================================================ catálogo y validación
CREATE OR REPLACE FUNCTION assistant.catalog() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
SELECT $json$[
 {"name":"get_agency_summary","title":"Resumen de la agencia","description":"Usala para preguntas sobre cómo va la agencia en un mes: MRR, ingresos y margen a la fecha, por cobrar y vencido, utilización y churn.",
  "input_schema":{"type":"object","properties":{"month":{"type":"string","pattern":"^\\d{4}-(0[1-9]|1[0-2])$","description":"Mes AAAA-MM; por defecto el mes actual."}},"additionalProperties":false},
  "read_only":true,"requires":["finanzas:view"]},
 {"name":"list_retainers_at_risk","title":"Retainers en riesgo","description":"Usala para saber qué retainers están consumiendo más horas de las previstas en un mes: horas usadas y disponibles, consumo y ritmo.",
  "input_schema":{"type":"object","properties":{"month":{"type":"string","pattern":"^\\d{4}-(0[1-9]|1[0-2])$","description":"Mes AAAA-MM; por defecto el actual."},"limit":{"type":"integer","minimum":1,"maximum":50,"description":"Cantidad máxima (20 por defecto)."}},"additionalProperties":false},
  "read_only":true,"requires":["proyectos:view"]},
 {"name":"list_overdue_invoices","title":"Facturas vencidas","description":"Usala para saber qué facturas emitidas están vencidas y sin cobrar: número, cliente, vencimiento, días de atraso y saldo.",
  "input_schema":{"type":"object","properties":{"limit":{"type":"integer","minimum":1,"maximum":50,"description":"Cantidad máxima (20 por defecto)."}},"additionalProperties":false},
  "read_only":true,"requires":["facturacion:view"]},
 {"name":"get_hours","title":"Horas cargadas","description":"Usala para saber cuántas horas se cargaron entre dos fechas, agrupadas por persona, cliente o proyecto. Sin permiso para ver las de todo el equipo, solo las propias.",
  "input_schema":{"type":"object","properties":{"from":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Desde AAAA-MM-DD."},"to":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Hasta AAAA-MM-DD (inclusive)."},"group_by":{"type":"string","enum":["member","client","project"],"description":"Cómo agrupar."}},"required":["from","to","group_by"],"additionalProperties":false},
  "read_only":true,"requires":["horas:view_all"]},
 {"name":"get_pipeline_summary","title":"Pipeline comercial","description":"Usala para saber cómo está el pipeline de ventas: oportunidades abiertas por etapa, ponderado (mensual y única vez por separado) y ganadas y perdidas de los últimos 90 días.",
  "input_schema":{"type":"object","properties":{},"additionalProperties":false},
  "read_only":true,"requires":["crm:view"]},
 {"name":"list_content_waiting_client","title":"Contenidos esperando al cliente","description":"Usala para saber qué piezas de contenido están esperando la aprobación de un cliente y hace cuántos días.",
  "input_schema":{"type":"object","properties":{"limit":{"type":"integer","minimum":1,"maximum":50,"description":"Cantidad máxima (20 por defecto)."}},"additionalProperties":false},
  "read_only":true,"requires":["contenidos:view"]},
 {"name":"list_alerts","title":"Alertas","description":"Usala para saber qué alertas tiene la persona ahora (horas, facturas, contratos, oportunidades, contenidos).",
  "input_schema":{"type":"object","properties":{"limit":{"type":"integer","minimum":1,"maximum":50,"description":"Cantidad máxima (20 por defecto)."}},"additionalProperties":false},
  "read_only":true,"requires":[]},
 {"name":"get_my_day","title":"Mi día","description":"Usala para preguntas del tipo «qué tengo hoy»: mis tareas que vencen en los próximos 7 días, mis horas de la semana contra mi capacidad y mis alertas.",
  "input_schema":{"type":"object","properties":{},"additionalProperties":false},
  "read_only":true,"requires":[]},
 {"name":"search_clients","title":"Buscar clientes","description":"Usala para encontrar un cliente por nombre antes de pedir su resumen: devuelve id, estado, salud y responsable.",
  "input_schema":{"type":"object","properties":{"q":{"type":"string","minLength":2,"maxLength":60,"description":"Parte del nombre."},"limit":{"type":"integer","minimum":1,"maximum":50,"description":"Cantidad máxima (20 por defecto)."}},"required":["q"],"additionalProperties":false},
  "read_only":true,"requires":["clientes:view"]},
 {"name":"get_client_overview","title":"Ficha de un cliente","description":"Usala para tener el panorama de un cliente: estado, fee mensual, proyectos con consumo, saldo por cobrar y vencido, piezas por aprobar y última actividad.",
  "input_schema":{"type":"object","properties":{"client":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del cliente."}},"required":["client"],"additionalProperties":false},
  "read_only":true,"requires":["clientes:view"]}
]$json$::jsonb
$$;

-- Valida los argumentos contra el input_schema de la herramienta: devuelve NULL si están bien, o el motivo. Rechaza los campos que el esquema no declara.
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

-- Límites de salida: hasta 100 elementos por lista y 60 KB de JSON. Devuelve { data, rows, truncated }; si recorta, data trae truncated: true.
CREATE OR REPLACE FUNCTION assistant.cap(p jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE k text; n int; v_rows int := 0; v_trunc boolean := false; v_lim int := 100;
BEGIN
    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN RETURN jsonb_build_object('data', p, 'rows', 0, 'truncated', false); END IF;
    LOOP
        v_rows := 0;
        FOR k IN SELECT jsonb_object_keys(p) LOOP
            IF jsonb_typeof(p -> k) = 'array' THEN
                n := jsonb_array_length(p -> k);
                IF n > v_lim THEN
                    p := jsonb_set(p, ARRAY[k], coalesce((SELECT jsonb_agg(x.e ORDER BY x.o) FROM jsonb_array_elements(p -> k) WITH ORDINALITY AS x(e, o) WHERE x.o <= v_lim), '[]'::jsonb));
                    v_trunc := true; n := least(n, v_lim);
                END IF;
                v_rows := v_rows + n;
            END IF;
        END LOOP;
        EXIT WHEN octet_length(p::text) <= 60000 OR v_lim = 0;
        v_lim := v_lim / 2;
    END LOOP;
    IF v_trunc THEN p := p || jsonb_build_object('truncated', true); END IF;
    RETURN jsonb_build_object('data', p, 'rows', v_rows, 'truncated', v_trunc);
END $$;

-- ============================================================================================================ compuertas (SECURITY DEFINER)
-- Argumentos para la auditoría: textos recortados a 120 caracteres y, si aún pasa de 2 KB, solo la marca.
CREATE OR REPLACE FUNCTION assistant.audit_args(p jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE o jsonb;
BEGIN
    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN RETURN jsonb_build_object('_invalid', true); END IF;
    SELECT coalesce(jsonb_object_agg(left(e.key, 40), CASE WHEN jsonb_typeof(e.value) = 'string' THEN to_jsonb(left(e.value #>> '{}', 120)) ELSE e.value END), '{}'::jsonb)
      INTO o FROM jsonb_each(p) e;
    IF octet_length(o::text) > 2048 THEN RETURN jsonb_build_object('_truncated', true); END IF;
    RETURN o;
END $$;

CREATE OR REPLACE FUNCTION assistant.err(p_code text, p_msg text) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT jsonb_build_object('ok', false, 'error', jsonb_build_object('code', p_code, 'message', p_msg)) $$;

-- Valida token, límites, herramienta y argumentos. Deja SIEMPRE la fila de auditoría de un token conocido (también las rechazadas); un token desconocido no
-- se puede atribuir a nadie y no deja fila. Rechazos: invalid_token (mismo mensaje en todos los casos), rate_limited, unknown_tool, invalid_args.
-- Éxito: { ok: true, audit_id, auth_user_id }; la fila queda «pending» hasta assistant.gate_end.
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

-- Cierra la fila de auditoría de una llamada en curso (solo si sigue «pending»: el id es un uuid aleatorio que solo conoce quien pasó gate_begin) y registra el uso.
CREATE OR REPLACE FUNCTION assistant.gate_end(p_audit_id uuid, p_ok boolean, p_error_code text, p_rows int) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_token uuid;
BEGIN
    UPDATE public.ai_audit SET ok = coalesce(p_ok, false), error_code = CASE WHEN coalesce(p_ok, false) THEN NULL ELSE left(coalesce(p_error_code, 'internal_error'), 40) END,
           rows = p_rows, duration_ms = (extract(epoch FROM clock_timestamp() - created_at) * 1000)::int
     WHERE id = p_audit_id AND error_code = 'pending' AND created_at > clock_timestamp() - interval '10 minutes'
     RETURNING token_id INTO v_token;
    IF v_token IS NOT NULL THEN
        UPDATE public.assistant_token SET last_used_at = now(), use_count = use_count + 1 WHERE id = v_token;
    END IF;
END $$;

-- ============================================================================================================ herramientas (SECURITY INVOKER: corren como la persona)
CREATE OR REPLACE FUNCTION assistant.forbid(p_what text) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$ BEGIN RAISE EXCEPTION 'No tenés permiso para %.', p_what USING ERRCODE = '42501'; END $$;
-- Texto libre que viene de los datos: una línea, recortado a 300 caracteres (siempre va en campos *_text).
CREATE OR REPLACE FUNCTION assistant.clip(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT nullif(left(btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g')), 300), '') $$;
CREATE OR REPLACE FUNCTION assistant.arg_limit(a jsonb) RETURNS int
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT least(50, greatest(1, coalesce((a ->> 'limit')::int, 20))) $$;
CREATE OR REPLACE FUNCTION assistant.arg_month(a jsonb) RETURNS date
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN a ? 'month' THEN ((a ->> 'month') || '-01')::date ELSE private.period_of(private.tenant_today(private.current_tenant())) END
$$;
CREATE OR REPLACE FUNCTION assistant.today() RETURNS date
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT private.tenant_today(private.current_tenant()) $$;

CREATE OR REPLACE FUNCTION assistant.t_get_agency_summary(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE m jsonb;
BEGIN
    IF NOT private.has_perm('finanzas:view') THEN PERFORM assistant.forbid('ver las finanzas de la agencia'); END IF;
    m := public.agency_metrics(assistant.arg_month(a));
    RETURN jsonb_build_object('month', m -> 'month', 'currency', m -> 'currency', 'missing_fx', m -> 'missing_fx', 'in_progress', m -> 'in_progress',
        'elapsed_pct', m -> 'elapsed_pct', 'as_of', m -> 'as_of', 'mrr_cents', m -> 'mrr_cents', 'mrr_prev_cents', m -> 'mrr_prev_cents',
        'active_retainers', m -> 'active_retainers', 'active_clients', m -> 'active_clients', 'revenue_cents', m -> 'revenue_cents',
        'revenue_to_date_cents', m -> 'revenue_to_date_cents', 'margin_cents', m -> 'margin_cents', 'margin_to_date_cents', m -> 'margin_to_date_cents',
        'margin_pct', m -> 'margin_pct', 'margin_to_date_pct', m -> 'margin_to_date_pct', 'receivable_cents', m -> 'receivable_cents',
        'overdue_cents', m -> 'overdue_cents', 'collected_cents', m -> 'collected_cents', 'utilization_pct', m -> 'utilization_pct',
        'billable_pct', m -> 'billable_pct', 'churn_pct', m -> 'churn_pct');
END $$;

CREATE OR REPLACE FUNCTION assistant.t_list_retainers_at_risk(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_month date := assistant.arg_month(a); v_rows jsonb;
BEGIN
    IF NOT private.has_perm('proyectos:view') THEN PERFORM assistant.forbid('ver los proyectos'); END IF;
    SELECT coalesce(jsonb_agg(z.j ORDER BY z.rk, z.burn DESC NULLS FIRST, z.pname), '[]'::jsonb) INTO v_rows FROM (
        SELECT jsonb_build_object('project_id', p.id, 'project', assistant.clip(p.name), 'client', assistant.clip(c.name), 'month', v_month,
                   'included', r ->> 'included', 'rollover_in', r ->> 'rollover_in', 'available', r ->> 'available', 'used', r ->> 'used',
                   'burn_pct', round((r ->> 'burn_pct')::numeric, 1), 'elapsed_pct', round((r ->> 'elapsed_pct')::numeric, 1), 'pace', r ->> 'pace') AS j,
               CASE r ->> 'pace' WHEN 'over' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END AS rk, (r ->> 'burn_pct')::numeric AS burn, p.name AS pname
          FROM public.project p LEFT JOIN public.client c ON c.id = p.client_id
          CROSS JOIN LATERAL (SELECT x FROM public.retainer_periods(p.id, v_month, v_month) x LIMIT 1) rp(r)
         WHERE p.kind = 'retainer' AND p.status = 'active' AND p.archived_at IS NULL AND NOT coalesce(c.is_internal, false)
           AND private.runs_in(p.start_on, p.end_on, v_month)) z;
    RETURN jsonb_build_object('month', v_month, 'retainers', (SELECT coalesce(jsonb_agg(e), '[]'::jsonb) FROM (SELECT e FROM jsonb_array_elements(v_rows) WITH ORDINALITY q(e, o) ORDER BY o LIMIT assistant.arg_limit(a)) s));
END $$;

CREATE OR REPLACE FUNCTION assistant.t_list_overdue_invoices(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_today date := assistant.today(); v_rows jsonb; v_total int;
BEGIN
    IF NOT private.has_perm('facturacion:view') THEN PERFORM assistant.forbid('ver las facturas'); END IF;
    SELECT count(*) INTO v_total FROM public.invoice i WHERE i.status = 'issued' AND i.total_cents > i.paid_cents AND i.due_date < v_today;
    SELECT coalesce(jsonb_agg(jsonb_build_object('invoice_id', z.id, 'number', z.number, 'client', assistant.clip(z.cname), 'due_date', z.due_date,
                                                 'days_overdue', v_today - z.due_date, 'balance_cents', z.bal, 'currency', z.currency) ORDER BY z.due_date, z.number), '[]'::jsonb) INTO v_rows
      FROM (SELECT i.id, i.number, c.name AS cname, i.due_date, i.total_cents - i.paid_cents AS bal, i.currency
              FROM public.invoice i LEFT JOIN public.client c ON c.id = i.client_id
             WHERE i.status = 'issued' AND i.total_cents > i.paid_cents AND i.due_date < v_today
             ORDER BY i.due_date, i.number LIMIT assistant.arg_limit(a)) z;
    RETURN jsonb_build_object('as_of', v_today, 'total_overdue', v_total, 'invoices', v_rows);
END $$;

CREATE OR REPLACE FUNCTION assistant.t_get_hours(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_from date := (a ->> 'from')::date; v_to date := (a ->> 'to')::date; v_by text := a ->> 'group_by'; v_all boolean := private.has_perm('horas:view_all'); v_groups jsonb;
BEGIN
    IF NOT v_all AND NOT private.has_perm('horas:own') THEN PERFORM assistant.forbid('ver las horas'); END IF;
    IF v_to < v_from THEN RAISE EXCEPTION 'La fecha «to» no puede ser anterior a «from».' USING ERRCODE = '22023'; END IF;
    IF v_to - v_from > 366 THEN RAISE EXCEPTION 'El rango puede tener hasta 366 días.' USING ERRCODE = '22023'; END IF;
    -- time_entry está bajo RLS: sin horas:view_all solo ve las propias
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', assistant.clip(g.name), 'minutes', g.minutes, 'billable_minutes', g.billable) ORDER BY g.minutes DESC, g.name), '[]'::jsonb) INTO v_groups
      FROM (SELECT CASE v_by WHEN 'member' THEN e.member_id WHEN 'project' THEN e.project_id ELSE private.project_client(e.project_id) END AS id,
                   CASE v_by WHEN 'member' THEN min(mp.name) WHEN 'project' THEN min(pr.name) ELSE min(cl.name) END AS name,
                   sum(e.minutes)::bigint AS minutes, coalesce(sum(e.minutes) FILTER (WHERE e.billable), 0)::bigint AS billable
              FROM public.time_entry e
              LEFT JOIN public.member_public mp ON mp.id = e.member_id
              LEFT JOIN public.project pr ON pr.id = e.project_id
              LEFT JOIN public.client cl ON cl.id = private.project_client(e.project_id)
             WHERE e.date BETWEEN v_from AND v_to
             GROUP BY 1) g;
    RETURN jsonb_build_object('from', v_from, 'to', v_to, 'group_by', v_by, 'scope', CASE WHEN v_all THEN 'all' ELSE 'own' END,
        'total_minutes', (SELECT coalesce(sum((x ->> 'minutes')::bigint), 0) FROM jsonb_array_elements(v_groups) x),
        'total_billable_minutes', (SELECT coalesce(sum((x ->> 'billable_minutes')::bigint), 0) FROM jsonb_array_elements(v_groups) x), 'groups', v_groups);
END $$;

CREATE OR REPLACE FUNCTION assistant.t_get_pipeline_summary(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_t uuid := private.current_tenant(); v_today date := assistant.today(); v_set public.tenant_settings := private.settings_of(private.current_tenant()); v_out jsonb;
BEGIN
    IF NOT private.has_perm('crm:view') THEN PERFORM assistant.forbid('ver el pipeline comercial'); END IF;
    -- (valores a la moneda de reporte con la cotización de hoy; mensual y única vez nunca se suman)
    WITH d AS (
        SELECT x.stage, x.value_kind AS kind, private.convert(v_t, x.value_cents, x.currency, v_set.report_currency, v_today, v_set.currency) AS v, x.probability AS prob,
               x.won_at, x.lost_at, (x.archived_at IS NULL AND x.stage NOT IN ('won', 'lost')) AS open
          FROM public.deal x),
    st AS (SELECT d.stage, count(*)::int AS n, coalesce(sum(d.v) FILTER (WHERE d.kind <> 'one_off'), 0)::bigint AS m, coalesce(sum(d.v) FILTER (WHERE d.kind = 'one_off'), 0)::bigint AS o,
                  array_position(ARRAY['lead', 'qualified', 'proposal', 'negotiation'], d.stage) AS ord
             FROM d WHERE d.open GROUP BY d.stage),
    w AS (SELECT coalesce(sum(round(d.v * d.prob / 100.0)) FILTER (WHERE d.kind <> 'one_off'), 0)::bigint AS m, coalesce(sum(round(d.v * d.prob / 100.0)) FILTER (WHERE d.kind = 'one_off'), 0)::bigint AS o
            FROM d WHERE d.open),
    won AS (SELECT count(*)::int AS n, coalesce(sum(d.v) FILTER (WHERE d.kind <> 'one_off'), 0)::bigint AS m, coalesce(sum(d.v) FILTER (WHERE d.kind = 'one_off'), 0)::bigint AS o
              FROM d WHERE d.stage = 'won' AND (d.won_at AT TIME ZONE 'UTC')::date BETWEEN v_today - 90 AND v_today),
    lost AS (SELECT count(*)::int AS n FROM d WHERE d.stage = 'lost' AND (d.lost_at AT TIME ZONE 'UTC')::date BETWEEN v_today - 90 AND v_today)
    SELECT jsonb_build_object('currency', v_set.report_currency, 'missing_fx', coalesce((SELECT bool_or(d.v IS NULL) FROM d), false),
        'open_count', coalesce((SELECT sum(st.n) FROM st), 0), 'open_by_stage', coalesce((SELECT jsonb_agg(jsonb_build_object('stage', st.stage, 'count', st.n, 'monthly_cents', st.m, 'one_off_cents', st.o) ORDER BY st.ord) FROM st), '[]'::jsonb),
        'weighted_monthly_cents', (SELECT m FROM w), 'weighted_one_off_cents', (SELECT o FROM w), 'period_days', 90,
        'won_count', (SELECT n FROM won), 'won_monthly_cents', (SELECT m FROM won), 'won_one_off_cents', (SELECT o FROM won), 'lost_count', (SELECT n FROM lost),
        'win_rate_pct', CASE WHEN (SELECT n FROM won) + (SELECT n FROM lost) > 0 THEN round((SELECT n FROM won) * 100.0 / ((SELECT n FROM won) + (SELECT n FROM lost)), 1) END)
      INTO v_out;
    RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION assistant.t_list_content_waiting_client(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_today date := assistant.today(); v_total int;
BEGIN
    IF NOT private.has_perm('contenidos:view') THEN PERFORM assistant.forbid('ver los contenidos'); END IF;
    SELECT count(*) INTO v_total FROM public.content_item WHERE status = 'client_review';
    RETURN jsonb_build_object('total_waiting', v_total, 'items', (SELECT coalesce(jsonb_agg(jsonb_build_object('content_id', z.id, 'client', assistant.clip(z.cname), 'title', assistant.clip(z.title),
            'channel', z.channel, 'publish_on', z.publish_on, 'days_waiting', greatest(0, v_today - (z.sent_to_client_at AT TIME ZONE 'UTC')::date)) ORDER BY z.sent_to_client_at, z.id), '[]'::jsonb)
        FROM (SELECT c.id, cl.name AS cname, c.title, c.channel, c.publish_on, c.sent_to_client_at FROM public.content_item c LEFT JOIN public.client cl ON cl.id = c.client_id
               WHERE c.status = 'client_review' ORDER BY c.sent_to_client_at, c.id LIMIT assistant.arg_limit(a)) z));
END $$;

CREATE OR REPLACE FUNCTION assistant.t_list_alerts(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    RETURN jsonb_build_object('alerts', (SELECT coalesce(jsonb_agg(jsonb_build_object('event_key', x.a ->> 'event_key', 'rule', x.a ->> 'rule', 'severity', x.a ->> 'severity',
            'title_text', assistant.clip(x.a ->> 'title'), 'detail_text', assistant.clip(x.a ->> 'detail'), 'entity_type', x.a ->> 'entity_type', 'entity_id', x.a ->> 'entity_id',
            'read', (x.a ->> 'read_at') IS NOT NULL, 'snoozed', (x.a ->> 'snoozed_until') IS NOT NULL AND (x.a ->> 'snoozed_until')::timestamptz > now()) ORDER BY x.o), '[]'::jsonb)
        FROM (SELECT al, o FROM public.current_alerts() WITH ORDINALITY q(al, o) ORDER BY o LIMIT assistant.arg_limit(a)) x(a, o)));
END $$;

CREATE OR REPLACE FUNCTION assistant.t_get_my_day(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_me uuid := private.current_member(); v_today date := assistant.today(); v_monday date; v_logged bigint; v_cap int := (private.member_row(private.current_member())).weekly_capacity_minutes;
BEGIN
    v_monday := v_today - (extract(isodow FROM v_today)::int - 1);
    IF private.has_perm('horas:own') THEN
        SELECT coalesce(sum(e.minutes), 0) INTO v_logged FROM public.time_entry e WHERE e.member_id = v_me AND e.date BETWEEN v_monday AND v_today;
    END IF;
    RETURN jsonb_build_object('date', v_today,
        'tasks', (SELECT coalesce(jsonb_agg(jsonb_build_object('task_id', z.id, 'title_text', assistant.clip(z.title), 'project', assistant.clip(z.pname), 'status', z.status, 'priority', z.priority,
                'end_date', z.end_date, 'overdue', z.end_date < v_today) ORDER BY z.end_date, z.rk, z.id), '[]'::jsonb)
            FROM (SELECT t.id, t.title, p.name AS pname, t.status, t.priority, t.end_date, CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END AS rk
                    FROM public.task t LEFT JOIN public.project p ON p.id = t.project_id
                   WHERE t.assigned_to = v_me AND t.status <> 'done' AND t.end_date IS NOT NULL AND t.end_date <= v_today + 7 ORDER BY t.end_date, rk, t.id LIMIT 50) z),
        'hours', jsonb_build_object('week_start', v_monday, 'logged_minutes', v_logged, 'capacity_minutes', v_cap),
        'alerts', (SELECT coalesce(jsonb_agg(jsonb_build_object('rule', x.a ->> 'rule', 'severity', x.a ->> 'severity', 'title_text', assistant.clip(x.a ->> 'title')) ORDER BY x.o), '[]'::jsonb)
            FROM (SELECT al, o FROM public.current_alerts() WITH ORDINALITY q(al, o) ORDER BY o LIMIT 10) x(a, o)));
END $$;

CREATE OR REPLACE FUNCTION assistant.t_search_clients(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_q text := btrim(a ->> 'q'); v_like text;
BEGIN
    IF NOT private.has_perm('clientes:view') THEN PERFORM assistant.forbid('ver los clientes'); END IF;
    IF length(v_q) < 2 THEN RAISE EXCEPTION '«q» necesita al menos 2 caracteres.' USING ERRCODE = '22023'; END IF;
    v_like := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
    RETURN jsonb_build_object('clients', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', z.id, 'name', assistant.clip(z.name), 'status', z.status, 'health', z.health, 'owner', assistant.clip(z.owner)) ORDER BY z.rk, z.name), '[]'::jsonb)
        FROM (SELECT c.id, c.name, c.status, c.health, mp.name AS owner, CASE WHEN c.name ILIKE v_like || '%' ESCAPE '\' THEN 0 ELSE 1 END AS rk
                FROM public.client c LEFT JOIN public.member_public mp ON mp.id = c.owner_id
               WHERE NOT c.is_internal AND c.archived_at IS NULL AND c.name ILIKE '%' || v_like || '%' ESCAPE '\'
               ORDER BY rk, c.name LIMIT assistant.arg_limit(a)) z));
END $$;

CREATE OR REPLACE FUNCTION assistant.t_get_client_overview(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_q text := btrim(a ->> 'client'); v_like text; v_c public.client; v_n int; v_today date := assistant.today(); v_month date := private.period_of(assistant.today());
    v_restricted text[] := '{}'; v_projects jsonb; v_fees jsonb; v_recv jsonb; v_content int; v_last jsonb; v_owner text;
BEGIN
    IF NOT private.has_perm('clientes:view') THEN PERFORM assistant.forbid('ver los clientes'); END IF;
    IF v_q = '' THEN RAISE EXCEPTION '«client» no puede estar vacío.' USING ERRCODE = '22023'; END IF;
    IF v_q ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT * INTO v_c FROM public.client WHERE id = v_q::uuid AND NOT is_internal;
    ELSE
        SELECT count(*) INTO v_n FROM public.client WHERE NOT is_internal AND lower(name) = lower(v_q);
        IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios clientes con ese nombre: usá el id (search_clients).' USING ERRCODE = 'AF409'; END IF;
        IF v_n = 1 THEN SELECT * INTO v_c FROM public.client WHERE NOT is_internal AND lower(name) = lower(v_q);
        ELSE
            v_like := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
            SELECT count(*) INTO v_n FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND name ILIKE '%' || v_like || '%' ESCAPE '\';
            IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios clientes que coinciden: usá el id (search_clients).' USING ERRCODE = 'AF409'; END IF;
            IF v_n = 1 THEN SELECT * INTO v_c FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND name ILIKE '%' || v_like || '%' ESCAPE '\'; END IF;
        END IF;
    END IF;
    IF v_c.id IS NULL THEN RAISE EXCEPTION 'No encontramos ese cliente.' USING ERRCODE = 'P0002'; END IF;
    SELECT name INTO v_owner FROM public.member_public WHERE id = v_c.owner_id;

    IF private.has_perm('proyectos:view') THEN
        SELECT coalesce(jsonb_agg(z.j ORDER BY z.kind DESC, z.name), '[]'::jsonb) INTO v_projects FROM (
            SELECT p.kind, p.name, jsonb_build_object('project_id', p.id, 'name', assistant.clip(p.name), 'kind', p.kind, 'status', p.status, 'currency', p.currency,
                       'fee_cents', CASE WHEN p.kind = 'retainer' THEN p.fee_cents END,
                       'month_used', r ->> 'used', 'month_available', r ->> 'available', 'burn_pct', round((r ->> 'burn_pct')::numeric, 1), 'pace', r ->> 'pace') AS j
              FROM public.project p
              LEFT JOIN LATERAL (SELECT x FROM public.retainer_periods(p.id, v_month, v_month) x WHERE p.kind = 'retainer' AND p.status = 'active' AND private.runs_in(p.start_on, p.end_on, v_month) LIMIT 1) rp(r) ON true
             WHERE p.client_id = v_c.id AND p.archived_at IS NULL) z;
        SELECT coalesce(jsonb_agg(jsonb_build_object('currency', f.currency, 'cents', f.s) ORDER BY f.currency), '[]'::jsonb) INTO v_fees
          FROM (SELECT currency, sum(fee_cents)::bigint AS s FROM public.project WHERE client_id = v_c.id AND kind = 'retainer' AND status = 'active' AND archived_at IS NULL GROUP BY currency) f;
    ELSE v_restricted := array_append(v_restricted, 'proyectos'::text); END IF;
    IF private.has_perm('facturacion:view') THEN
        SELECT coalesce(jsonb_agg(jsonb_build_object('currency', f.currency, 'receivable_cents', f.rec, 'overdue_cents', f.ov) ORDER BY f.currency), '[]'::jsonb) INTO v_recv
          FROM (SELECT i.currency, sum(i.total_cents - i.paid_cents)::bigint AS rec, coalesce(sum(i.total_cents - i.paid_cents) FILTER (WHERE i.due_date < v_today), 0)::bigint AS ov
                  FROM public.invoice i WHERE i.client_id = v_c.id AND i.status = 'issued' AND i.total_cents > i.paid_cents GROUP BY i.currency) f;
    ELSE v_restricted := array_append(v_restricted, 'facturacion'::text); END IF;
    IF private.has_perm('contenidos:view') THEN
        SELECT count(*) INTO v_content FROM public.content_item WHERE client_id = v_c.id AND status = 'client_review';
    ELSE v_restricted := array_append(v_restricted, 'contenidos'::text); END IF;
    SELECT jsonb_build_object('kind', x.kind, 'happened_at', x.happened_at, 'last_activity_text', assistant.clip(x.body)) INTO v_last
      FROM public.activity x WHERE x.client_id = v_c.id ORDER BY x.happened_at DESC LIMIT 1;
    RETURN jsonb_build_object('client', jsonb_build_object('id', v_c.id, 'name', assistant.clip(v_c.name), 'status', v_c.status, 'health', v_c.health, 'owner', assistant.clip(v_owner), 'started_on', v_c.started_on),
        'monthly_fee', v_fees, 'projects', v_projects, 'receivable', v_recv, 'content_waiting_client', v_content, 'last_activity', v_last, 'restricted', to_jsonb(v_restricted));
END $$;

-- ============================================================================================================ API pública
CREATE OR REPLACE FUNCTION public.assistant_tools() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT assistant.catalog() $$;

-- El token es la credencial. Envoltorio SECURITY INVOKER (ver el encabezado): las compuertas validan y auditan; la herramienta corre como la persona.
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

-- ============================================================================================================ permisos
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant FROM anon'; END IF;
END $$;
-- anon (y authenticated) solo pueden ejecutar las compuertas y los ayudantes puros que usa el envoltorio; las herramientas, solo authenticated.
GRANT EXECUTE ON FUNCTION assistant.gate_begin(text, text, jsonb), assistant.gate_end(uuid, boolean, text, int), assistant.cap(jsonb), assistant.err(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION assistant.catalog(), assistant.validate_args(jsonb, jsonb), assistant.audit_args(jsonb), assistant.forbid(text), assistant.clip(text),
    assistant.arg_limit(jsonb), assistant.arg_month(jsonb), assistant.today() TO authenticated;
GRANT EXECUTE ON FUNCTION assistant.t_get_agency_summary(jsonb), assistant.t_list_retainers_at_risk(jsonb), assistant.t_list_overdue_invoices(jsonb), assistant.t_get_hours(jsonb),
    assistant.t_get_pipeline_summary(jsonb), assistant.t_list_content_waiting_client(jsonb), assistant.t_list_alerts(jsonb), assistant.t_get_my_day(jsonb),
    assistant.t_search_clients(jsonb), assistant.t_get_client_overview(jsonb) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role;

DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f'
                AND NOT (n.nspname = 'public' AND p.proname IN ('portal_get', 'portal_act', 'assistant_tools', 'assistant_call')) LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.assistant_tools(), public.assistant_call(text, text, jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.assistant_tools(), public.assistant_call(text, text, jsonb) TO anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.assistant_tools(), public.assistant_call(text, text, jsonb), public.create_assistant_token(text, int), public.revoke_assistant_token(uuid) TO authenticated;
-- issue_assistant_session_token y purge_ai_audit: solo service_role (sin EXECUTE para PUBLIC, anon ni authenticated; el REVOKE explícito de arriba ya los quitó)
REVOKE ALL ON FUNCTION public.issue_assistant_session_token(uuid, int, text), public.purge_ai_audit() FROM PUBLIC, authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.issue_assistant_session_token(uuid, int, text), public.purge_ai_audit() FROM anon'; END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.issue_assistant_session_token(uuid, int, text), public.purge_ai_audit() TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;
GRANT EXECUTE ON FUNCTION private.token_hash(text) TO authenticated;

-- Va última: deja los GRANT de anon sobre el portal.
REVOKE ALL ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) TO anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.portal_get(text), public.portal_act(text, text, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
