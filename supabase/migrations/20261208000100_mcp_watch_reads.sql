-- Growthfy · lecturas del MCP para «Growthfy Watch» (docs/DATA-MODEL.md → «Lecturas para Growthfy Watch», docs/WEBHOOKS.md).
-- Todo es de SOLO LECTURA: ninguna herramienta nueva escribe ni borra, y el cupo nuevo es solo para lecturas.
--   * content_item.published_at : cuándo se publicó de verdad (lo fija un disparador al pasar a `published`; no se edita a mano). Las ya
--     publicadas se completan con el post.published de la outbox o, si no hay, con su fecha y hora programadas (nunca en el futuro).
--   * private.content_calendar_status(status) : el estado del calendario que usa el bot (draft, pending_approval, approved, scheduled, published,
--     rejected) a partir del estado real de la pieza. Lo usan list_content_calendar y los webhooks de contenidos: los mismos nombres en los dos.
--   * Herramientas MCP nuevas (lectura, corren como la persona: RLS y permisos de siempre):
--       list_content_calendar(from, to, client?, channel?, status?, limit?)  piezas del calendario entre dos fechas
--       get_last_published(client?, channel?, limit?)                        última publicación por cliente y red
--       list_tasks(assignee?, status?, due_before?, client?, limit?)         tareas de todo el equipo (o las propias sin tareas:view)
--     Sin copys, descripciones, emails ni montos: solo ids, estados, fechas, nombres y la ruta (#/contenidos/<id>, #/tareas/<id>).
--   * Límite de uso del MCP (assistant.rate_limits): un token de SOLO LECTURA pasa de 120 a 600 llamadas por hora (ráfagas de un bot);
--     un token con escritura sigue en 120 por hora y en 60 escrituras por hora; la agencia pasa de 2000 a 10000 por día. El mensaje de
--     `rate_limited` dice el tope y en cuánto se libera. Vale igual para las herramientas de las conexiones (assistant_external_begin).
--   * Webhooks: `content.rescheduled` (una programada cambia de fecha u hora; antes salía como content.scheduled con previous_publish_at).
--     content.scheduled queda solo para «pasó a programada». Los eventos de contenidos suman detail.calendar_status, detail.status_label y
--     dates.published_at, alineados con list_content_calendar. Los content.scheduled que ya estaban en la cola no se tocan.
-- Las versiones anteriores de gate_begin, assistant_external_begin, webhook_emit y webhook_content_item quedan con el sufijo `_pre_watch`
-- (sin EXECUTE para anon ni authenticated) solo para la vuelta atrás: rollback/20261208000100_mcp_watch_reads_drop.sql.

BEGIN;

-- ============================================================================================================ contenidos: published_at
ALTER TABLE public.content_item ADD COLUMN published_at timestamptz;

-- Fecha de publicación cuando no se sabe la real: el horario programado en la zona de la agencia (sin hora: 23:59), nunca en el futuro.
CREATE FUNCTION private.content_published_guess(p_tenant uuid, p_on date, p_time time) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT least(now(), coalesce(private.webhook_local_ts(p_tenant, p_on, p_time), now()))
$$;

-- Ya publicadas: el post.published que haya en la outbox o, si no, el horario programado.
UPDATE public.content_item ci
   SET published_at = coalesce((SELECT min(e.occurred_at) FROM private.webhook_event e WHERE e.event_type = 'post.published' AND e.entity_id = ci.id::text),
                               private.content_published_guess(ci.tenant_id, ci.publish_on, ci.publish_time))
 WHERE ci.status = 'published' AND ci.published_at IS NULL;

-- Lo fija la base: al pasar a published, ahora; mientras siga publicada, no cambia; si deja de estarlo, se borra.
-- Una fila nueva ya publicada (datos de ejemplo, importación) toma la que trae o el horario programado.
CREATE FUNCTION private.content_item_published_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM 'published' THEN
        NEW.published_at := NULL;
    ELSIF TG_OP = 'INSERT' THEN
        NEW.published_at := coalesce(NEW.published_at, private.content_published_guess(NEW.tenant_id, NEW.publish_on, NEW.publish_time));
    ELSIF OLD.status IS DISTINCT FROM 'published' THEN
        NEW.published_at := now();
    ELSE
        NEW.published_at := coalesce(OLD.published_at, NEW.published_at);
    END IF;
    RETURN NEW;
END $$;
-- «c_»: corre después de b_content_item_biu (que puede cambiar el estado).
CREATE TRIGGER c_content_item_published_at BEFORE INSERT OR UPDATE ON public.content_item
    FOR EACH ROW EXECUTE FUNCTION private.content_item_published_at();

CREATE INDEX content_item_published_idx ON public.content_item (tenant_id, client_id, channel, published_at DESC) WHERE status = 'published';

-- Estado del calendario (el vocabulario del bot) a partir del estado real de la pieza.
CREATE FUNCTION private.content_calendar_status(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE p WHEN 'idea' THEN 'draft' WHEN 'in_progress' THEN 'draft' WHEN 'internal_review' THEN 'draft'
                  WHEN 'client_review' THEN 'pending_approval' WHEN 'changes_requested' THEN 'rejected' WHEN 'approved' THEN 'approved'
                  WHEN 'scheduled' THEN 'scheduled' WHEN 'published' THEN 'published' END
$$;

-- ============================================================================================================ catálogo
ALTER FUNCTION assistant.catalog_read() RENAME TO catalog_read_pre_watch;

CREATE FUNCTION assistant.catalog_read() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
SELECT assistant.catalog_read_pre_watch() || $json$[
 {"name":"list_content_calendar","title":"Calendario de contenidos","description":"Usala para ver las piezas del calendario de contenidos entre dos fechas (por fecha programada): cliente, red, formato, estado, fecha y hora programadas, fecha de publicación real, responsable y la ruta para abrirla en Growthfy. `calendar_status`: draft = borrador, pending_approval = por aprobar (esperando al cliente), approved = aprobada, scheduled = programada, published = publicada, rejected = rechazada (el cliente pidió cambios); `status` es el estado interno. Las piezas sin fecha no aparecen. Hasta 366 días por consulta.",
  "input_schema":{"type":"object","properties":{"from":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Desde AAAA-MM-DD (fecha programada)."},"to":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Hasta AAAA-MM-DD (inclusive)."},"client":{"type":"string","maxLength":120,"description":"Id o nombre del cliente (opcional)."},"channel":{"type":"string","enum":["instagram","facebook","tiktok","linkedin","x","youtube","blog","email","ads","other"],"description":"Red o canal (opcional)."},"status":{"type":"string","enum":["draft","pending_approval","approved","scheduled","published","rejected"],"description":"Solo las piezas en ese estado del calendario (opcional)."},"limit":{"type":"integer","minimum":1,"maximum":100,"description":"Cantidad máxima (100 por defecto)."}},"required":["from","to"],"additionalProperties":false},
  "read_only":true,"requires":["contenidos:view"]},
 {"name":"get_last_published","title":"Última publicación por cliente y red","description":"Usala para saber cuándo se publicó por última vez cada cliente en cada red (para detectar redes sin actividad): fecha de la última publicación, días desde entonces, la pieza y cuántas se publicaron en los últimos 30 días. Las que hace más tiempo que no publican van primero. Solo cuenta piezas marcadas como publicadas en Growthfy.",
  "input_schema":{"type":"object","properties":{"client":{"type":"string","maxLength":120,"description":"Id o nombre del cliente (opcional)."},"channel":{"type":"string","enum":["instagram","facebook","tiktok","linkedin","x","youtube","blog","email","ads","other"],"description":"Red o canal (opcional)."},"limit":{"type":"integer","minimum":1,"maximum":100,"description":"Cantidad máxima (100 por defecto)."}},"additionalProperties":false},
  "read_only":true,"requires":["contenidos:view"]},
 {"name":"list_tasks","title":"Tareas del equipo","description":"Usala para ver las tareas de todo el equipo: responsable, estado, prioridad, vencimiento, si está vencida, cliente, proyecto y la ruta para abrirla. Por defecto trae las abiertas (status = open: todo lo que no está terminado); `due_before` trae las que vencen ANTES de esa fecha (con la fecha de hoy, las vencidas). Sin permiso para ver las tareas de todos, solo las propias (`scope`: own). Las que vencen antes van primero; las sin fecha, al final.",
  "input_schema":{"type":"object","properties":{"assignee":{"type":"string","maxLength":120,"description":"Persona: nombre, email o id; «none» para las sin asignar (opcional)."},"status":{"type":"string","enum":["open","pending","in_progress","review","done","all"],"description":"Por defecto open (no terminadas)."},"due_before":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$","description":"Vencimiento anterior a AAAA-MM-DD (opcional)."},"client":{"type":"string","maxLength":120,"description":"Id o nombre del cliente (opcional)."},"limit":{"type":"integer","minimum":1,"maximum":100,"description":"Cantidad máxima (100 por defecto)."}},"additionalProperties":false},
  "read_only":true,"requires":["tareas:view"]}
]$json$::jsonb
$$;

-- ============================================================================================================ herramientas (SECURITY INVOKER: corren como la persona)
-- { id, name } de una persona del equipo (o null). Solo el nombre: nunca el email.
CREATE FUNCTION assistant.person(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT jsonb_build_object('id', m.id, 'name', assistant.clip(m.name)) FROM public.member_public m WHERE m.id = p_id
$$;
-- Instante en ISO 8601 UTC (como private.webhook_iso) y día + hora de la agencia de quien llama → instante (como private.webhook_local_ts).
CREATE FUNCTION assistant.iso(p timestamptz) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$;
CREATE FUNCTION assistant.local_ts(p_d date, p_t time) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT private.webhook_local_ts(private.current_tenant(), p_d, p_t) $$;
CREATE FUNCTION assistant.arg_limit100(a jsonb) RETURNS int
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT least(100, greatest(1, coalesce((a ->> 'limit')::int, 100))) $$;

CREATE FUNCTION assistant.t_list_content_calendar(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_from date := (a ->> 'from')::date; v_to date := (a ->> 'to')::date; v_cid uuid; v_channel text := a ->> 'channel'; v_st text := a ->> 'status';
    v_all boolean := private.has_perm('contenidos:view'); v_lim int := assistant.arg_limit100(a); v_total int; v_items jsonb;
BEGIN
    IF v_to < v_from THEN RAISE EXCEPTION 'La fecha «to» no puede ser anterior a «from».' USING ERRCODE = '22023'; END IF;
    IF v_to - v_from > 366 THEN RAISE EXCEPTION 'El rango puede tener hasta 366 días.' USING ERRCODE = '22023'; END IF;
    IF nullif(btrim(a ->> 'client'), '') IS NOT NULL THEN v_cid := assistant.resolve_client(a ->> 'client'); END IF;
    -- content_item está bajo RLS: sin contenidos:view solo ve las piezas que tiene asignadas
    WITH f AS (
        SELECT c.*, count(*) OVER () AS n, row_number() OVER (ORDER BY c.publish_on, c.publish_time NULLS LAST, c.id) AS o
          FROM public.content_item c
         WHERE c.publish_on BETWEEN v_from AND v_to
           AND (v_cid IS NULL OR c.client_id = v_cid) AND (v_channel IS NULL OR c.channel = v_channel)
           AND (v_st IS NULL OR private.content_calendar_status(c.status) = v_st))
    SELECT max(f.n)::int, jsonb_agg(jsonb_build_object(
               'id', f.id, 'title', assistant.clip(f.title), 'client', jsonb_build_object('id', f.client_id, 'name', assistant.clip(cl.name)),
               'channel', f.channel, 'format', f.format, 'status', f.status, 'status_label', private.content_status_label(f.status),
               'calendar_status', private.content_calendar_status(f.status),
               'publish_on', f.publish_on, 'publish_time', to_char(f.publish_time, 'HH24:MI'),
               'publish_at', assistant.iso(assistant.local_ts(f.publish_on, f.publish_time)),
               'published_at', assistant.iso(f.published_at), 'approved_at', assistant.iso(f.approved_at),
               'responsible', assistant.person(f.assigned_to), 'path', '#/contenidos/' || f.id) ORDER BY f.o)
      INTO v_total, v_items
      FROM f LEFT JOIN public.client cl ON cl.id = f.client_id
     WHERE f.o <= v_lim;
    RETURN jsonb_build_object('from', v_from, 'to', v_to, 'scope', CASE WHEN v_all THEN 'all' ELSE 'assigned' END, 'total', coalesce(v_total, 0),
        'truncated', coalesce(v_total, 0) > v_lim, 'items', coalesce(v_items, '[]'::jsonb));
END $$;

CREATE FUNCTION assistant.t_get_last_published(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_cid uuid; v_channel text := a ->> 'channel'; v_today date := assistant.today();
    v_tz text := coalesce((SELECT s.timezone FROM public.tenant_settings s WHERE s.tenant_id = private.current_tenant()), 'America/Argentina/Buenos_Aires');
    v_all boolean := private.has_perm('contenidos:view'); v_lim int := assistant.arg_limit100(a); v_total int; v_rows jsonb;
BEGIN
    IF nullif(btrim(a ->> 'client'), '') IS NOT NULL THEN v_cid := assistant.resolve_client(a ->> 'client'); END IF;
    -- la última publicada de cada cliente y red (las que hace más tiempo que no publican, primero)
    WITH p AS (
        SELECT c.client_id, c.channel, c.id, c.title, c.format, c.published_at, cl.name AS cname,
               row_number() OVER (PARTITION BY c.client_id, c.channel ORDER BY c.published_at DESC, c.id) AS rn,
               count(*) FILTER (WHERE c.published_at >= now() - interval '30 days') OVER (PARTITION BY c.client_id, c.channel) AS n30
          FROM public.content_item c JOIN public.client cl ON cl.id = c.client_id
         WHERE c.status = 'published' AND c.published_at IS NOT NULL AND NOT cl.is_internal AND cl.archived_at IS NULL
           AND (v_cid IS NULL OR c.client_id = v_cid) AND (v_channel IS NULL OR c.channel = v_channel)),
    f AS (SELECT p.*, count(*) OVER () AS n, row_number() OVER (ORDER BY p.published_at, p.cname, p.channel) AS o FROM p WHERE p.rn = 1)
    SELECT max(f.n)::int, jsonb_agg(jsonb_build_object(
               'client', jsonb_build_object('id', f.client_id, 'name', assistant.clip(f.cname)), 'channel', f.channel,
               'last_published_at', assistant.iso(f.published_at),
               'days_since', greatest(0, v_today - (f.published_at AT TIME ZONE v_tz)::date),
               'published_last_30d', f.n30,
               'content', jsonb_build_object('id', f.id, 'title', assistant.clip(f.title), 'format', f.format, 'path', '#/contenidos/' || f.id)) ORDER BY f.o)
      INTO v_total, v_rows
      FROM f WHERE f.o <= v_lim;
    RETURN jsonb_build_object('as_of', v_today, 'scope', CASE WHEN v_all THEN 'all' ELSE 'assigned' END, 'total', coalesce(v_total, 0),
        'truncated', coalesce(v_total, 0) > v_lim, 'channels', coalesce(v_rows, '[]'::jsonb));
END $$;

CREATE FUNCTION assistant.t_list_tasks(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_today date := assistant.today(); v_st text := coalesce(a ->> 'status', 'open'); v_due date := (a ->> 'due_before')::date;
    v_who text := nullif(btrim(a ->> 'assignee'), ''); v_mid uuid; v_none boolean := false; v_cid uuid;
    v_all boolean := private.has_perm('tareas:view'); v_lim int := assistant.arg_limit100(a); v_total int; v_items jsonb;
BEGIN
    IF lower(v_who) IN ('none', 'nadie', 'sin asignar') THEN v_none := true;
    ELSIF v_who IS NOT NULL THEN v_mid := assistant.resolve_member(v_who);
    END IF;
    IF nullif(btrim(a ->> 'client'), '') IS NOT NULL THEN v_cid := assistant.resolve_client(a ->> 'client'); END IF;
    -- task está bajo RLS: sin tareas:view solo ve las propias
    WITH t AS (
        SELECT x.id, x.title, x.status, x.priority, x.assigned_to, coalesce(x.client_id, private.project_client(x.project_id)) AS client_id, x.project_id,
               x.start_date, x.end_date, x.done_at, CASE x.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END AS rk
          FROM public.task x
         WHERE CASE v_st WHEN 'open' THEN x.status <> 'done' WHEN 'all' THEN true ELSE x.status = v_st END
           AND (v_due IS NULL OR x.end_date < v_due)
           AND (NOT v_none OR x.assigned_to IS NULL) AND (v_mid IS NULL OR x.assigned_to = v_mid)),
    f AS (SELECT t.*, count(*) OVER () AS n, row_number() OVER (ORDER BY t.end_date NULLS LAST, t.rk, t.id) AS o
            FROM t WHERE v_cid IS NULL OR t.client_id = v_cid)
    SELECT max(f.n)::int, jsonb_agg(jsonb_build_object(
               'id', f.id, 'title_text', assistant.clip(f.title), 'status', f.status, 'priority', f.priority, 'assignee', assistant.person(f.assigned_to),
               'client', CASE WHEN f.client_id IS NOT NULL THEN jsonb_build_object('id', f.client_id, 'name', assistant.clip(cl.name)) END,
               'project', CASE WHEN f.project_id IS NOT NULL THEN jsonb_build_object('id', f.project_id, 'name', assistant.clip(pr.name)) END,
               'start_date', f.start_date, 'due_date', f.end_date, 'overdue', f.status <> 'done' AND coalesce(f.end_date < v_today, false),
               'days_overdue', CASE WHEN f.status <> 'done' AND f.end_date < v_today THEN v_today - f.end_date END,
               'done_at', assistant.iso(f.done_at), 'path', '#/tareas/' || f.id) ORDER BY f.o)
      INTO v_total, v_items
      FROM f LEFT JOIN public.client cl ON cl.id = f.client_id LEFT JOIN public.project pr ON pr.id = f.project_id
     WHERE f.o <= v_lim;
    RETURN jsonb_build_object('as_of', v_today, 'scope', CASE WHEN v_all THEN 'all' ELSE 'own' END, 'status', v_st, 'total', coalesce(v_total, 0),
        'truncated', coalesce(v_total, 0) > v_lim, 'tasks', coalesce(v_items, '[]'::jsonb));
END $$;

-- ============================================================================================================ límites de uso
-- Un lugar para los topes (docs/DATA-MODEL.md → «Límites de uso»).
CREATE FUNCTION assistant.rate_limits() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT '{"read_token_per_hour": 600, "write_token_per_hour": 120, "writes_per_hour": 60, "tenant_per_day": 10000}'::jsonb
$$;

-- «en 42 segundos» / «en 7 minutos»
CREATE FUNCTION assistant.wait_text(p_until timestamptz) RETURNS text
LANGUAGE sql VOLATILE SET search_path = '' AS $$
    SELECT CASE WHEN s < 120 THEN s || ' segundos' ELSE ceil(s / 60.0)::int || ' minutos' END
      FROM (SELECT greatest(1, ceil(extract(epoch FROM p_until - clock_timestamp())))::int AS s) x
$$;

-- NULL si el token puede hacer una llamada más; si no, el mensaje (con el tope y en cuánto se libera). Los rechazos por límite no cuentan.
-- Token de solo lectura: 600 por hora; con escritura: 120 por hora (las escrituras, además, 60 por hora: lo mira cada compuerta).
CREATE FUNCTION assistant.rate_check(p_t public.assistant_token) RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_l jsonb := assistant.rate_limits(); v_cap int; v_n int; v_free timestamptz;
BEGIN
    v_cap := CASE WHEN 'write' = ANY (p_t.scopes) THEN (v_l ->> 'write_token_per_hour')::int ELSE (v_l ->> 'read_token_per_hour')::int END;
    SELECT count(*) INTO v_n FROM public.ai_audit a
     WHERE a.token_id = p_t.id AND a.created_at >= clock_timestamp() - interval '1 hour' AND a.error_code IS DISTINCT FROM 'rate_limited';
    IF v_n >= v_cap THEN
        SELECT a.created_at + interval '1 hour' INTO v_free FROM public.ai_audit a
         WHERE a.token_id = p_t.id AND a.created_at >= clock_timestamp() - interval '1 hour' AND a.error_code IS DISTINCT FROM 'rate_limited'
         ORDER BY a.created_at OFFSET v_n - v_cap LIMIT 1;
        RETURN format('Demasiadas consultas seguidas: este token admite %s por hora. Probá de nuevo en %s.', v_cap, assistant.wait_text(v_free));
    END IF;
    v_cap := (v_l ->> 'tenant_per_day')::int;
    SELECT count(*) INTO v_n FROM public.ai_audit a
     WHERE a.tenant_id = p_t.tenant_id AND a.created_at >= clock_timestamp() - interval '1 day' AND a.error_code IS DISTINCT FROM 'rate_limited';
    IF v_n >= v_cap THEN
        SELECT a.created_at + interval '1 day' INTO v_free FROM public.ai_audit a
         WHERE a.tenant_id = p_t.tenant_id AND a.created_at >= clock_timestamp() - interval '1 day' AND a.error_code IS DISTINCT FROM 'rate_limited'
         ORDER BY a.created_at OFFSET v_n - v_cap LIMIT 1;
        RETURN format('La agencia llegó al máximo de %s consultas por día. Probá de nuevo en %s.', v_cap, assistant.wait_text(v_free));
    END IF;
    RETURN NULL;
END $$;

-- La compuerta de siempre (20261124000100_drop_oauth.sql) con el límite de assistant.rate_check. Lo demás, igual.
ALTER FUNCTION assistant.gate_begin(text, text, jsonb) RENAME TO gate_begin_pre_watch;
CREATE FUNCTION assistant.gate_begin(p_token text, p_tool text, p_args jsonb) RETURNS jsonb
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

    v_msg := assistant.rate_check(v_t);
    IF v_msg IS NOT NULL THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(p_args), false, 'rate_limited', 0);
        RETURN assistant.err('rate_limited', v_msg);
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
                       AND a.tool IN (SELECT w ->> 'name' FROM jsonb_array_elements(assistant.catalog_write()) w)) >= (assistant.rate_limits() ->> 'writes_per_hour')::int THEN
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

-- La de las conexiones (20261128000100_assistant_external.sql) con el mismo límite. Lo demás, igual.
ALTER FUNCTION public.assistant_external_begin(text, text, jsonb) RENAME TO external_begin_pre_watch;
ALTER FUNCTION public.external_begin_pre_watch(text, text, jsonb) SET SCHEMA assistant;
CREATE FUNCTION public.assistant_external_begin(p_token text, p_tool text, p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_invalid jsonb := assistant.err('invalid_token', 'Token inválido o vencido.');
    v_t public.assistant_token; v_k record; v_c public.connection; v_enc text; v_id uuid := gen_random_uuid(); v_msg text;
    v_tool_name text := left(coalesce(p_tool, '(vacío)'), 60); v_args jsonb := coalesce(p_args, '{}'::jsonb); v_write boolean;
BEGIN
    v_t := private.assistant_token_member(p_token);
    IF v_t.id IS NULL THEN RETURN v_invalid; END IF;
    PERFORM 1 FROM public.assistant_token WHERE id = v_t.id FOR UPDATE;   -- serializa las llamadas de un mismo token (como assistant_call)

    v_msg := assistant.rate_check(v_t);
    IF v_msg IS NOT NULL THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'rate_limited', 0);
        RETURN assistant.err('rate_limited', v_msg);
    END IF;

    SELECT * INTO v_k FROM private.assistant_external_catalog(v_t) k WHERE k.name = p_tool LIMIT 1;
    IF NOT FOUND THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'unknown_tool', 0);
        RETURN assistant.err('unknown_tool', 'Esa herramienta no existe o no está habilitada para el asistente.');
    END IF;
    IF jsonb_typeof(v_args) <> 'object' OR octet_length(v_args::text) > 16000 THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'invalid_args', 0);
        RETURN assistant.err('invalid_args', 'Los argumentos no son válidos o son demasiado grandes.');
    END IF;
    v_write := NOT coalesce((v_k.tool ->> 'read_only')::boolean, false);
    IF v_write AND (SELECT count(*) FROM public.ai_audit a WHERE a.token_id = v_t.id AND a.created_at >= clock_timestamp() - interval '1 hour'
                       AND a.error_code IS DISTINCT FROM 'rate_limited' AND a.args ? '_external_write') >= (assistant.rate_limits() ->> 'writes_per_hour')::int THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'rate_limited', 0);
        RETURN assistant.err('rate_limited', 'Demasiados cambios seguidos (máximo 60 por hora). Probá de nuevo más tarde.');
    END IF;

    SELECT * INTO v_c FROM public.connection WHERE id = v_k.connection_id;
    SELECT s.token_enc INTO v_enc FROM private.connection_secret s WHERE s.connection_id = v_c.id;
    IF v_enc IS NULL THEN
        INSERT INTO public.ai_audit (tenant_id, member_id, token_id, tool, args, ok, error_code, duration_ms)
        VALUES (v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name, assistant.audit_args(v_args), false, 'not_configured', 0);
        RETURN assistant.err('not_configured', 'A esa conexión le falta el token. Pedile a quien administra la agencia que lo cargue en Conexiones.');
    END IF;

    INSERT INTO public.ai_audit (id, tenant_id, member_id, token_id, tool, args, ok, error_code)
    VALUES (v_id, v_t.tenant_id, v_t.member_id, v_t.id, v_tool_name,
            CASE WHEN v_write THEN assistant.audit_args(v_args) || '{"_external_write":true}'::jsonb ELSE assistant.audit_args(v_args) END, false, 'pending');
    RETURN jsonb_build_object('ok', true, 'audit_id', v_id, 'endpoint_url', v_c.endpoint_url, 'token_enc', v_enc, 'remote_tool', v_k.remote_name);
END $$;

-- ============================================================================================================ webhooks
ALTER TABLE private.webhook_event DROP CONSTRAINT webhook_event_type_check;
ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
    'task.created', 'task.updated', 'task.overdue', 'content.status_changed', 'content.scheduled', 'content.rescheduled', 'content.unscheduled',
    'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));

-- El emisor de siempre; a los eventos de contenidos les suma detail.calendar_status y detail.status_label (los nombres de list_content_calendar).
ALTER FUNCTION private.webhook_emit(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz) RENAME TO webhook_emit_pre_watch;
CREATE FUNCTION private.webhook_emit(p_type text, p_tenant uuid, p_client uuid, p_entity_type text, p_entity_id text, p_name text, p_status text,
                                     p_responsible uuid, p_dates jsonb, p_path text, p_detail jsonb, p_dedupe text DEFAULT NULL,
                                     p_occurred timestamptz DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_detail jsonb := coalesce(p_detail, '{}'::jsonb);
BEGIN
    IF p_entity_type = 'content' THEN
        v_detail := v_detail || jsonb_build_object('calendar_status', private.content_calendar_status(p_status), 'status_label',
                                                   CASE WHEN p_status IS NOT NULL THEN private.content_status_label(p_status) END);
    END IF;
    RETURN private.webhook_emit_pre_watch(p_type, p_tenant, p_client, p_entity_type, p_entity_id, p_name, p_status, p_responsible, p_dates, p_path,
                                          v_detail, p_dedupe, p_occurred);
END $$;

--   client_review / changes_requested / approved → content.status_changed (salvo scheduled → approved, que es content.unscheduled)
--   → scheduled → content.scheduled · nueva fecha/hora de una programada → content.rescheduled (con previous_publish_at)
--   → published → post.published · DELETE de una programada → content.unscheduled (reason deleted)
-- dates: publish_at, previous_publish_at, approved_at y published_at (ISO UTC).
ALTER FUNCTION private.webhook_content_item() RENAME TO webhook_content_item_pre_watch;
CREATE FUNCTION private.webhook_content_item() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.content_item; v_type text; v_reason text; v_prev timestamptz; v_detail jsonb;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status IS DISTINCT FROM 'scheduled' THEN RETURN NULL; END IF;
        r := OLD; v_type := 'content.unscheduled'; v_reason := 'deleted';
    ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
        r := NEW;
        IF OLD.status = 'scheduled' AND NEW.status = 'approved' THEN v_type := 'content.unscheduled'; v_reason := 'unscheduled';
        ELSIF NEW.status IN ('client_review', 'changes_requested', 'approved') THEN v_type := 'content.status_changed';
        ELSIF NEW.status = 'scheduled' THEN v_type := 'content.scheduled';
        ELSIF NEW.status = 'published' THEN v_type := 'post.published';
        ELSE RETURN NULL;
        END IF;
    ELSIF NEW.status = 'scheduled' AND (NEW.publish_on, NEW.publish_time) IS DISTINCT FROM (OLD.publish_on, OLD.publish_time) THEN
        r := NEW; v_type := 'content.rescheduled';
        v_prev := private.webhook_local_ts(OLD.tenant_id, OLD.publish_on, OLD.publish_time);
    ELSE
        RETURN NULL;
    END IF;
    IF private.webhook_is_seed('content_item', r.id) THEN RETURN NULL; END IF;
    v_detail := jsonb_build_object('channel', r.channel, 'format', r.format);
    IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
        v_detail := v_detail || jsonb_build_object('changes', jsonb_build_object('status', jsonb_build_object(
            'from', OLD.status, 'to', NEW.status, 'from_label', private.content_status_label(OLD.status), 'to_label', private.content_status_label(NEW.status))));
    END IF;
    IF v_reason IS NOT NULL THEN v_detail := v_detail || jsonb_build_object('reason', v_reason); END IF;
    IF v_type = 'post.published' THEN v_detail := v_detail || jsonb_build_object('published_url', r.published_url); END IF;
    PERFORM private.webhook_emit_safe(v_type, r.tenant_id, r.client_id, 'content', r.id::text, r.title,
        CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE r.status END, r.assigned_to,
        jsonb_build_object('publish_at', private.webhook_iso(private.webhook_local_ts(r.tenant_id, r.publish_on, r.publish_time)),
                           'previous_publish_at', private.webhook_iso(v_prev), 'approved_at', private.webhook_iso(r.approved_at),
                           'published_at', private.webhook_iso(r.published_at)),
        '#/contenidos/' || r.id, v_detail, NULL, now());
    RETURN NULL;
END $$;
DROP TRIGGER z_content_item_webhook ON public.content_item;
CREATE TRIGGER z_content_item_webhook AFTER UPDATE OF status, publish_on, publish_time OR DELETE ON public.content_item
    FOR EACH ROW EXECUTE FUNCTION private.webhook_content_item();

-- ============================================================================================================ permisos
-- Las versiones anteriores quedan solo para la vuelta atrás: nadie más que el dueño (y service_role) las ejecuta.
REVOKE ALL ON FUNCTION assistant.gate_begin_pre_watch(text, text, jsonb), assistant.external_begin_pre_watch(text, text, jsonb),
    private.webhook_emit_pre_watch(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz),
    private.webhook_content_item_pre_watch(), assistant.catalog_read_pre_watch() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION assistant.gate_begin_pre_watch(text, text, jsonb), assistant.catalog_read_pre_watch() FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION assistant.gate_begin_pre_watch(text, text, jsonb), assistant.external_begin_pre_watch(text, text, jsonb) FROM authenticated';
    END IF;
END $$;

REVOKE ALL ON FUNCTION private.content_published_guess(uuid, date, time), private.content_item_published_at(), private.content_calendar_status(text),
    assistant.catalog_read(), assistant.person(uuid), assistant.iso(timestamptz), assistant.local_ts(date, time), assistant.arg_limit100(jsonb),
    assistant.t_list_content_calendar(jsonb), assistant.t_get_last_published(jsonb), assistant.t_list_tasks(jsonb), assistant.rate_limits(), assistant.wait_text(timestamptz), assistant.rate_check(public.assistant_token),
    assistant.gate_begin(text, text, jsonb), public.assistant_external_begin(text, text, jsonb),
    private.webhook_emit(text, uuid, uuid, text, text, text, text, uuid, jsonb, text, jsonb, text, timestamptz), private.webhook_content_item() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.content_published_guess(uuid, date, time), private.content_calendar_status(text), assistant.catalog_read(),
                 assistant.person(uuid), assistant.iso(timestamptz), assistant.local_ts(date, time), assistant.arg_limit100(jsonb), assistant.t_list_content_calendar(jsonb), assistant.t_get_last_published(jsonb),
                 assistant.t_list_tasks(jsonb), assistant.rate_limits(), assistant.wait_text(timestamptz), assistant.rate_check(public.assistant_token),
                 public.assistant_external_begin(text, text, jsonb) FROM anon';
        -- assistant_call (SECURITY INVOKER) corre con el rol de quien llama: anon tiene que poder pasar por la compuerta, como antes
        EXECUTE 'GRANT EXECUTE ON FUNCTION assistant.gate_begin(text, text, jsonb) TO anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.assistant_external_begin(text, text, jsonb) FROM authenticated';
    END IF;
END $$;
-- Las herramientas corren como la persona (authenticated): necesitan lo que usan.
GRANT EXECUTE ON FUNCTION assistant.gate_begin(text, text, jsonb), assistant.catalog_read(), assistant.person(uuid), assistant.iso(timestamptz),
    assistant.local_ts(date, time), assistant.arg_limit100(jsonb),
    assistant.t_list_content_calendar(jsonb), assistant.t_get_last_published(jsonb), assistant.t_list_tasks(jsonb),
    private.content_calendar_status(text), private.content_published_guess(uuid, date, time) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_external_begin(text, text, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
