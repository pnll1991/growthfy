-- Growthfy · columna «Aprobada» en el tablero de tareas y webhook `task.approved` hacia «Growthfy Watch» (docs/WEBHOOKS.md → `task.approved`).
-- La señal para que el bot de Growthfy arranque a trabajar una tarea: alguien que gestiona tareas la pasa a «Aprobada».
--   * task.status suma `approved` («Aprobada»): Pendiente → Aprobada → En curso → En revisión → Terminada.
--   * task.approved_at / task.approved_by : cuándo y quién la aprobó. Los fija la base (disparador c_task_approval) al ENTRAR a `approved`;
--     no se editan a mano, se conservan cuando la tarea sigue su camino (en curso, revisión, terminada) y se limpian si vuelve a «Pendiente».
--     Aprobar (entrar a `approved`) pide tareas:manage: la persona asignada sin ese permiso puede mover su tarea entre los demás estados, no aprobarla.
--   * Webhook task.approved: uno por cada ENTRADA a `approved` (un cambio de estado real). Guardar otra vez una tarea que ya estaba aprobada no avisa.
--     Sale también si la tarea se crea directamente aprobada (al confirmar, como task.created). dedupe_key = task.approved:<id>:<approved_at>, así
--     crear y aprobar en la misma transacción da un solo evento. Mismo pipeline que el resto: outbox, webhook-dispatch, firma y reintentos de siempre.
--     No avisa los datos de ejemplo ni lo importado (como task.created / task.updated) y respeta growthfy.webhooks_mute.
--   * EXCEPCIÓN DE PRIVACIDAD (documentada en docs/WEBHOOKS.md y en privacidad.html): task.approved lleva la descripción de la tarea (el brief que
--     el bot necesita para trabajar; hasta 8000 caracteres, con detail.description_truncated). Ningún otro evento la lleva. Sigue sin salir:
--     comentarios, copys de las piezas, emails, teléfonos, montos, tokens ni textos de error.
--   * MCP: list_tasks acepta status = approved («open» ya la incluye: es todo lo no terminado).
-- Las versiones anteriores de assistant.catalog_read y de la regla de estados quedan con el sufijo `_pre_approved` (sin acceso desde la API) solo para
-- la vuelta atrás: rollback/20261210000100_task_approved_drop.sql.

BEGIN;

-- ============================================================================================================ tareas
ALTER TABLE public.task DROP CONSTRAINT task_status_check;
ALTER TABLE public.task ADD CONSTRAINT task_status_check CHECK (status IN ('pending', 'approved', 'in_progress', 'review', 'done'));
ALTER TABLE public.task ADD COLUMN approved_at timestamptz;
ALTER TABLE public.task ADD COLUMN approved_by uuid REFERENCES public.member(id) ON DELETE SET NULL;

-- Corre después de b_task_assignee_guard (que ya rechazó cualquier cambio de columnas que no sean estado y orden sin tareas:manage) y antes de
-- c_task_fill. Lo que el cliente mande en approved_at / approved_by se ignora: los fija siempre la base.
-- Sin SECURITY DEFINER (como task_assignee_guard): private.client_write() mira current_user.
CREATE FUNCTION private.task_approval() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.status = 'approved' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved') THEN
        IF private.client_write() AND NOT private.has_perm('tareas:manage') THEN
            RAISE EXCEPTION 'Solo quien gestiona las tareas puede aprobarlas.' USING ERRCODE = '42501';
        END IF;
        NEW.approved_at := now();
        NEW.approved_by := private.current_member();
    ELSIF TG_OP = 'INSERT' OR NEW.status = 'pending' THEN
        NEW.approved_at := NULL;
        NEW.approved_by := NULL;
    ELSE
        NEW.approved_at := OLD.approved_at;
        NEW.approved_by := OLD.approved_by;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER c_task_approval BEFORE INSERT OR UPDATE ON public.task FOR EACH ROW EXECUTE FUNCTION private.task_approval();

CREATE INDEX task_approved_idx ON public.task (tenant_id, approved_at DESC) WHERE status = 'approved';

-- ============================================================================================================ webhook task.approved
ALTER TABLE private.webhook_event DROP CONSTRAINT webhook_event_type_check;
ALTER TABLE private.webhook_event ADD CONSTRAINT webhook_event_type_check CHECK (event_type IN (
    'task.created', 'task.updated', 'task.overdue', 'task.approved', 'content.status_changed', 'content.scheduled', 'content.rescheduled',
    'content.unscheduled', 'content.publish_missed', 'post.published', 'invoice.overdue', 'system.error'));

-- Etiquetas en castellano (las de LABELS en js/core.js), para que el bot no tenga que traducir.
CREATE FUNCTION private.task_status_label(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE p WHEN 'pending' THEN 'Pendiente' WHEN 'approved' THEN 'Aprobada' WHEN 'in_progress' THEN 'En curso'
                  WHEN 'review' THEN 'En revisión' WHEN 'done' THEN 'Terminada' END
$$;
CREATE FUNCTION private.task_priority_label(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE p WHEN 'urgent' THEN 'Urgente' WHEN 'high' THEN 'Alta' WHEN 'normal' THEN 'Normal' WHEN 'low' THEN 'Baja' END
$$;

-- Arma y encola el task.approved de una tarea (nunca falla: webhook_emit_safe). Devuelve el id del evento o null (silenciado o ya encolado).
CREATE FUNCTION private.webhook_task_approved_emit(p_t public.task) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_desc text := nullif(btrim(coalesce(p_t.description, '')), ''); v_links jsonb; v_project jsonb;
BEGIN
    IF p_t.id IS NULL OR p_t.status IS DISTINCT FROM 'approved' OR p_t.approved_at IS NULL OR private.webhook_is_seed('task', p_t.id) THEN RETURN NULL; END IF;
    SELECT jsonb_build_object('id', p.id, 'name', p.name) INTO v_project FROM public.project p WHERE p.id = p_t.project_id;
    -- piezas de contenido vinculadas a la tarea (content_item.task_id): ruta y link del material, nunca el copy. Hasta 20, las más nuevas primero.
    SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
               'type', 'content', 'id', l.id, 'name', l.title, 'status', l.status, 'status_label', private.content_status_label(l.status),
               'channel', l.channel, 'format', l.format, 'path', '#/contenidos/' || l.id, 'asset_url', l.asset_url, 'published_url', l.published_url))
               ORDER BY l.created_at DESC, l.id), '[]'::jsonb)
      INTO v_links
      FROM (SELECT ci.* FROM public.content_item ci WHERE ci.task_id = p_t.id ORDER BY ci.created_at DESC, ci.id LIMIT 20) l;
    RETURN private.webhook_emit_safe('task.approved', p_t.tenant_id, p_t.client_id, 'task', p_t.id::text, p_t.title, p_t.status, p_t.assigned_to,
        jsonb_build_object('start_date', p_t.start_date, 'due_date', p_t.end_date, 'approved_at', private.webhook_iso(p_t.approved_at),
                           'created_at', private.webhook_iso(p_t.created_at)),
        '#/tareas/' || p_t.id,
        jsonb_build_object(
            'status_label', private.task_status_label(p_t.status),
            'description', left(v_desc, 8000),
            'description_truncated', coalesce(length(v_desc) > 8000, false),
            'priority', p_t.priority,
            'priority_label', private.task_priority_label(p_t.priority),
            'project', v_project,
            'estimate_minutes', p_t.estimate_minutes,
            'out_of_scope', p_t.out_of_scope,
            'approved_by', private.webhook_member(p_t.approved_by),
            'created_by', private.webhook_member(p_t.created_by),
            'links', v_links),
        'task.approved:' || p_t.id || ':' || to_char(p_t.approved_at AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US'),
        p_t.approved_at);
END $$;

-- Cambio de estado a «Aprobada» (desde cualquier otro): el evento sale en la misma transacción que el cambio.
CREATE FUNCTION private.webhook_task_approved() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM private.webhook_task_approved_emit(NEW);
    RETURN NULL;
END $$;
CREATE TRIGGER z_task_approved_webhook AFTER UPDATE OF status ON public.task
    FOR EACH ROW WHEN (NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved') EXECUTE FUNCTION private.webhook_task_approved();

-- Creada directamente aprobada: al confirmar (diferido, como task.created), con la fila como quedó. Si ya no está aprobada, se borró o es de
-- ejemplo / importada, no avisa. Si se aprobó con un UPDATE en la misma transacción, la dedupe_key evita el segundo evento.
CREATE FUNCTION private.webhook_task_created_approved() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t public.task;
BEGIN
    SELECT * INTO v_t FROM public.task WHERE id = NEW.id;
    PERFORM private.webhook_task_approved_emit(v_t);
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER zz_task_approved_created_webhook AFTER INSERT ON public.task DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (NEW.status = 'approved') EXECUTE FUNCTION private.webhook_task_created_approved();

-- ============================================================================================================ MCP: list_tasks con «approved»
ALTER FUNCTION assistant.catalog_read() RENAME TO catalog_read_pre_approved;
CREATE FUNCTION assistant.catalog_read() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_agg(CASE WHEN e ->> 'name' = 'list_tasks'
                          THEN jsonb_set(e, '{input_schema,properties,status,enum}', '["open","pending","approved","in_progress","review","done","all"]'::jsonb)
                          ELSE e END ORDER BY o)
      FROM jsonb_array_elements(assistant.catalog_read_pre_approved()) WITH ORDINALITY x(e, o)
$$;

-- ============================================================================================================ permisos
-- La versión anterior del catálogo conserva sus permisos (la nueva la llama con el rol de quien llama, como catalog_read_pre_watch);
-- se le saca solo a anon, igual que en 20261208000100.
REVOKE ALL ON FUNCTION assistant.catalog_read_pre_approved() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION assistant.catalog_read_pre_approved() FROM anon'; END IF;
END $$;
REVOKE ALL ON FUNCTION private.task_approval(), private.task_status_label(text), private.task_priority_label(text),
    private.webhook_task_approved_emit(public.task), private.webhook_task_approved(), private.webhook_task_created_approved(),
    assistant.catalog_read() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.task_approval(), private.task_status_label(text), private.task_priority_label(text),
                 private.webhook_task_approved_emit(public.task), private.webhook_task_approved(), private.webhook_task_created_approved(),
                 assistant.catalog_read() FROM anon';
    END IF;
END $$;
-- catalog_read: lo usan las compuertas del MCP que corren como la persona (igual que la versión anterior)
GRANT EXECUTE ON FUNCTION assistant.catalog_read() TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
