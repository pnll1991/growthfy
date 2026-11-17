-- Growthfy · agentes de IA como integrantes del equipo (docs/DATA-MODEL.md → «Agentes de IA»). Cada persona puede tener su propio Grok:
-- «Grok de Paolo», «Grok de Sol», cada uno con su nombre, su rol (permisos), su token y su rutina (URL + key del webhook de su Grok Bot).
--   * member.kind = 'ai' (agente) | 'human'. Un agente no inicia sesión: tiene una identidad propia (auth_user_id = un uuid que no es ningún
--     usuario de auth: nadie puede entrar con él) para que la base lo trate como integrante (RLS, permisos, autor de comentarios, token), sin
--     capacidad, tarifas ni dueño de agencia. member.ai_owner_id = la persona de quien es. No es una invitación pendiente ni recibe emails.
--   * create_ai_agent / update_ai_agent / list_ai_agents / create_ai_agent_token / revoke_ai_agent_tokens (equipo:manage; el dueño del agente
--     también crea y revoca sus tokens). La rutina se guarda cifrada (private.ai_agent_endpoint) por la Edge Function `connections`
--     (acción agent_endpoint) con ai_agent_service (solo service_role).
--   * «Que la haga la IA» con agente: request_task_ai(p_task, p_agent, p_message) — siempre se elige qué IA la trabaja (o la única activa).
--     El mensaje (lo que le decís a la IA) queda como comentario tuyo y va en el aviso. task_ai_run.agent_id / message / moved_from.
--   * Responder estilo chat: un comentario con @<agente> (de alguien que gestiona tareas) se lo pide a ese agente con el comentario como mensaje;
--     si ya la está trabajando, le llega como task.ai_message. Lo que comenta el agente sale con su nombre.
--   * Si la IA falla y había sido ella la que pasó la tarea a «En curso», la tarea vuelve sola a «Pendiente».
--   * Alertas: task_ai_failed (urgente) y task_ai_done para quien hizo el pedido.
--   * Webhooks: task.ai_requested / task.ai_canceled / task.ai_message llevan detail.agent y van a la rutina del agente si tiene una (si no,
--     a Growthfy Watch, como hoy). detail.message y detail.previous_attempt en task.ai_requested.
-- Vuelta atrás: rollback/20261214000100_ai_agents_drop.sql (BORRA los agentes, sus tokens y sus rutinas; los comentarios que dejaron quedan
-- sin autor).

BEGIN;

-- ============================================================================================================ integrantes: agentes de IA
ALTER TABLE public.member ADD COLUMN kind text NOT NULL DEFAULT 'human' CONSTRAINT member_kind_check CHECK (kind IN ('human', 'ai'));
ALTER TABLE public.member ADD COLUMN ai_owner_id uuid REFERENCES public.member(id) ON DELETE SET NULL;
ALTER TABLE public.member ADD CONSTRAINT member_ai_shape_check CHECK (
    (kind = 'human' AND ai_owner_id IS NULL)
    OR (kind = 'ai' AND NOT is_owner AND auth_user_id IS NOT NULL AND weekly_capacity_minutes = 0 AND cost_rate_cents = 0 AND bill_rate_cents = 0));
CREATE INDEX member_ai_owner_idx ON public.member (ai_owner_id) WHERE kind = 'ai';

-- Desde el navegador no se crea un agente ni se convierte a nadie en agente (eso va por create_ai_agent), y a un agente no se le tocan la
-- identidad, el dueño, la capacidad ni las tarifas.
CREATE FUNCTION private.member_ai_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NOT private.client_write() THEN RETURN NEW; END IF;
    IF TG_OP = 'INSERT' AND NEW.kind = 'ai' THEN
        RAISE EXCEPTION 'Los agentes de IA se crean desde Equipo → Agentes de IA.' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.kind IS DISTINCT FROM OLD.kind OR (OLD.kind = 'ai' AND (NEW.ai_owner_id IS DISTINCT FROM OLD.ai_owner_id
            OR NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id))) THEN
        RAISE EXCEPTION 'Los agentes de IA se editan desde Equipo → Agentes de IA.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b2_member_ai_guard BEFORE INSERT OR UPDATE ON public.member FOR EACH ROW EXECUTE FUNCTION private.member_ai_guard();

-- member_public: suma kind y ai_owner_id al final (la app los usa para separar personas de agentes)
CREATE OR REPLACE VIEW public.member_public WITH (security_barrier = true) AS
    SELECT m.id, m.tenant_id, m.auth_user_id, m.name, m.email, m.role_id, m.grants, m.denies, m.title, m.bill_rate_cents, m.rate_currency,
           m.weekly_capacity_minutes, m.active, m.is_owner, m.created_at, m.kind, m.ai_owner_id
      FROM public.member m
     WHERE m.tenant_id = private.current_tenant();

-- Invitaciones pendientes: solo personas (un agente no tiene cuenta de auth y nunca «entra»)
CREATE OR REPLACE FUNCTION public.team_pending_invites() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT m.id FROM public.member m
      LEFT JOIN auth.users u ON u.id = m.auth_user_id
     WHERE m.tenant_id = private.current_tenant() AND m.kind = 'human'
       AND (m.auth_user_id IS NULL OR (u.email_confirmed_at IS NULL AND u.last_sign_in_at IS NULL))
$$;

-- Un agente no recibe emails ni WhatsApp (su email es inventado): la cola de avisos lo descarta en silencio.
CREATE FUNCTION private.notify_outbox_skip_ai() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.member m WHERE m.id = NEW.member_id AND m.kind = 'ai') THEN RETURN NULL; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER a_notify_outbox_skip_ai BEFORE INSERT ON public.notify_outbox FOR EACH ROW EXECUTE FUNCTION private.notify_outbox_skip_ai();

-- ============================================================================================================ rutina de cada agente
CREATE TABLE private.ai_agent_endpoint (
    member_id  uuid PRIMARY KEY REFERENCES public.member(id) ON DELETE CASCADE,
    tenant_id  uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    url        text NOT NULL CONSTRAINT ai_agent_endpoint_url_check CHECK (url ~ '^https://\S+$' AND length(url) <= 500),
    auth_enc   text NOT NULL,   -- la key del webhook de la rutina, cifrada por la Edge Function connections (AES-GCM, CONNECTIONS_SECRET_KEY)
    auth_hint  text CONSTRAINT ai_agent_endpoint_hint_check CHECK (length(auth_hint) <= 12),
    updated_by uuid REFERENCES public.member(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.ai_agent_endpoint ENABLE ROW LEVEL SECURITY;   -- sin políticas: solo la leen las funciones (dueño) y service_role
REVOKE ALL ON private.ai_agent_endpoint FROM PUBLIC;

-- ============================================================================================================ agentes: funciones
-- El agente (de la agencia de la sesión) o NULL.
CREATE FUNCTION private.ai_agent(p_id uuid) RETURNS public.member
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT m.* FROM public.member m WHERE m.id = p_id AND m.kind = 'ai' AND m.tenant_id = private.current_tenant()
$$;

-- ¿Quien llama administra este agente? (equipo:manage o es su dueño)
CREATE FUNCTION private.ai_agent_admin(p_agent public.member) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT p_agent.id IS NOT NULL AND (private.has_perm('equipo:manage') OR p_agent.ai_owner_id = private.current_member())
$$;

-- El rol de un agente: de la agencia y sin el permiso total («*», el de la dueña).
CREATE FUNCTION private.ai_agent_role_ok(p_role uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (SELECT 1 FROM public.role r WHERE r.id = p_role AND r.tenant_id = private.current_tenant() AND NOT ('*' = ANY (r.perms)))
$$;

CREATE FUNCTION private.ai_agent_json(m public.member, p_full boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT jsonb_build_object(
        'id', m.id, 'name', m.name, 'title', m.title, 'active', m.active, 'created_at', m.created_at,
        'owner', (SELECT jsonb_build_object('id', o.id, 'name', o.name) FROM public.member o WHERE o.id = m.ai_owner_id),
        'role', (SELECT jsonb_build_object('id', r.id, 'name', r.name) FROM public.role r WHERE r.id = m.role_id),
        'can_admin', private.ai_agent_admin(m))
    || CASE WHEN p_full THEN jsonb_build_object(
        'endpoint', (SELECT jsonb_build_object('host', substring(e.url FROM '^https://([^/?#]+)'), 'hint', e.auth_hint, 'updated_at', e.updated_at)
                       FROM private.ai_agent_endpoint e WHERE e.member_id = m.id),
        'tokens', coalesce((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'prefix', t.token_prefix, 'expires_at', t.expires_at, 'last_used_at', t.last_used_at,
                                     'scopes', to_jsonb(t.scopes)) ORDER BY t.created_at DESC)
                              FROM public.assistant_token t WHERE t.member_id = m.id AND t.revoked_at IS NULL AND t.expires_at > now()), '[]'::jsonb))
       ELSE '{}'::jsonb END
$$;

-- Los agentes de la agencia: todos los ven (para elegir a cuál pedirle); la rutina y los tokens, solo quien los administra.
CREATE FUNCTION public.list_ai_agents() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(jsonb_agg(private.ai_agent_json(m, private.ai_agent_admin(m)) ORDER BY m.active DESC, lower(m.name)), '[]'::jsonb)
      FROM public.member m
     WHERE m.tenant_id = private.require() AND m.kind = 'ai'
$$;

CREATE FUNCTION public.create_ai_agent(p_name text, p_owner uuid, p_role uuid, p_title text DEFAULT 'Agente de IA') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_name text := btrim(coalesce(p_name, '')); v_m public.member; v_id uuid := gen_random_uuid();
BEGIN
    IF NOT private.has_perm('equipo:manage') THEN RAISE EXCEPTION 'Solo quien administra el equipo puede crear agentes de IA.' USING ERRCODE = '42501'; END IF;
    IF length(v_name) NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'El nombre del agente necesita entre 2 y 100 caracteres.' USING ERRCODE = '22023'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.member o WHERE o.id = p_owner AND o.tenant_id = v_tenant AND o.kind = 'human' AND o.active) THEN
        RAISE EXCEPTION 'Elegí de quién es el agente (una persona activa del equipo).' USING ERRCODE = '22023';
    END IF;
    IF NOT private.ai_agent_role_ok(p_role) THEN
        RAISE EXCEPTION 'Elegí un rol para el agente (no puede ser el de dueño: un agente no tiene todos los permisos).' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM public.member x WHERE x.tenant_id = v_tenant AND lower(x.name) = lower(v_name)) THEN
        RAISE EXCEPTION 'Ya hay alguien del equipo con ese nombre.' USING ERRCODE = '23505';
    END IF;
    INSERT INTO public.member (id, tenant_id, auth_user_id, name, email, role_id, title, cost_rate_cents, bill_rate_cents, weekly_capacity_minutes, kind, ai_owner_id)
    VALUES (v_id, v_tenant, gen_random_uuid(), v_name, 'ia-' || replace(v_id::text, '-', '') || '@agentes.growthfy.invalid', p_role,
            nullif(left(btrim(coalesce(p_title, '')), 80), ''), 0, 0, 0, 'ai', p_owner)
    RETURNING * INTO v_m;
    RETURN private.ai_agent_json(v_m, true);
END $$;

CREATE FUNCTION public.update_ai_agent(p_agent uuid, p_name text DEFAULT NULL, p_role uuid DEFAULT NULL, p_owner uuid DEFAULT NULL, p_active boolean DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_a public.member := private.ai_agent(p_agent); v_name text := nullif(btrim(coalesce(p_name, '')), '');
BEGIN
    IF v_a.id IS NULL THEN RAISE EXCEPTION 'No existe ese agente.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.has_perm('equipo:manage') THEN RAISE EXCEPTION 'Solo quien administra el equipo puede editar agentes de IA.' USING ERRCODE = '42501'; END IF;
    IF v_name IS NOT NULL AND length(v_name) NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'El nombre del agente necesita entre 2 y 100 caracteres.' USING ERRCODE = '22023'; END IF;
    IF v_name IS NOT NULL AND EXISTS (SELECT 1 FROM public.member x WHERE x.tenant_id = v_a.tenant_id AND x.id <> v_a.id AND lower(x.name) = lower(v_name)) THEN
        RAISE EXCEPTION 'Ya hay alguien del equipo con ese nombre.' USING ERRCODE = '23505';
    END IF;
    IF p_role IS NOT NULL AND NOT private.ai_agent_role_ok(p_role) THEN
        RAISE EXCEPTION 'Elegí un rol para el agente (no puede ser el de dueño: un agente no tiene todos los permisos).' USING ERRCODE = '22023';
    END IF;
    IF p_owner IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.member o WHERE o.id = p_owner AND o.tenant_id = v_a.tenant_id AND o.kind = 'human' AND o.active) THEN
        RAISE EXCEPTION 'Elegí de quién es el agente (una persona activa del equipo).' USING ERRCODE = '22023';
    END IF;
    UPDATE public.member m SET name = coalesce(v_name, m.name), role_id = coalesce(p_role, m.role_id), ai_owner_id = coalesce(p_owner, m.ai_owner_id),
                               active = coalesce(p_active, m.active)
     WHERE m.id = v_a.id RETURNING * INTO v_a;
    -- desactivarlo corta sus tokens (no vuelven si se lo reactiva: se crea uno nuevo)
    IF p_active IS FALSE THEN UPDATE public.assistant_token t SET revoked_at = now() WHERE t.member_id = v_a.id AND t.revoked_at IS NULL; END IF;
    RETURN private.ai_agent_json(v_a, true);
END $$;

-- Token del agente (con escritura: tiene que poder informar su avance y comentar). Se muestra una sola vez; va a la bóveda de su Grok Bot.
CREATE FUNCTION public.create_ai_agent_token(p_agent uuid, p_expires_in_days int DEFAULT 90) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_a public.member := private.ai_agent(p_agent); v_days int := coalesce(p_expires_in_days, 90); v_token text; v_id uuid; v_exp timestamptz;
BEGIN
    IF v_a.id IS NULL THEN RAISE EXCEPTION 'No existe ese agente.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.ai_agent_admin(v_a) THEN RAISE EXCEPTION 'Solo quien administra el equipo o el dueño del agente pueden crear su token.' USING ERRCODE = '42501'; END IF;
    IF NOT v_a.active THEN RAISE EXCEPTION 'El agente está desactivado: activalo antes de crearle un token.' USING ERRCODE = '22023'; END IF;
    IF v_days NOT BETWEEN 1 AND 365 THEN RAISE EXCEPTION 'La duración del token va de 1 a 365 días.' USING ERRCODE = '22023'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('assistant_token:' || v_a.id::text, 0));
    IF (SELECT count(*) FROM public.assistant_token t WHERE t.member_id = v_a.id AND t.revoked_at IS NULL AND t.expires_at > now()) >= 3 THEN
        RAISE EXCEPTION 'El agente ya tiene 3 tokens activos: revocalos antes de crear otro.' USING ERRCODE = '23514';
    END IF;
    v_token := 'gf_pat_' || private.new_token();
    v_exp := now() + make_interval(days => v_days);
    INSERT INTO public.assistant_token (tenant_id, member_id, kind, label, token_hash, token_prefix, scopes, expires_at, created_by)
    VALUES (v_a.tenant_id, v_a.id, 'personal', left('Token de ' || v_a.name, 60), private.token_hash(v_token), left(v_token, 10), ARRAY['read', 'write'], v_exp,
            private.current_member())
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('id', v_id, 'token', v_token, 'prefix', left(v_token, 10), 'expires_at', v_exp, 'scopes', to_jsonb(ARRAY['read', 'write']));
END $$;

CREATE FUNCTION public.revoke_ai_agent_tokens(p_agent uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_a public.member := private.ai_agent(p_agent); v_n integer;
BEGIN
    IF v_a.id IS NULL THEN RAISE EXCEPTION 'No existe ese agente.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.ai_agent_admin(v_a) THEN RAISE EXCEPTION 'Solo quien administra el equipo o el dueño del agente pueden revocar sus tokens.' USING ERRCODE = '42501'; END IF;
    UPDATE public.assistant_token t SET revoked_at = now() WHERE t.member_id = v_a.id AND t.revoked_at IS NULL;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END $$;

-- La Edge Function `connections` (acción agent_endpoint) guarda la rutina: valida a la persona con su sesión (current_context) y llama acá con la
-- clave de servicio. p_args: { agent_id, caller_id, can_manage, url?, auth_enc?, hint? }. Acciones: check, set_endpoint, clear_endpoint.
CREATE FUNCTION public.ai_agent_service(p_action text, p_tenant uuid, p_args jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_a public.member; v_caller uuid := (p_args ->> 'caller_id')::uuid; v_url text := btrim(coalesce(p_args ->> 'url', ''));
BEGIN
    SELECT * INTO v_a FROM public.member m WHERE m.id = (p_args ->> 'agent_id')::uuid AND m.tenant_id = p_tenant AND m.kind = 'ai';
    IF v_a.id IS NULL THEN RAISE EXCEPTION 'No existe ese agente.' USING ERRCODE = 'P0002'; END IF;
    IF NOT (coalesce((p_args ->> 'can_manage')::boolean, false) OR v_a.ai_owner_id = v_caller) THEN
        RAISE EXCEPTION 'Solo quien administra el equipo o el dueño del agente pueden configurar su rutina.' USING ERRCODE = '42501';
    END IF;
    IF p_action = 'check' THEN RETURN jsonb_build_object('ok', true); END IF;
    IF p_action = 'clear_endpoint' THEN
        DELETE FROM private.ai_agent_endpoint e WHERE e.member_id = v_a.id;
        RETURN jsonb_build_object('endpoint', NULL);
    END IF;
    IF p_action = 'set_endpoint' THEN
        IF v_url !~ '^https://\S+$' OR length(v_url) > 500 THEN RAISE EXCEPTION 'La dirección del webhook tiene que empezar con https://.' USING ERRCODE = '22023'; END IF;
        IF coalesce(p_args ->> 'auth_enc', '') !~ '^v1:' THEN RAISE EXCEPTION 'Falta la key del webhook.' USING ERRCODE = '22023'; END IF;
        INSERT INTO private.ai_agent_endpoint (member_id, tenant_id, url, auth_enc, auth_hint, updated_by)
        VALUES (v_a.id, p_tenant, v_url, p_args ->> 'auth_enc', left(p_args ->> 'hint', 12), v_caller)
        ON CONFLICT (member_id) DO UPDATE SET url = EXCLUDED.url, auth_enc = EXCLUDED.auth_enc, auth_hint = EXCLUDED.auth_hint,
                                              updated_by = EXCLUDED.updated_by, updated_at = now();
        RETURN jsonb_build_object('endpoint', jsonb_build_object('host', substring(v_url FROM '^https://([^/?#]+)'), 'hint', left(p_args ->> 'hint', 12), 'updated_at', now()));
    END IF;
    RAISE EXCEPTION 'Acción desconocida.' USING ERRCODE = '22023';
END $$;

-- ============================================================================================================ pedidos a un agente
ALTER TABLE public.task_ai_run ADD COLUMN agent_id uuid REFERENCES public.member(id) ON DELETE SET NULL;
ALTER TABLE public.task_ai_run ADD COLUMN message text CONSTRAINT task_ai_run_message_len CHECK (length(message) <= 2000);
ALTER TABLE public.task_ai_run ADD COLUMN moved_from text CONSTRAINT task_ai_run_moved_check CHECK (moved_from IN ('pending', 'approved'));
CREATE INDEX task_ai_run_agent_idx ON public.task_ai_run (agent_id, requested_at DESC);
CREATE INDEX task_ai_run_requester_idx ON public.task_ai_run (requested_by, finished_at DESC);

ALTER TABLE private.webhook_event ADD COLUMN agent_id uuid;   -- a qué agente va (su rutina); NULL = Growthfy Watch
ALTER TABLE private.webhook_event DROP CONSTRAINT webhook_event_type_check;
ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
    'task.created', 'task.updated', 'task.overdue', 'task.approved', 'task.ai_requested', 'task.ai_canceled', 'task.ai_message', 'content.status_changed',
    'content.scheduled', 'content.rescheduled', 'content.unscheduled', 'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));

-- { id, name, owner: { id, name } } de un agente (o null)
CREATE FUNCTION private.webhook_agent(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT jsonb_build_object('id', m.id, 'name', m.name, 'owner', (SELECT jsonb_build_object('id', o.id, 'name', o.name) FROM public.member o WHERE o.id = m.ai_owner_id))
      FROM public.member m WHERE m.id = p_id
$$;

-- Los avisos de la IA (la versión de 20261212000100 + detail.agent, detail.message y detail.previous_attempt), dirigidos al agente.
CREATE OR REPLACE FUNCTION private.webhook_task_ai_emit(p_t public.task, p_r public.task_ai_run, p_type text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_desc text := nullif(btrim(coalesce(p_t.description, '')), ''); v_links jsonb; v_project jsonb; v_detail jsonb; v_prev jsonb; v_id uuid;
        v_today date := private.tenant_today(p_t.tenant_id);
BEGIN
    IF p_t.id IS NULL OR p_r.id IS NULL OR private.webhook_is_seed('task', p_t.id) THEN RETURN NULL; END IF;
    v_detail := jsonb_build_object('run_id', p_r.id, 'ai_status', p_r.status, 'ai_status_label', private.task_ai_status_label(p_r.status),
        'status_label', private.task_status_label(p_t.status), 'requested_by', private.webhook_member(p_r.requested_by), 'agent', private.webhook_agent(p_r.agent_id));
    IF p_type = 'task.ai_requested' THEN
        SELECT jsonb_build_object('id', p.id, 'name', p.name) INTO v_project FROM public.project p WHERE p.id = p_t.project_id;
        SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                   'type', 'content', 'id', l.id, 'name', l.title, 'status', l.status, 'status_label', private.content_status_label(l.status),
                   'channel', l.channel, 'format', l.format, 'path', '#/contenidos/' || l.id, 'asset_url', l.asset_url, 'published_url', l.published_url))
                   ORDER BY l.created_at DESC, l.id), '[]'::jsonb)
          INTO v_links
          FROM (SELECT ci.* FROM public.content_item ci WHERE ci.task_id = p_t.id ORDER BY ci.created_at DESC, ci.id LIMIT 20) l;
        -- lo que pasó la vez anterior (para que el bot no repita la misma pregunta)
        SELECT jsonb_build_object('run_id', x.id, 'status', x.status, 'note', x.note, 'finished_at', private.webhook_iso(x.finished_at), 'agent', private.webhook_agent(x.agent_id))
          INTO v_prev
          FROM public.task_ai_run x WHERE x.task_id = p_t.id AND x.id <> p_r.id AND x.finished_at IS NOT NULL ORDER BY x.finished_at DESC, x.id DESC LIMIT 1;
        v_detail := v_detail || jsonb_build_object(
            'title', p_t.title,
            'description', left(v_desc, 8000), 'description_truncated', coalesce(length(v_desc) > 8000, false),
            'message', p_r.message,
            'priority', p_t.priority, 'priority_label', private.task_priority_label(p_t.priority), 'urgent', p_t.priority = 'urgent', 'project', v_project,
            'due_in_days', p_t.end_date - v_today, 'overdue', p_t.status <> 'done' AND coalesce(p_t.end_date < v_today, false),
            'estimate_minutes', p_t.estimate_minutes, 'out_of_scope', p_t.out_of_scope,
            'created_by', private.webhook_member(p_t.created_by), 'approved_by', private.webhook_member(p_t.approved_by), 'links', v_links,
            'previous_attempt', v_prev);
    ELSE
        v_detail := v_detail || jsonb_build_object('canceled_by', private.webhook_member(p_r.canceled_by));
    END IF;
    v_id := private.webhook_emit_safe(p_type, p_t.tenant_id, p_t.client_id, 'task', p_t.id::text, p_t.title, p_t.status, p_t.assigned_to,
        jsonb_strip_nulls(jsonb_build_object('start_date', p_t.start_date, 'due_date', p_t.end_date, 'created_at', private.webhook_iso(p_t.created_at),
                           'requested_at', private.webhook_iso(p_r.requested_at), 'finished_at', private.webhook_iso(p_r.finished_at))),
        '#/tareas/' || p_t.id, v_detail, p_type || ':' || p_r.id, coalesce(p_r.finished_at, p_r.requested_at));
    IF v_id IS NOT NULL THEN UPDATE private.webhook_event e SET agent_id = p_r.agent_id WHERE e.id = v_id; END IF;
    RETURN v_id;
END $$;

-- Un mensaje para el agente mientras trabaja (un comentario con @agente): task.ai_message con el texto.
CREATE FUNCTION private.webhook_task_ai_message(p_t public.task, p_r public.task_ai_run, p_c public.task_comment) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
    IF p_t.id IS NULL OR p_r.id IS NULL OR private.webhook_is_seed('task', p_t.id) THEN RETURN NULL; END IF;
    v_id := private.webhook_emit_safe('task.ai_message', p_t.tenant_id, p_t.client_id, 'task', p_t.id::text, p_t.title, p_t.status, p_t.assigned_to,
        jsonb_build_object('requested_at', private.webhook_iso(p_r.requested_at), 'sent_at', private.webhook_iso(p_c.created_at)), '#/tareas/' || p_t.id,
        jsonb_build_object('run_id', p_r.id, 'ai_status', p_r.status, 'agent', private.webhook_agent(p_r.agent_id), 'title', p_t.title,
                           'message', left(p_c.body, 2000), 'comment_id', p_c.id, 'from', private.webhook_member(p_c.author_id)),
        'task.ai_message:' || p_c.id, p_c.created_at);
    IF v_id IS NOT NULL THEN UPDATE private.webhook_event e SET agent_id = p_r.agent_id WHERE e.id = v_id; END IF;
    RETURN v_id;
END $$;

-- Crea el pedido (sin validar permisos: lo hacen quienes la llaman) y avisa al agente.
CREATE FUNCTION private.task_ai_request(p_t public.task, p_agent uuid, p_message text, p_by uuid) RETURNS public.task_ai_run
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_r public.task_ai_run;
BEGIN
    INSERT INTO public.task_ai_run (tenant_id, task_id, requested_by, agent_id, message)
    VALUES (p_t.tenant_id, p_t.id, p_by, p_agent, nullif(left(btrim(coalesce(p_message, '')), 2000), ''))
    RETURNING * INTO v_r;
    PERFORM private.webhook_task_ai_emit(p_t, v_r, 'task.ai_requested');
    RETURN v_r;
END $$;

-- El agente para un pedido: el elegido (activo, de la agencia) o, si no se eligió, el propio (si quien pide es un agente) o el único activo.
CREATE FUNCTION private.task_ai_pick_agent(p_agent uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me public.member; v_n int; v_id uuid;
BEGIN
    IF p_agent IS NOT NULL THEN
        SELECT m.id INTO v_id FROM public.member m WHERE m.id = p_agent AND m.kind = 'ai' AND m.active AND m.tenant_id = private.current_tenant();
        IF v_id IS NULL THEN RAISE EXCEPTION 'Ese agente de IA no existe o está desactivado.' USING ERRCODE = '22023'; END IF;
        RETURN v_id;
    END IF;
    SELECT * INTO v_me FROM public.member m WHERE m.id = private.current_member();
    IF v_me.kind = 'ai' THEN RETURN v_me.id; END IF;
    SELECT count(*)::int, min(m.id::text)::uuid INTO v_n, v_id FROM public.member m WHERE m.tenant_id = private.current_tenant() AND m.kind = 'ai' AND m.active;
    IF v_n = 1 THEN RETURN v_id; END IF;
    IF v_n = 0 THEN RETURN NULL; END IF;   -- sin agentes: el pedido va a Growthfy Watch, como antes
    RAISE EXCEPTION 'Elegí qué IA la trabaja.' USING ERRCODE = '22023';
END $$;

DROP FUNCTION public.request_task_ai(uuid);
CREATE FUNCTION public.request_task_ai(p_task uuid, p_agent uuid DEFAULT NULL, p_message text DEFAULT NULL) RETURNS public.task_ai_run
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task := private.task_ai_task(p_task); v_me uuid := private.current_member(); v_agent uuid; v_r public.task_ai_run;
        v_msg text := nullif(btrim(coalesce(p_message, '')), '');
BEGIN
    IF v_me IS NULL OR v_t.id IS NULL THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.has_perm('tareas:manage') THEN
        RAISE EXCEPTION 'Solo quien gestiona las tareas puede pedirle a la IA que la trabaje.' USING ERRCODE = '42501';
    END IF;
    IF v_t.status = 'done' THEN RAISE EXCEPTION 'La tarea ya está terminada.' USING ERRCODE = '22023'; END IF;
    IF length(v_msg) > 2000 THEN RAISE EXCEPTION 'El mensaje para la IA puede tener hasta 2000 caracteres.' USING ERRCODE = '22023'; END IF;
    -- el brief: título + descripción + lo que le decís ahora
    IF length(btrim(coalesce(v_t.title, '') || ' ' || coalesce(v_t.description, '') || ' ' || coalesce(v_msg, ''))) < 20 THEN
        RAISE EXCEPTION 'Contale a la IA qué tiene que hacer: completá el título o la descripción (al menos 20 caracteres entre los dos).' USING ERRCODE = '22023';
    END IF;
    v_agent := private.task_ai_pick_agent(p_agent);
    IF EXISTS (SELECT 1 FROM public.task_ai_run r WHERE r.task_id = v_t.id AND r.status IN ('queued', 'working')) THEN
        RAISE EXCEPTION 'La IA ya tiene esta tarea en curso.' USING ERRCODE = '23505';
    END IF;
    v_r := private.task_ai_request(v_t, v_agent, v_msg, v_me);
    -- lo que le dijiste queda en el hilo, como comentario tuyo (sin volver a disparar el pedido por la mención)
    IF v_msg IS NOT NULL AND (SELECT kind FROM public.member WHERE id = v_me) = 'human' THEN
        PERFORM set_config('growthfy.ai_comment', 'on', true);
        INSERT INTO public.task_comment (tenant_id, task_id, author_id, body, mentions)
        VALUES (v_t.tenant_id, v_t.id, v_me, left(v_msg, 4000), CASE WHEN v_agent IS NOT NULL THEN ARRAY[v_agent] ELSE '{}'::uuid[] END);
        PERFORM set_config('growthfy.ai_comment', '', true);
    END IF;
    RETURN v_r;
EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'La IA ya tiene esta tarea en curso.' USING ERRCODE = '23505';
END $$;

-- La IA arrancó: «En curso» si estaba en Pendiente o Aprobada. Devuelve de dónde la movió (o NULL si no la movió).
CREATE FUNCTION private.task_ai_move(p_t public.task) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_from text;
BEGIN
    IF p_t.id IS NULL OR p_t.status NOT IN ('pending', 'approved') THEN RETURN NULL; END IF;
    UPDATE public.task t
       SET status = 'in_progress',
           position = coalesce((SELECT max(x.position) + 1 FROM public.task x WHERE x.tenant_id = p_t.tenant_id AND x.status = 'in_progress'), 0)
     WHERE t.id = p_t.id AND t.status IN ('pending', 'approved')
    RETURNING p_t.status INTO v_from;
    RETURN v_from;
END $$;

-- Lo que informa la IA. Además de 20261213000100: el agente del pedido puede informar; al arrancar guarda de dónde movió la tarea; si falla y
-- había sido ella la que la pasó a «En curso» (y sigue ahí), la tarea vuelve a «Pendiente». Si arranca sola (sin pedido), el pedido queda a
-- nombre del dueño del agente.
CREATE OR REPLACE FUNCTION private.task_ai_report(p_task uuid, p_status text, p_note text) RETURNS public.task_ai_run
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task := private.task_ai_task(p_task); v_me public.member; v_r public.task_ai_run; v_from text; v_pos double precision;
        v_note text := nullif(left(btrim(regexp_replace(coalesce(p_note, ''), '\s+', ' ', 'g')), 500), '');
BEGIN
    SELECT * INTO v_me FROM public.member m WHERE m.id = private.current_member();
    IF v_me.id IS NULL OR v_t.id IS NULL THEN RAISE EXCEPTION 'No encontré esa tarea (o no tenés permiso para verla).' USING ERRCODE = 'P0002'; END IF;
    IF p_status IS NULL OR p_status NOT IN ('working', 'done', 'failed') THEN
        RAISE EXCEPTION 'El estado tiene que ser working, done o failed.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_r FROM public.task_ai_run r WHERE r.task_id = v_t.id AND r.status IN ('queued', 'working') FOR UPDATE;
    IF NOT (private.has_perm('tareas:manage') OR v_t.assigned_to = v_me.id OR v_r.requested_by = v_me.id OR v_r.agent_id = v_me.id) THEN
        RAISE EXCEPTION 'No tenés permiso para informar el avance de la IA en esta tarea.' USING ERRCODE = '42501';
    END IF;
    IF v_r.id IS NULL THEN
        IF p_status <> 'working' THEN
            RAISE EXCEPTION 'No hay un pedido a la IA en curso para esta tarea: marcala primero como working.' USING ERRCODE = '22023';
        END IF;
        INSERT INTO public.task_ai_run (tenant_id, task_id, status, source, requested_by, agent_id, started_at, note)
        VALUES (v_t.tenant_id, v_t.id, 'working', 'bot', CASE WHEN v_me.kind = 'ai' THEN coalesce(v_me.ai_owner_id, v_me.id) ELSE v_me.id END,
                CASE WHEN v_me.kind = 'ai' THEN v_me.id END, now(), v_note)
        RETURNING * INTO v_r;
        v_from := private.task_ai_move(v_t);
        UPDATE public.task_ai_run r SET moved_from = v_from WHERE r.id = v_r.id RETURNING * INTO v_r;
        RETURN v_r;
    END IF;
    IF p_status = 'working' AND v_r.status = 'queued' THEN v_from := private.task_ai_move(v_t); END IF;
    UPDATE public.task_ai_run r
       SET status = p_status,
           started_at = CASE WHEN p_status = 'working' THEN coalesce(r.started_at, now()) ELSE r.started_at END,
           finished_at = CASE WHEN p_status IN ('done', 'failed') THEN now() END,
           moved_from = coalesce(v_from, r.moved_from),
           agent_id = coalesce(r.agent_id, CASE WHEN v_me.kind = 'ai' THEN v_me.id END),
           note = coalesce(v_note, r.note), updated_at = now()
     WHERE r.id = v_r.id
    RETURNING * INTO v_r;
    -- falló y la había movido ella: vuelve a «Pendiente» (si una persona ya la movió a otro lado, no se toca)
    IF p_status = 'failed' AND v_r.moved_from IS NOT NULL THEN
        SELECT coalesce(max(x.position) + 1, 0) INTO v_pos FROM public.task x WHERE x.tenant_id = v_t.tenant_id AND x.status = 'pending';
        UPDATE public.task t SET status = 'pending', position = v_pos WHERE t.id = v_t.id AND t.status = 'in_progress';
    END IF;
    RETURN v_r;
END $$;

-- ============================================================================================================ chat: @agente en un comentario
-- Un comentario de una persona que gestiona tareas que menciona a un agente: si no hay pedido en curso, se lo pide a ese agente con el comentario
-- como mensaje; si ese agente ya la está trabajando, le manda el comentario (task.ai_message). Nunca corta el comentario.
CREATE FUNCTION private.task_comment_ai() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_author public.member; v_t public.task; v_agent uuid; v_r public.task_ai_run;
BEGIN
    IF coalesce(current_setting('growthfy.ai_comment', true), '') = 'on' OR cardinality(NEW.mentions) = 0 THEN RETURN NULL; END IF;
    SELECT * INTO v_author FROM public.member m WHERE m.id = NEW.author_id;
    IF v_author.id IS NULL OR v_author.kind <> 'human' OR NOT private.has_perm('tareas:manage') THEN RETURN NULL; END IF;
    SELECT m.id INTO v_agent FROM public.member m WHERE m.id = ANY (NEW.mentions) AND m.kind = 'ai' AND m.active AND m.tenant_id = NEW.tenant_id
     ORDER BY array_position(NEW.mentions, m.id) LIMIT 1;
    IF v_agent IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO v_t FROM public.task t WHERE t.id = NEW.task_id;
    IF v_t.id IS NULL OR v_t.status = 'done' THEN RETURN NULL; END IF;
    BEGIN
        SELECT * INTO v_r FROM public.task_ai_run r WHERE r.task_id = v_t.id AND r.status IN ('queued', 'working');
        IF v_r.id IS NULL THEN
            PERFORM private.task_ai_request(v_t, v_agent, NEW.body, v_author.id);
        ELSIF v_r.agent_id = v_agent THEN
            PERFORM private.webhook_task_ai_message(v_t, v_r, NEW);
        END IF;
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'task_comment_ai: no se pudo avisar a la IA (%): %', NEW.task_id, SQLERRM;
    END;
    RETURN NULL;
END $$;
CREATE TRIGGER z_task_comment_ai AFTER INSERT ON public.task_comment FOR EACH ROW EXECUTE FUNCTION private.task_comment_ai();

-- ============================================================================================================ webhooks: cada agente a su rutina
-- La de 20261207000100 + `dest` (la rutina del agente, con la key cifrada) cuando el evento va a un agente que tiene una. Solo service_role.
CREATE OR REPLACE FUNCTION public.webhook_claim(p_limit integer DEFAULT 50, p_ids uuid[] DEFAULT NULL) RETURNS SETOF jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN QUERY
    WITH c AS (
        SELECT e.id FROM private.webhook_event e
         WHERE e.status = 'queued' AND e.next_attempt_at <= now() AND (e.locked_until IS NULL OR e.locked_until < now())
           AND (p_ids IS NULL OR e.id = ANY (p_ids))
         ORDER BY e.occurred_at, e.id
         LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
         FOR UPDATE SKIP LOCKED
    ), u AS (
        UPDATE private.webhook_event e SET attempts = e.attempts + 1, locked_until = now() + interval '5 minutes'
          FROM c WHERE e.id = c.id
        RETURNING e.*
    )
    SELECT jsonb_build_object('id', u.id, 'event_type', u.event_type, 'payload', u.payload, 'attempts', u.attempts)
           || CASE WHEN ep.member_id IS NOT NULL THEN jsonb_build_object('dest', jsonb_build_object('agent_id', ep.member_id, 'url', ep.url, 'auth_enc', ep.auth_enc))
                   ELSE '{}'::jsonb END
      FROM u LEFT JOIN private.ai_agent_endpoint ep ON ep.member_id = u.agent_id
     ORDER BY u.occurred_at, u.id;
END $$;

-- ============================================================================================================ alertas
ALTER FUNCTION public.current_alerts() RENAME TO current_alerts_pre_ai;
ALTER FUNCTION public.current_alerts_pre_ai() SET SCHEMA private;

CREATE FUNCTION public.current_alerts() RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_out jsonb[] := '{}';
    r record;
BEGIN
    -- el último pedido de cada tarea que pedí yo: con problemas (14 días, urgente) o lista (3 días)
    FOR r IN SELECT x.id, x.status, x.note, x.finished_at, t.id AS task_id, t.title, coalesce(a.name, 'La IA') AS agent
               FROM (SELECT DISTINCT ON (q.task_id) q.* FROM public.task_ai_run q WHERE q.tenant_id = v_tenant
                      ORDER BY q.task_id, q.status IN ('queued', 'working') DESC, q.requested_at DESC, q.id DESC) x
               JOIN public.task t ON t.id = x.task_id LEFT JOIN public.member a ON a.id = x.agent_id
              WHERE x.requested_by = v_me
                AND ((x.status = 'failed' AND x.finished_at >= now() - interval '14 days') OR (x.status = 'done' AND x.finished_at >= now() - interval '3 days'))
              ORDER BY x.finished_at, x.id LOOP
        v_out := v_out || CASE WHEN r.status = 'failed'
            THEN jsonb_build_object('event_key', 'task_ai_failed:' || r.id, 'rule', 'task_ai_failed', 'severity', 'critical',
                    'title', r.agent || ' no pudo terminar «' || r.title || '»', 'detail', coalesce(nullif(private.alert_snippet(r.note), ''), 'Revisá qué necesita en la tarea.'),
                    'entity_type', 'task', 'entity_id', r.task_id)
            ELSE jsonb_build_object('event_key', 'task_ai_done:' || r.id, 'rule', 'task_ai_done', 'severity', 'info',
                    'title', r.agent || ' terminó «' || r.title || '»', 'detail', coalesce(nullif(private.alert_snippet(r.note), ''), 'Revisá el resultado en la tarea.'),
                    'entity_type', 'task', 'entity_id', r.task_id) END;
    END LOOP;

    RETURN QUERY
        SELECT x.j FROM (
            SELECT b.j, 0 AS src, b.ord FROM private.current_alerts_pre_ai() WITH ORDINALITY AS b(j, ord)
            UNION ALL
            SELECT a.j || jsonb_build_object('created_at', private.tenant_today(v_tenant), 'read_at', s.read_at, 'snoozed_until', s.snoozed_until), 1, a.ord
              FROM unnest(v_out) WITH ORDINALITY AS a(j, ord)
              LEFT JOIN public.alert_state s ON s.member_id = v_me AND s.event_key = a.j ->> 'event_key'
        ) x
        ORDER BY CASE x.j ->> 'severity' WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, x.src, x.ord;
END $$;

-- ============================================================================================================ MCP
-- El pedido en JSON (20261212000100) + el agente y el mensaje.
CREATE OR REPLACE FUNCTION assistant.ai_run_json(r public.task_ai_run, p_done_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(
        'id', r.id, 'status', r.status, 'status_label', private.task_ai_status_label(r.status), 'source', r.source,
        'agent', assistant.person(r.agent_id), 'message_text', assistant.clip(r.message),
        'requested_by', assistant.person(r.requested_by), 'requested_at', assistant.iso(r.requested_at),
        'started_at', assistant.iso(r.started_at), 'finished_at', assistant.iso(r.finished_at),
        'canceled_by', assistant.person(r.canceled_by), 'note_text', assistant.clip(r.note),
        'live', r.finished_at IS NULL,
        'queue_seconds', floor(extract(epoch FROM coalesce(r.started_at, r.finished_at, now()) - r.requested_at))::bigint,
        'work_seconds', CASE WHEN r.started_at IS NOT NULL THEN floor(extract(epoch FROM coalesce(r.finished_at, now()) - r.started_at))::bigint END,
        'total_seconds', floor(extract(epoch FROM coalesce(r.finished_at, now()) - r.requested_at))::bigint,
        'to_done_seconds', CASE WHEN p_done_at >= r.requested_at THEN floor(extract(epoch FROM p_done_at - r.requested_at))::bigint END) END
$$;

-- get_task: cada comentario dice si lo escribió un agente de IA (from_ai).
ALTER FUNCTION assistant.t_get_task(jsonb) RENAME TO t_get_task_pre_agents;
CREATE FUNCTION assistant.t_get_task(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_res jsonb := assistant.t_get_task_pre_agents(a); v_ai uuid[];
BEGIN
    SELECT coalesce(array_agg(m.id), '{}') INTO v_ai FROM public.member_public m WHERE m.kind = 'ai';
    RETURN jsonb_set(v_res, '{comments}', coalesce((
        SELECT jsonb_agg(c || jsonb_build_object('from_ai', (c #>> '{author,id}')::uuid = ANY (v_ai)) ORDER BY o)
          FROM jsonb_array_elements(v_res -> 'comments') WITH ORDINALITY z(c, o)), '[]'::jsonb));
END $$;

ALTER FUNCTION assistant.catalog_write() RENAME TO catalog_write_pre_agents;
CREATE FUNCTION assistant.catalog_write() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_agg(CASE WHEN e ->> 'name' = 'request_task_ai'
                          THEN jsonb_set(jsonb_set(jsonb_set(e,
                               '{input_schema,properties,agent}', '{"type":"string","maxLength":120,"description":"Qué agente de IA la trabaja: nombre o id (por ejemplo «Grok de Sol»). Si no lo mandás: vos mismo si sos un agente, o el único agente activo."}'::jsonb),
                               '{input_schema,properties,message}', '{"type":"string","maxLength":2000,"description":"Lo que le decís a la IA para esta vez (opcional): queda como comentario y le llega en el aviso."}'::jsonb),
                               '{description}', to_jsonb((e ->> 'description') || ' Podés elegir qué agente (`agent`) y mandarle un mensaje (`message`).'))
                          ELSE e END ORDER BY o)
      FROM jsonb_array_elements(assistant.catalog_write_pre_agents()) WITH ORDINALITY x(e, o)
$$;

CREATE OR REPLACE FUNCTION assistant.t_request_task_ai(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_r public.task_ai_run; v_full jsonb; v_agent uuid; v_q text := nullif(btrim(a ->> 'agent'), ''); v_n int;
BEGIN
    IF NOT private.has_perm('tareas:manage') THEN PERFORM assistant.forbid('pedirle a la IA que trabaje una tarea (lo hace quien gestiona las tareas)'); END IF;
    IF v_q IS NOT NULL THEN
        IF v_q ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            SELECT m.id INTO v_agent FROM public.member_public m WHERE m.id = v_q::uuid AND m.kind = 'ai' AND m.active;
        ELSE
            SELECT count(*)::int, min(m.id::text)::uuid INTO v_n, v_agent FROM public.member_public m WHERE m.kind = 'ai' AND m.active AND lower(m.name) = lower(v_q);
            IF v_n = 0 THEN
                SELECT count(*)::int, min(m.id::text)::uuid INTO v_n, v_agent FROM public.member_public m WHERE m.kind = 'ai' AND m.active AND m.name ILIKE '%' || v_q || '%';
            END IF;
            IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios agentes que coinciden con «%»: usá el nombre completo.', v_q USING ERRCODE = 'AF409'; END IF;
        END IF;
        IF v_agent IS NULL THEN RAISE EXCEPTION 'No encontré ese agente de IA.' USING ERRCODE = 'P0002'; END IF;
    END IF;
    v_r := public.request_task_ai((a ->> 'task_id')::uuid, v_agent, a ->> 'message');
    v_full := assistant.t_get_task(jsonb_build_object('task_id', v_r.task_id, 'comments_limit', 10));
    RETURN jsonb_build_object('requested', true, 'notified', 'task.ai_requested') || v_full;
END $$;

-- ============================================================================================================ permisos
REVOKE ALL ON FUNCTION private.member_ai_guard(), private.notify_outbox_skip_ai(), private.ai_agent(uuid), private.ai_agent_admin(public.member),
    private.ai_agent_role_ok(uuid), private.ai_agent_json(public.member, boolean), public.list_ai_agents(), public.create_ai_agent(text, uuid, uuid, text),
    public.update_ai_agent(uuid, text, uuid, uuid, boolean), public.create_ai_agent_token(uuid, int), public.revoke_ai_agent_tokens(uuid),
    public.ai_agent_service(text, uuid, jsonb), private.webhook_agent(uuid), private.webhook_task_ai_message(public.task, public.task_ai_run, public.task_comment),
    private.task_ai_request(public.task, uuid, text, uuid), private.task_ai_pick_agent(uuid), public.request_task_ai(uuid, uuid, text), private.task_ai_move(public.task),
    private.task_comment_ai(), public.current_alerts(), private.current_alerts_pre_ai(), assistant.t_get_task(jsonb), assistant.catalog_write() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.list_ai_agents(), public.create_ai_agent(text, uuid, uuid, text), public.update_ai_agent(uuid, text, uuid, uuid, boolean),
                 public.create_ai_agent_token(uuid, int), public.revoke_ai_agent_tokens(uuid), public.ai_agent_service(text, uuid, jsonb), public.request_task_ai(uuid, uuid, text),
                 public.current_alerts(), private.current_alerts_pre_ai(), assistant.t_get_task(jsonb), assistant.t_get_task_pre_agents(jsonb), assistant.catalog_write(),
                 assistant.catalog_write_pre_agents() FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.ai_agent_service(text, uuid, jsonb) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.ai_agent_service(text, uuid, jsonb) TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role';
        EXECUTE 'GRANT ALL ON private.ai_agent_endpoint TO service_role';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.list_ai_agents(), public.create_ai_agent(text, uuid, uuid, text), public.update_ai_agent(uuid, text, uuid, uuid, boolean),
    public.create_ai_agent_token(uuid, int), public.revoke_ai_agent_tokens(uuid), public.request_task_ai(uuid, uuid, text), public.current_alerts(),
    assistant.t_get_task(jsonb), assistant.catalog_write() TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
