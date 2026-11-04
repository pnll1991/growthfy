-- Growthfy · Asistente con IA: el servidor MCP también ESCRIBE (docs/ASSISTANT.md → «Herramientas de escritura»).
-- Hasta ahora las 10 herramientas eran de solo lectura. Esta migración suma 8 de escritura sin tocar la regla de oro: cada una corre COMO la persona dueña del token
-- (rol `authenticated`), así que RLS, los disparadores y private.has_perm aplican igual que cuando esa persona usa la app. Nada usa la clave de servicio.
--
--  * Alcance (`scope`) del token: un token `personal` puede crearse con escritura (scopes {read,write}); sin ella, las herramientas de escritura responden
--    `write_not_allowed`. Los tokens de sesión (bot) y OAuth siguen siendo de solo lectura. Un token existente NO se amplía: se crea otro.
--  * Catálogo: assistant.catalog() = catalog_read() (las 10 de antes) || catalog_write() (las nuevas, con read_only = false).
--  * Validación de argumentos: ahora también `number`, `boolean` y listas de objetos (para las líneas de una factura); los esquemas de escritura pueden pedir
--    hasta 16 KB (`x-max-bytes`); el resto sigue en 4 KB.
--  * Límite propio de escritura: 60 llamadas de escritura por hora y por token (además de los 120/hora y 2000/día generales).
--  * Errores de escritura legibles: el mensaje en español de los disparadores de la app se devuelve tal cual; las restricciones de la base responden con el nombre
--    de la regla; los duplicados con `conflict`. Nunca se devuelve el SQL ni los datos de la fila.
--  * Seguridad de diseño: la IA solo CREA y EDITA lo básico. No borra nada, no emite facturas, no registra cobros, no da de baja clientes (eso lo hace una persona).
-- Vuelta atrás: rollback/20261112000100_assistant_write_drop.sql.

BEGIN;

-- ============================================================================================================ tokens con escritura
DROP FUNCTION public.create_assistant_token(text, int);
CREATE FUNCTION public.create_assistant_token(p_label text, p_expires_in_days int DEFAULT 90, p_write boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require(); v_me uuid := private.current_member(); v_m public.member;
    v_label text := btrim(coalesce(p_label, '')); v_days int := coalesce(p_expires_in_days, 90);
    v_scopes text[] := CASE WHEN coalesce(p_write, false) THEN ARRAY['read', 'write'] ELSE ARRAY['read'] END;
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
    VALUES (v_tenant, v_me, 'personal', v_label, private.token_hash(v_token), left(v_token, 10), v_scopes, v_exp, v_me) RETURNING id INTO v_id;
    RETURN jsonb_build_object('id', v_id, 'token', v_token, 'prefix', left(v_token, 10), 'expires_at', v_exp, 'scopes', to_jsonb(v_scopes));
END $$;

-- ============================================================================================================ validación de argumentos
-- Valida un objeto contra su esquema (p_path = prefijo para los mensajes de listas anidadas). NULL = bien; si no, el motivo.
CREATE OR REPLACE FUNCTION assistant.validate_obj(p_schema jsonb, p_args jsonb, p_path text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE k text; spec jsonb; v jsonb; s text; n numeric; e jsonb; i int; r text; ty text; nm text;
BEGIN
    IF jsonb_typeof(p_args) <> 'object' THEN RETURN 'Los argumentos tienen que ser un objeto JSON.'; END IF;
    FOR k IN SELECT jsonb_object_keys(p_args) LOOP
        IF NOT (p_schema -> 'properties') ? k THEN RETURN format('Campo desconocido: «%s».', left(p_path || k, 40)); END IF;
    END LOOP;
    FOR k IN SELECT jsonb_array_elements_text(coalesce(p_schema -> 'required', '[]'::jsonb)) LOOP
        IF NOT p_args ? k OR jsonb_typeof(p_args -> k) = 'null' THEN RETURN format('Falta el campo «%s».', p_path || k); END IF;
    END LOOP;
    FOR k, spec IN SELECT key, value FROM jsonb_each(p_schema -> 'properties') LOOP
        v := p_args -> k; nm := p_path || k;
        CONTINUE WHEN v IS NULL OR jsonb_typeof(v) = 'null';
        ty := spec ->> 'type';
        IF ty = 'string' THEN
            IF jsonb_typeof(v) <> 'string' THEN RETURN format('«%s» tiene que ser texto.', nm); END IF;
            s := v #>> '{}';
            IF spec ? 'minLength' AND length(s) < (spec ->> 'minLength')::int THEN RETURN format('«%s» necesita al menos %s caracteres.', nm, spec ->> 'minLength'); END IF;
            IF spec ? 'maxLength' AND length(s) > (spec ->> 'maxLength')::int THEN RETURN format('«%s» puede tener hasta %s caracteres.', nm, spec ->> 'maxLength'); END IF;
            IF spec ? 'enum' AND NOT (spec -> 'enum') @> to_jsonb(s) THEN RETURN format('«%s» tiene que ser uno de: %s.', nm, (SELECT string_agg(x, ', ') FROM jsonb_array_elements_text(spec -> 'enum') x)); END IF;
            IF spec ? 'pattern' AND s !~ (spec ->> 'pattern') THEN RETURN format('«%s» no tiene el formato esperado.', nm); END IF;
        ELSIF ty IN ('integer', 'number') THEN
            IF jsonb_typeof(v) <> 'number' THEN RETURN format(CASE ty WHEN 'integer' THEN '«%s» tiene que ser un número entero.' ELSE '«%s» tiene que ser un número.' END, nm); END IF;
            n := (v #>> '{}')::numeric;
            IF ty = 'integer' AND n <> trunc(n) THEN RETURN format('«%s» tiene que ser un número entero.', nm); END IF;
            IF spec ? 'minimum' AND n < (spec ->> 'minimum')::numeric THEN RETURN format('«%s» tiene que ser al menos %s.', nm, spec ->> 'minimum'); END IF;
            IF spec ? 'maximum' AND n > (spec ->> 'maximum')::numeric THEN RETURN format('«%s» puede ser como máximo %s.', nm, spec ->> 'maximum'); END IF;
        ELSIF ty = 'boolean' THEN
            IF jsonb_typeof(v) <> 'boolean' THEN RETURN format('«%s» tiene que ser verdadero o falso.', nm); END IF;
        ELSIF ty = 'array' THEN
            IF jsonb_typeof(v) <> 'array' THEN RETURN format('«%s» tiene que ser una lista.', nm); END IF;
            n := jsonb_array_length(v);
            IF spec ? 'minItems' AND n < (spec ->> 'minItems')::numeric THEN RETURN format('«%s» necesita al menos %s elementos.', nm, spec ->> 'minItems'); END IF;
            IF spec ? 'maxItems' AND n > (spec ->> 'maxItems')::numeric THEN RETURN format('«%s» puede tener hasta %s elementos.', nm, spec ->> 'maxItems'); END IF;
            IF spec #>> '{items,type}' = 'object' THEN
                i := 0;
                FOR e IN SELECT x FROM jsonb_array_elements(v) x LOOP
                    i := i + 1;
                    r := assistant.validate_obj(spec -> 'items', e, nm || '[' || i || '].');
                    IF r IS NOT NULL THEN RETURN r; END IF;
                END LOOP;
            END IF;
        END IF;
    END LOOP;
    RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION assistant.validate_args(p_schema jsonb, p_args jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
BEGIN
    IF p_args IS NULL THEN RETURN NULL; END IF;
    IF jsonb_typeof(p_args) <> 'object' THEN RETURN 'Los argumentos tienen que ser un objeto JSON.'; END IF;
    IF octet_length(p_args::text) > coalesce((p_schema ->> 'x-max-bytes')::int, 4096) THEN RETURN 'Los argumentos son demasiado largos.'; END IF;
    RETURN assistant.validate_obj(p_schema, p_args, '');
END $$;

-- ============================================================================================================ catálogo
ALTER FUNCTION assistant.catalog() RENAME TO catalog_read;

CREATE FUNCTION assistant.catalog_write() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
SELECT $json$[
 {"name":"create_client","title":"Crear cliente","description":"Usala para dar de alta un cliente nuevo. Antes buscalo con search_clients: si ya existe responde «conflict». Devuelve el id. Moneda y condición fiscal por defecto: las de la agencia (ARS, RI). El CUIT va con 11 dígitos, válido, o no lo mandes.",
  "input_schema":{"type":"object","x-max-bytes":16384,"properties":{"name":{"type":"string","minLength":1,"maxLength":160,"description":"Nombre comercial."},"legal_name":{"type":"string","maxLength":160,"description":"Razón social."},"cuit":{"type":"string","pattern":"^\\d{11}$","description":"CUIT, 11 dígitos sin guiones."},"tax_condition":{"type":"string","enum":["RI","MONO","EXENTO","CF","EXTERIOR"],"description":"Condición frente al IVA."},"country":{"type":"string","pattern":"^[A-Za-z]{2}$","description":"País, 2 letras (AR)."},"currency":{"type":"string","pattern":"^[A-Za-z]{3}$","description":"Moneda, 3 letras (ARS, USD)."},"status":{"type":"string","enum":["onboarding","active","paused"],"description":"Estado; por defecto onboarding."},"industry":{"type":"string","maxLength":80,"description":"Rubro."},"website":{"type":"string","maxLength":200,"description":"Sitio web."},"notes":{"type":"string","maxLength":2000,"description":"Notas internas."},"started_on":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Inicio AAAA-MM-DD; por defecto hoy."},"owner":{"type":"string","maxLength":120,"description":"Responsable: nombre, email o id de la persona del equipo."}},"required":["name"],"additionalProperties":false},
  "read_only":false,"requires":["clientes:manage"]},
 {"name":"update_client","title":"Editar cliente","description":"Usala para cambiar datos de un cliente existente (solo los campos que mandes). No da de baja ni archiva clientes. Mandá al menos un campo además de `client`.",
  "input_schema":{"type":"object","x-max-bytes":16384,"properties":{"client":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del cliente."},"name":{"type":"string","minLength":1,"maxLength":160},"legal_name":{"type":"string","maxLength":160},"cuit":{"type":"string","pattern":"^\\d{11}$"},"tax_condition":{"type":"string","enum":["RI","MONO","EXENTO","CF","EXTERIOR"]},"country":{"type":"string","pattern":"^[A-Za-z]{2}$"},"currency":{"type":"string","pattern":"^[A-Za-z]{3}$"},"status":{"type":"string","enum":["onboarding","active","paused"]},"health":{"type":"string","enum":["good","watch","risk"],"description":"Salud de la cuenta."},"industry":{"type":"string","maxLength":80},"website":{"type":"string","maxLength":200},"notes":{"type":"string","maxLength":2000},"owner":{"type":"string","maxLength":120,"description":"Responsable: nombre, email o id."}},"required":["client"],"additionalProperties":false},
  "read_only":false,"requires":["clientes:manage"]},
 {"name":"create_project","title":"Crear proyecto o retainer","description":"Usala para crear un retainer (fee mensual, `kind: retainer`) o un proyecto puntual (`one_off`) de un cliente. Importes en centavos y horas en minutos. Un retainer siempre es de precio fijo. Las horas se cargan contra un proyecto, así que créalo antes de log_hours.",
  "input_schema":{"type":"object","x-max-bytes":16384,"properties":{"client":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del cliente."},"name":{"type":"string","minLength":1,"maxLength":160},"kind":{"type":"string","enum":["retainer","one_off"]},"currency":{"type":"string","pattern":"^[A-Za-z]{3}$","description":"Por defecto la del cliente."},"fee_cents":{"type":"integer","minimum":0,"description":"Fee mensual (retainer) o precio (puntual), en centavos."},"pricing":{"type":"string","enum":["fixed","hourly","capped"],"description":"Solo proyectos puntuales; por defecto fixed."},"hourly_rate_cents":{"type":"integer","minimum":0,"description":"Tarifa por hora (hourly y capped)."},"hours_budget_minutes":{"type":"integer","minimum":0,"maximum":1000000,"description":"Horas incluidas por mes (retainer) o tope (capped), en minutos."},"rollover":{"type":"string","enum":["none","next_month","capped"],"description":"Horas sobrantes que pasan al mes siguiente."},"rollover_cap_minutes":{"type":"integer","minimum":0,"maximum":1000000},"start_on":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Inicio AAAA-MM-DD; por defecto hoy."},"end_on":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"owner":{"type":"string","maxLength":120,"description":"Responsable: nombre, email o id."}},"required":["client","name","kind"],"additionalProperties":false},
  "read_only":false,"requires":["proyectos:manage"]},
 {"name":"log_hours","title":"Cargar horas","description":"Usala para cargar horas trabajadas en un proyecto. Las minutos van como entero (90 = 1 h 30). Sin `member` se cargan a la persona dueña del token; cargar las de otra persona exige permiso de gestión de horas. Las horas ya facturadas no se tocan.",
  "input_schema":{"type":"object","x-max-bytes":16384,"properties":{"project":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del proyecto."},"minutes":{"type":"integer","minimum":1,"maximum":1440,"description":"Minutos trabajados."},"date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Día AAAA-MM-DD; por defecto hoy."},"billable":{"type":"boolean","description":"Facturable; por defecto sí."},"note":{"type":"string","maxLength":1000,"description":"Qué se hizo."},"member":{"type":"string","maxLength":120,"description":"Persona (nombre, email o id); por defecto, quien tiene el token."}},"required":["project","minutes"],"additionalProperties":false},
  "read_only":false,"requires":["horas:own"]},
 {"name":"create_invoice","title":"Crear borrador de factura","description":"Usala para armar una factura en BORRADOR con líneas libres (descripción, cantidad e importe unitario en centavos). No la emite: una persona la revisa y la emite desde Facturas. Tipo de comprobante e IVA salen de la condición fiscal de la agencia y del cliente (se puede forzar `tax_pct`). Para el fee mensual de un retainer usá create_retainer_invoice.",
  "input_schema":{"type":"object","x-max-bytes":16384,"properties":{"client":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del cliente."},"lines":{"type":"array","minItems":1,"maxItems":30,"items":{"type":"object","properties":{"description":{"type":"string","minLength":1,"maxLength":300},"quantity":{"type":"number","minimum":0.01,"description":"Cantidad; por defecto 1."},"unit_cents":{"type":"integer","minimum":0,"description":"Importe unitario en centavos, sin IVA."}},"required":["description","unit_cents"],"additionalProperties":false}},"currency":{"type":"string","pattern":"^[A-Za-z]{3}$","description":"Por defecto la del cliente."},"tax_pct":{"type":"number","minimum":0,"maximum":100,"description":"IVA en %; por defecto según la condición fiscal."},"due_date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Vencimiento AAAA-MM-DD (se confirma al emitir)."},"notes":{"type":"string","maxLength":1000}},"required":["client","lines"],"additionalProperties":false},
  "read_only":false,"requires":["facturacion:manage"]},
 {"name":"create_retainer_invoice","title":"Crear borrador del fee mensual","description":"Usala para armar el borrador de factura del fee de un mes de un retainer (misma lógica que el botón de la app: fee vigente de ese mes, tipo de comprobante e IVA). Rechaza un mes que ya está facturado. No la emite.",
  "input_schema":{"type":"object","properties":{"project":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del retainer."},"month":{"type":"string","pattern":"^\\d{4}-(0[1-9]|1[0-2])$","description":"Mes a facturar AAAA-MM."},"include_expenses":{"type":"boolean","description":"Sumar los gastos re-facturables pendientes (por defecto no)."}},"required":["project","month"],"additionalProperties":false},
  "read_only":false,"requires":["facturacion:manage"]},
 {"name":"create_task","title":"Crear tarea","description":"Usala para crear una tarea, opcionalmente dentro de un proyecto o cliente y asignada a una persona del equipo.",
  "input_schema":{"type":"object","x-max-bytes":16384,"properties":{"title":{"type":"string","minLength":1,"maxLength":200},"project":{"type":"string","maxLength":120,"description":"Id o nombre del proyecto."},"client":{"type":"string","maxLength":120,"description":"Id o nombre del cliente."},"description":{"type":"string","maxLength":2000},"priority":{"type":"string","enum":["urgent","high","normal","low"],"description":"Por defecto normal."},"assignee":{"type":"string","maxLength":120,"description":"Persona (nombre, email o id)."},"start_date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"end_date":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Vencimiento AAAA-MM-DD."},"estimate_minutes":{"type":"integer","minimum":0,"maximum":100000}},"required":["title"],"additionalProperties":false},
  "read_only":false,"requires":["tareas:manage"]},
 {"name":"create_deal","title":"Crear oportunidad","description":"Usala para cargar una oportunidad comercial en el pipeline: de un cliente existente (`client`) o de una empresa nueva (`company`). Importe en centavos; la probabilidad por defecto sale de la etapa.",
  "input_schema":{"type":"object","x-max-bytes":16384,"properties":{"title":{"type":"string","minLength":2,"maxLength":200},"company":{"type":"string","maxLength":160,"description":"Empresa (si no es un cliente existente)."},"client":{"type":"string","maxLength":120,"description":"Id o nombre de un cliente existente."},"contact_name":{"type":"string","maxLength":120},"contact_email":{"type":"string","maxLength":120},"contact_phone":{"type":"string","maxLength":40},"source":{"type":"string","enum":["referral","web","ads","outbound","event","partner","other"]},"stage":{"type":"string","enum":["lead","qualified","proposal","negotiation"],"description":"Por defecto lead."},"value_cents":{"type":"integer","minimum":0},"currency":{"type":"string","pattern":"^[A-Za-z]{3}$"},"value_kind":{"type":"string","enum":["monthly","one_off"],"description":"Por defecto monthly."},"probability":{"type":"integer","minimum":0,"maximum":100},"expected_close_on":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"notes":{"type":"string","maxLength":4000}},"required":["title"],"additionalProperties":false},
  "read_only":false,"requires":["crm:manage"]}
]$json$::jsonb
$$;

CREATE FUNCTION assistant.catalog() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT assistant.catalog_read() || assistant.catalog_write() $$;

-- ============================================================================================================ compuerta: alcance y límite de escritura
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

-- ============================================================================================================ assistant_call: errores de escritura legibles
CREATE OR REPLACE FUNCTION public.assistant_call(p_token text, p_tool text, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_gate jsonb; v_prev_role text := coalesce(current_setting('role', true), 'none'); v_prev_claims text := coalesce(current_setting('request.jwt.claims', true), '');
    v_data jsonb; v_state text; v_msg text; v_constraint text; v_code text; v_capped jsonb; v_audit uuid;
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
        GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT, v_constraint = CONSTRAINT_NAME;
        PERFORM set_config('role', v_prev_role, true);
        PERFORM set_config('request.jwt.claims', v_prev_claims, true);
        v_data := NULL;   -- (el bloque deshace todo lo que la herramienta hubiera escrito)
    END;
    IF v_state IS NOT NULL THEN
        v_code := CASE WHEN v_state = '42501' THEN 'forbidden' WHEN v_state = 'P0002' THEN 'not_found' WHEN v_state = 'AF409' THEN 'ambiguous'
                       WHEN v_state = '23505' THEN 'conflict'
                       WHEN v_state IN ('22023', '22007', '22008', '22P02', '22003', '23514', '23502', '23503', '22001') THEN 'invalid_args' ELSE 'internal_error' END;
        v_msg := CASE
            WHEN v_code = 'forbidden' THEN CASE WHEN v_msg LIKE 'No tenés permiso para %' THEN v_msg ELSE 'No tenés permiso para esa operación.' END
            WHEN v_code = 'conflict' THEN CASE WHEN v_msg LIKE 'duplicate key%' THEN 'Ya existe un registro igual.' ELSE v_msg END
            WHEN v_state = '23514' THEN CASE WHEN v_msg LIKE 'new row for relation%' THEN format('Los datos no cumplen la regla «%s».', coalesce(v_constraint, 'de la base')) ELSE v_msg END
            WHEN v_state IN ('23502', '23503') THEN 'Falta un dato obligatorio o apunta a algo que no existe.'
            WHEN v_state = '22023' THEN v_msg
            WHEN v_code = 'invalid_args' THEN 'Los argumentos no son válidos.'
            WHEN v_code = 'internal_error' THEN 'No se pudo completar la operación.'
            ELSE v_msg END;
        PERFORM assistant.gate_end(v_audit, false, v_code, NULL);
        RETURN assistant.err(v_code, v_msg);
    END IF;
    v_capped := assistant.cap(v_data);
    PERFORM assistant.gate_end(v_audit, true, NULL, (v_capped ->> 'rows')::int);
    RETURN jsonb_build_object('ok', true, 'data', v_capped -> 'data');
END $$;

-- ============================================================================================================ ayudantes (SECURITY INVOKER: corren como la persona)
-- Persona del equipo por id, email o nombre (exacto; si no, parte del nombre). NULL si no se pide ninguna.
CREATE FUNCTION assistant.resolve_member(p text) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_q text := btrim(coalesce(p, '')); v_n int; v_id uuid; v_like text;
BEGIN
    IF v_q = '' THEN RETURN NULL; END IF;
    IF v_q ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT id INTO v_id FROM public.member_public WHERE id = v_q::uuid AND active;
    ELSE
        SELECT count(*) INTO v_n FROM public.member_public WHERE active AND (lower(name) = lower(v_q) OR lower(email) = lower(v_q));
        IF v_n > 1 THEN RAISE EXCEPTION 'Hay varias personas con ese nombre: usá el id o el email.' USING ERRCODE = 'AF409'; END IF;
        IF v_n = 1 THEN SELECT id INTO v_id FROM public.member_public WHERE active AND (lower(name) = lower(v_q) OR lower(email) = lower(v_q));
        ELSE
            v_like := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
            SELECT count(*) INTO v_n FROM public.member_public WHERE active AND name ILIKE '%' || v_like || '%' ESCAPE '\';
            IF v_n > 1 THEN RAISE EXCEPTION 'Hay varias personas que coinciden con «%»: usá el id o el email.', left(v_q, 40) USING ERRCODE = 'AF409'; END IF;
            IF v_n = 1 THEN SELECT id INTO v_id FROM public.member_public WHERE active AND name ILIKE '%' || v_like || '%' ESCAPE '\'; END IF;
        END IF;
    END IF;
    IF v_id IS NULL THEN RAISE EXCEPTION 'No encontramos a esa persona del equipo.' USING ERRCODE = 'P0002'; END IF;
    RETURN v_id;
END $$;

-- Cliente (no interno ni archivado) por id o nombre (exacto; si no, parte del nombre); ambiguo → AF409, ninguno → P0002.
CREATE FUNCTION assistant.resolve_client(p text) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_q text := btrim(coalesce(p, '')); v_n int; v_id uuid; v_like text;
BEGIN
    IF v_q = '' THEN RAISE EXCEPTION 'Falta el cliente.' USING ERRCODE = '22023'; END IF;
    IF v_q ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT id INTO v_id FROM public.client WHERE id = v_q::uuid AND NOT is_internal AND archived_at IS NULL;
    ELSE
        SELECT count(*) INTO v_n FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND lower(name) = lower(v_q);
        IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios clientes con ese nombre: usá el id (search_clients).' USING ERRCODE = 'AF409'; END IF;
        IF v_n = 1 THEN SELECT id INTO v_id FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND lower(name) = lower(v_q);
        ELSE
            v_like := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
            SELECT count(*) INTO v_n FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND name ILIKE '%' || v_like || '%' ESCAPE '\';
            IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios clientes que coinciden: usá el id (search_clients).' USING ERRCODE = 'AF409'; END IF;
            IF v_n = 1 THEN SELECT id INTO v_id FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND name ILIKE '%' || v_like || '%' ESCAPE '\'; END IF;
        END IF;
    END IF;
    IF v_id IS NULL THEN RAISE EXCEPTION 'No encontramos ese cliente.' USING ERRCODE = 'P0002'; END IF;
    RETURN v_id;
END $$;

-- Proyecto (no archivado) por id o nombre, opcionalmente dentro de un cliente.
CREATE FUNCTION assistant.resolve_project(p text, p_client uuid DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_q text := btrim(coalesce(p, '')); v_n int; v_id uuid; v_like text;
BEGIN
    IF v_q = '' THEN RAISE EXCEPTION 'Falta el proyecto.' USING ERRCODE = '22023'; END IF;
    IF v_q ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT id INTO v_id FROM public.project WHERE id = v_q::uuid AND archived_at IS NULL AND (p_client IS NULL OR client_id = p_client);
    ELSE
        SELECT count(*) INTO v_n FROM public.project WHERE archived_at IS NULL AND lower(name) = lower(v_q) AND (p_client IS NULL OR client_id = p_client);
        IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios proyectos con ese nombre: usá el id.' USING ERRCODE = 'AF409'; END IF;
        IF v_n = 1 THEN SELECT id INTO v_id FROM public.project WHERE archived_at IS NULL AND lower(name) = lower(v_q) AND (p_client IS NULL OR client_id = p_client);
        ELSE
            v_like := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
            SELECT count(*) INTO v_n FROM public.project WHERE archived_at IS NULL AND name ILIKE '%' || v_like || '%' ESCAPE '\' AND (p_client IS NULL OR client_id = p_client);
            IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios proyectos que coinciden: usá el id.' USING ERRCODE = 'AF409'; END IF;
            IF v_n = 1 THEN SELECT id INTO v_id FROM public.project WHERE archived_at IS NULL AND name ILIKE '%' || v_like || '%' ESCAPE '\' AND (p_client IS NULL OR client_id = p_client); END IF;
        END IF;
    END IF;
    IF v_id IS NULL THEN RAISE EXCEPTION 'No encontramos ese proyecto.' USING ERRCODE = 'P0002'; END IF;
    RETURN v_id;
END $$;

-- ============================================================================================================ herramientas de escritura
CREATE FUNCTION assistant.t_create_client(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_set public.tenant_settings := private.settings_of(private.current_tenant()); v_name text := btrim(a ->> 'name'); v_c public.client; v_dup uuid;
BEGIN
    IF NOT private.has_perm('clientes:manage') THEN PERFORM assistant.forbid('crear clientes'); END IF;
    IF v_name = '' THEN RAISE EXCEPTION '«name» no puede estar vacío.' USING ERRCODE = '22023'; END IF;
    SELECT id INTO v_dup FROM public.client WHERE NOT is_internal AND archived_at IS NULL AND lower(name) = lower(v_name) LIMIT 1;
    IF v_dup IS NOT NULL THEN RAISE EXCEPTION 'Ya existe un cliente con ese nombre (id %): usá update_client para cambiarlo.', v_dup USING ERRCODE = '23505'; END IF;
    INSERT INTO public.client (name, legal_name, cuit, tax_condition, country, currency, status, industry, website, notes, started_on, owner_id)
    VALUES (v_name, nullif(btrim(a ->> 'legal_name'), ''), nullif(btrim(a ->> 'cuit'), ''), coalesce(a ->> 'tax_condition', 'RI'), upper(coalesce(a ->> 'country', 'AR')),
            upper(coalesce(a ->> 'currency', v_set.currency)), coalesce(a ->> 'status', 'onboarding'), nullif(btrim(a ->> 'industry'), ''), nullif(btrim(a ->> 'website'), ''),
            nullif(btrim(a ->> 'notes'), ''), coalesce((a ->> 'started_on')::date, assistant.today()), assistant.resolve_member(a ->> 'owner'))
    RETURNING * INTO v_c;
    RETURN jsonb_build_object('created', true, 'client', jsonb_build_object('id', v_c.id, 'name', assistant.clip(v_c.name), 'status', v_c.status, 'currency', v_c.currency,
                                                                          'tax_condition', v_c.tax_condition, 'started_on', v_c.started_on));
END $$;

CREATE FUNCTION assistant.t_update_client(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_id uuid; v_c public.client;
BEGIN
    IF NOT private.has_perm('clientes:manage') THEN PERFORM assistant.forbid('editar clientes'); END IF;
    IF NOT EXISTS (SELECT 1 FROM jsonb_object_keys(a) k WHERE k <> 'client') THEN RAISE EXCEPTION 'Mandá al menos un campo para cambiar.' USING ERRCODE = '22023'; END IF;
    v_id := assistant.resolve_client(a ->> 'client');
    UPDATE public.client SET
        name = coalesce(nullif(btrim(a ->> 'name'), ''), name),
        legal_name = CASE WHEN a ? 'legal_name' THEN nullif(btrim(a ->> 'legal_name'), '') ELSE legal_name END,
        cuit = CASE WHEN a ? 'cuit' THEN nullif(btrim(a ->> 'cuit'), '') ELSE cuit END,
        tax_condition = coalesce(a ->> 'tax_condition', tax_condition),
        country = upper(coalesce(a ->> 'country', country)),
        currency = upper(coalesce(a ->> 'currency', currency)),
        status = coalesce(a ->> 'status', status),
        health = coalesce(a ->> 'health', health),
        industry = CASE WHEN a ? 'industry' THEN nullif(btrim(a ->> 'industry'), '') ELSE industry END,
        website = CASE WHEN a ? 'website' THEN nullif(btrim(a ->> 'website'), '') ELSE website END,
        notes = CASE WHEN a ? 'notes' THEN nullif(btrim(a ->> 'notes'), '') ELSE notes END,
        owner_id = CASE WHEN nullif(btrim(a ->> 'owner'), '') IS NOT NULL THEN assistant.resolve_member(a ->> 'owner') ELSE owner_id END
     WHERE id = v_id
    RETURNING * INTO v_c;
    IF NOT FOUND THEN RAISE EXCEPTION 'No encontramos ese cliente.' USING ERRCODE = 'P0002'; END IF;
    RETURN jsonb_build_object('updated', true, 'client', jsonb_build_object('id', v_c.id, 'name', assistant.clip(v_c.name), 'status', v_c.status, 'health', v_c.health,
                                                                          'currency', v_c.currency, 'tax_condition', v_c.tax_condition));
END $$;

CREATE FUNCTION assistant.t_create_project(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_cid uuid; v_cur text; v_p public.project; v_kind text := a ->> 'kind';
BEGIN
    IF NOT private.has_perm('proyectos:manage') THEN PERFORM assistant.forbid('crear proyectos'); END IF;
    v_cid := assistant.resolve_client(a ->> 'client');
    SELECT currency INTO v_cur FROM public.client WHERE id = v_cid;
    INSERT INTO public.project (client_id, name, kind, currency, fee_cents, pricing, hourly_rate_cents, hours_budget_minutes, rollover, rollover_cap_minutes, start_on, end_on, owner_id)
    VALUES (v_cid, btrim(a ->> 'name'), v_kind, upper(coalesce(a ->> 'currency', v_cur)), coalesce((a ->> 'fee_cents')::bigint, 0),
            CASE WHEN v_kind = 'retainer' THEN 'fixed' ELSE coalesce(a ->> 'pricing', 'fixed') END, (a ->> 'hourly_rate_cents')::bigint, (a ->> 'hours_budget_minutes')::int,
            coalesce(a ->> 'rollover', 'none'), (a ->> 'rollover_cap_minutes')::int, coalesce((a ->> 'start_on')::date, assistant.today()), (a ->> 'end_on')::date,
            assistant.resolve_member(a ->> 'owner'))
    RETURNING * INTO v_p;
    RETURN jsonb_build_object('created', true, 'project', jsonb_build_object('id', v_p.id, 'name', assistant.clip(v_p.name), 'client_id', v_p.client_id, 'kind', v_p.kind,
        'currency', v_p.currency, 'fee_cents', v_p.fee_cents, 'hours_budget_minutes', v_p.hours_budget_minutes, 'start_on', v_p.start_on, 'end_on', v_p.end_on));
END $$;

CREATE FUNCTION assistant.t_log_hours(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_pid uuid; v_who uuid := coalesce(assistant.resolve_member(a ->> 'member'), private.current_member()); v_id uuid; v_date date := coalesce((a ->> 'date')::date, assistant.today());
BEGIN
    IF NOT (private.has_perm('horas:own') OR private.has_perm('horas:manage_all')) THEN PERFORM assistant.forbid('cargar horas'); END IF;
    IF v_who <> private.current_member() AND NOT private.has_perm('horas:manage_all') THEN PERFORM assistant.forbid('cargar horas de otra persona'); END IF;
    IF v_date > assistant.today() + 1 THEN RAISE EXCEPTION 'No se pueden cargar horas de una fecha futura.' USING ERRCODE = '22023'; END IF;
    v_pid := assistant.resolve_project(a ->> 'project');
    INSERT INTO public.time_entry (member_id, project_id, date, minutes, billable, note)
    VALUES (v_who, v_pid, v_date, (a ->> 'minutes')::int, coalesce((a ->> 'billable')::boolean, true), nullif(btrim(a ->> 'note'), ''))
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('created', true, 'time_entry', jsonb_build_object('id', v_id, 'project_id', v_pid,
        'project', assistant.clip((SELECT name FROM public.project WHERE id = v_pid)), 'date', v_date, 'minutes', (a ->> 'minutes')::int,
        'billable', coalesce((a ->> 'billable')::boolean, true), 'member_id', v_who));
END $$;

CREATE FUNCTION assistant.t_create_invoice(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_t uuid := private.current_tenant(); v_cid uuid; v_c public.client; v_set public.tenant_settings := private.settings_of(private.current_tenant()); v_type text; v_tax numeric;
    v_id uuid; l jsonb; v_inv jsonb;
BEGIN
    IF NOT private.has_perm('facturacion:manage') THEN PERFORM assistant.forbid('crear facturas'); END IF;
    v_cid := assistant.resolve_client(a ->> 'client');
    SELECT * INTO v_c FROM public.client WHERE id = v_cid;
    -- Tipo de comprobante e IVA según la condición fiscal de la agencia y del cliente (igual que invoice_from_period).
    v_type := CASE WHEN v_set.tax_condition = 'RI' THEN CASE v_c.tax_condition WHEN 'RI' THEN 'A' WHEN 'EXTERIOR' THEN 'E' ELSE 'B' END
                   WHEN v_set.tax_condition IN ('MONO', 'EXENTO') THEN CASE WHEN v_c.tax_condition = 'EXTERIOR' THEN 'E' ELSE 'C' END
                   ELSE 'none' END;
    v_tax := coalesce((a ->> 'tax_pct')::numeric, CASE WHEN v_type IN ('A', 'B') THEN 21 ELSE 0 END);
    INSERT INTO public.invoice (client_id, currency, fx_rate, tax_pct, fiscal_type, due_date, notes)
    VALUES (v_cid, upper(coalesce(a ->> 'currency', v_c.currency)), 1, v_tax, v_type, (a ->> 'due_date')::date, nullif(btrim(a ->> 'notes'), ''))
    RETURNING id INTO v_id;
    FOR l IN SELECT x FROM jsonb_array_elements(a -> 'lines') x LOOP
        INSERT INTO public.invoice_line (invoice_id, description, quantity, unit_cents, kind)
        VALUES (v_id, btrim(l ->> 'description'), coalesce((l ->> 'quantity')::numeric, 1), (l ->> 'unit_cents')::bigint, 'other');
    END LOOP;
    SELECT jsonb_build_object('id', i.id, 'status', i.status, 'client_id', i.client_id, 'currency', i.currency, 'fiscal_type', i.fiscal_type, 'tax_pct', i.tax_pct,
                              'subtotal_cents', i.subtotal_cents, 'tax_cents', i.tax_cents, 'total_cents', i.total_cents, 'due_date', i.due_date,
                              'lines', (SELECT count(*) FROM public.invoice_line x WHERE x.invoice_id = i.id))
      INTO v_inv FROM public.invoice i WHERE i.id = v_id;
    RETURN jsonb_build_object('created', true, 'invoice', coalesce(v_inv, jsonb_build_object('id', v_id, 'status', 'draft')), 'note', 'Queda en borrador: una persona la revisa y la emite desde Facturas.');
END $$;

CREATE FUNCTION assistant.t_create_retainer_invoice(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_pid uuid; v_id uuid; v_inv jsonb;
BEGIN
    IF NOT private.has_perm('facturacion:manage') THEN PERFORM assistant.forbid('crear facturas'); END IF;
    v_pid := assistant.resolve_project(a ->> 'project');
    v_id := public.invoice_from_period(v_pid, ((a ->> 'month') || '-01')::date, coalesce((a ->> 'include_expenses')::boolean, false));
    SELECT jsonb_build_object('id', i.id, 'status', i.status, 'client_id', i.client_id, 'currency', i.currency, 'fiscal_type', i.fiscal_type, 'tax_pct', i.tax_pct,
                              'subtotal_cents', i.subtotal_cents, 'tax_cents', i.tax_cents, 'total_cents', i.total_cents,
                              'lines', (SELECT count(*) FROM public.invoice_line x WHERE x.invoice_id = i.id))
      INTO v_inv FROM public.invoice i WHERE i.id = v_id;
    RETURN jsonb_build_object('created', true, 'invoice', coalesce(v_inv, jsonb_build_object('id', v_id, 'status', 'draft')), 'note', 'Queda en borrador: una persona la revisa y la emite desde Facturas.');
END $$;

CREATE FUNCTION assistant.t_create_task(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_cid uuid; v_pid uuid; v_id uuid;
BEGIN
    IF NOT private.has_perm('tareas:manage') THEN PERFORM assistant.forbid('crear tareas'); END IF;
    IF nullif(btrim(a ->> 'client'), '') IS NOT NULL THEN v_cid := assistant.resolve_client(a ->> 'client'); END IF;
    IF nullif(btrim(a ->> 'project'), '') IS NOT NULL THEN v_pid := assistant.resolve_project(a ->> 'project', v_cid); END IF;
    INSERT INTO public.task (project_id, client_id, title, description, priority, assigned_to, start_date, end_date, estimate_minutes)
    VALUES (v_pid, v_cid, btrim(a ->> 'title'), nullif(btrim(a ->> 'description'), ''), coalesce(a ->> 'priority', 'normal'), assistant.resolve_member(a ->> 'assignee'),
            (a ->> 'start_date')::date, (a ->> 'end_date')::date, (a ->> 'estimate_minutes')::int)
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('created', true, 'task', jsonb_build_object('id', v_id, 'title', assistant.clip(a ->> 'title'), 'project_id', v_pid, 'client_id', v_cid,
        'priority', coalesce(a ->> 'priority', 'normal'), 'end_date', (a ->> 'end_date')::date));
END $$;

CREATE FUNCTION assistant.t_create_deal(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_set public.tenant_settings := private.settings_of(private.current_tenant()); v_cid uuid; v_company text := nullif(btrim(a ->> 'company'), ''); v_stage text := coalesce(a ->> 'stage', 'lead');
    v_prob int; v_id uuid;
BEGIN
    IF NOT private.has_perm('crm:manage') THEN PERFORM assistant.forbid('crear oportunidades'); END IF;
    IF nullif(btrim(a ->> 'client'), '') IS NOT NULL THEN v_cid := assistant.resolve_client(a ->> 'client'); END IF;
    IF v_cid IS NULL AND v_company IS NULL THEN RAISE EXCEPTION 'Indicá un cliente existente (client) o el nombre de la empresa (company).' USING ERRCODE = '22023'; END IF;
    v_prob := coalesce((a ->> 'probability')::int, CASE v_stage WHEN 'lead' THEN 10 WHEN 'qualified' THEN 25 WHEN 'proposal' THEN 50 WHEN 'negotiation' THEN 75 END);
    INSERT INTO public.deal (title, client_id, company_name, contact_name, contact_email, contact_phone, source, stage, value_cents, currency, value_kind, probability, expected_close_on, notes)
    VALUES (btrim(a ->> 'title'), v_cid, v_company, nullif(btrim(a ->> 'contact_name'), ''), nullif(btrim(a ->> 'contact_email'), ''), nullif(btrim(a ->> 'contact_phone'), ''),
            coalesce(a ->> 'source', 'other'), v_stage, coalesce((a ->> 'value_cents')::bigint, 0), upper(coalesce(a ->> 'currency', v_set.report_currency)),
            coalesce(a ->> 'value_kind', 'monthly'), v_prob, (a ->> 'expected_close_on')::date, nullif(btrim(a ->> 'notes'), ''))
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('created', true, 'deal', jsonb_build_object('id', v_id, 'title', assistant.clip(a ->> 'title'), 'stage', v_stage, 'probability', v_prob,
        'value_cents', coalesce((a ->> 'value_cents')::bigint, 0), 'client_id', v_cid));
END $$;

-- ============================================================================================================ permisos
-- Las funciones nuevas nacen con EXECUTE para PUBLIC: se cierra todo el esquema `assistant` y se reabre lo justo.
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant FROM anon'; END IF;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO authenticated, service_role;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION assistant.gate_begin(text, text, jsonb), assistant.gate_end(uuid, boolean, text, int), assistant.cap(jsonb), assistant.err(text, text) TO anon';
    END IF;
END $$;

REVOKE ALL ON FUNCTION public.create_assistant_token(text, int, boolean) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.create_assistant_token(text, int, boolean) FROM anon'; END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.create_assistant_token(text, int, boolean) TO authenticated, service_role;

-- assistant_call / assistant_tools: quedan como antes (anon + authenticated); CREATE OR REPLACE conserva los privilegios, se repiten por claridad.
REVOKE ALL ON FUNCTION public.assistant_call(text, text, jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.assistant_call(text, text, jsonb) TO anon'; END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.assistant_call(text, text, jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
