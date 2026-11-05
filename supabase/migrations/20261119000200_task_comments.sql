-- Growthfy · comentarios y @menciones en tareas, y las alertas nuevas de horas y menciones.
--
--   * public.task_comment: hilo de una tarea. Lo ve quien ve la tarea (la RLS de task se aplica dentro de la política), comenta quien la ve,
--     edita solo quien lo escribió (body y mentions) y borra quien lo escribió o tareas:manage. author_id lo fija la base.
--   * current_alerts: la función de siempre pasa a private.current_alerts_base() (sin cambios) y public.current_alerts() le suma
--     timesheet_review, timesheet_rejected y task_mention (mismas reglas y textos que js/data/alerts.js). Así una regla nueva no
--     obliga a copiar las 250 líneas de las demás. Para cambiar una regla vieja: CREATE OR REPLACE private.current_alerts_base().
-- Vuelta atrás: rollback/20261119000200_task_comments_drop.sql.

BEGIN;

CREATE TABLE public.task_comment (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    task_id     uuid NOT NULL REFERENCES public.task(id) ON DELETE CASCADE,
    author_id   uuid REFERENCES public.member(id) ON DELETE SET NULL,
    body        text NOT NULL CONSTRAINT task_comment_body_len CHECK (length(body) BETWEEN 1 AND 4000),
    mentions    uuid[] NOT NULL DEFAULT '{}',
    edited_at   timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_comment_task_idx ON public.task_comment (task_id, created_at);
CREATE INDEX task_comment_tenant_idx ON public.task_comment (tenant_id, created_at);
CREATE INDEX task_comment_mentions_idx ON public.task_comment USING gin (mentions);

-- Autor, texto y menciones (los mismos mensajes que la demo, js/modules/tasks.js). DEFINER: valida personas de la agencia.
CREATE FUNCTION private.task_comment_biu() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := private.current_member(); v_list uuid[];
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF v_me IS NOT NULL THEN NEW.author_id := v_me; END IF;
        NEW.created_at := now(); NEW.edited_at := NULL;
    ELSE
        IF NEW.task_id IS DISTINCT FROM OLD.task_id OR NEW.author_id IS DISTINCT FROM OLD.author_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
            RAISE EXCEPTION 'Un comentario no se puede pasar a otra tarea ni a otra persona.' USING ERRCODE = '23514';
        END IF;
        NEW.created_at := OLD.created_at;
        NEW.edited_at := CASE WHEN regexp_replace(coalesce(NEW.body, ''), '^\s+|\s+$', '', 'g') IS DISTINCT FROM OLD.body THEN now() ELSE OLD.edited_at END;
    END IF;
    NEW.body := regexp_replace(coalesce(NEW.body, ''), '^\s+|\s+$', '', 'g');   -- como trim() de JS
    IF length(NEW.body) = 0 THEN RAISE EXCEPTION 'Escribí el comentario.' USING ERRCODE = '22023'; END IF;
    IF length(NEW.body) > 4000 THEN RAISE EXCEPTION 'El comentario puede tener hasta 4000 caracteres.' USING ERRCODE = '22023'; END IF;
    v_list := ARRAY(SELECT u.x FROM unnest(coalesce(NEW.mentions, '{}')) WITH ORDINALITY AS u(x, o) WHERE u.x IS NOT NULL GROUP BY u.x ORDER BY min(u.o));
    IF cardinality(v_list) > 20 THEN RAISE EXCEPTION 'Podés mencionar hasta 20 personas por comentario.' USING ERRCODE = '22023'; END IF;
    IF EXISTS (SELECT 1 FROM unnest(v_list) AS u(x)
                WHERE NOT EXISTS (SELECT 1 FROM public.member m WHERE m.id = u.x AND m.tenant_id = NEW.tenant_id AND m.active)) THEN
        RAISE EXCEPTION 'Solo podés mencionar a personas activas de la agencia.' USING ERRCODE = '22023';
    END IF;
    NEW.mentions := v_list;
    -- Acá (o en un AFTER INSERT) se engancha el aviso por email/WhatsApp a cada persona de NEW.mentions (kind 'mention').
    RETURN NEW;
END $$;
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.task_comment FOR EACH ROW EXECUTE FUNCTION private.same_tenant('task_id:task', 'author_id:member');
CREATE TRIGGER b_task_comment_biu BEFORE INSERT OR UPDATE ON public.task_comment FOR EACH ROW EXECUTE FUNCTION private.task_comment_biu();

ALTER TABLE public.task_comment ENABLE ROW LEVEL SECURITY;
-- «Quien ve la tarea»: la subconsulta sobre task aplica la RLS de task (tareas:view o la tarea asignada).
CREATE POLICY task_comment_read ON public.task_comment FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND EXISTS (SELECT 1 FROM public.task t WHERE t.id = task_id));
CREATE POLICY task_comment_insert ON public.task_comment FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND author_id = (SELECT private.current_member())
                AND EXISTS (SELECT 1 FROM public.task t WHERE t.id = task_id));
CREATE POLICY task_comment_update ON public.task_comment FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND author_id = (SELECT private.current_member()))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND author_id = (SELECT private.current_member()));
CREATE POLICY task_comment_delete ON public.task_comment FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND EXISTS (SELECT 1 FROM public.task t WHERE t.id = task_id)
           AND (author_id = (SELECT private.current_member()) OR (SELECT private.has_perm('tareas:manage'))));
REVOKE ALL ON public.task_comment FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.task_comment FROM anon'; END IF;
END $$;
REVOKE ALL ON public.task_comment FROM authenticated;
GRANT SELECT, INSERT, DELETE ON public.task_comment TO authenticated;
GRANT UPDATE (body, mentions) ON public.task_comment TO authenticated;

-- ---------------------------------------------------------------- alertas
-- Texto de una línea para el detalle de una alerta (alertSnippet de js/data/timesheets.js).
CREATE FUNCTION private.alert_snippet(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE WHEN char_length(s) > 140 THEN left(s, 139) || '…' ELSE s END FROM (SELECT btrim(regexp_replace(coalesce(p_text, ''), '\s+', ' ', 'g')) AS s) x
$$;

ALTER FUNCTION public.current_alerts() RENAME TO current_alerts_base;
ALTER FUNCTION public.current_alerts_base() SET SCHEMA private;

CREATE FUNCTION public.current_alerts() RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_perms text[] := private.my_perms();
    v_set public.tenant_settings := private.settings_of(v_tenant);
    v_today date := private.tenant_today(v_tenant);
    v_out jsonb[] := '{}';
    ts record; cm record;
BEGIN
    -- semanas para aprobar (quien aprueba; no la suya)
    IF v_set.timesheet_approval AND 'horas:manage_all' = ANY (v_perms) THEN
        FOR ts IN SELECT s.id, s.week_start, s.submitted_at, m.name,
                         coalesce((SELECT sum(e.minutes) FROM public.time_entry e WHERE e.member_id = s.member_id AND e.date BETWEEN s.week_start AND s.week_start + 6), 0) AS minutes
                    FROM public.timesheet s JOIN public.member m ON m.id = s.member_id
                   WHERE s.tenant_id = v_tenant AND s.status = 'submitted' AND s.member_id <> v_me
                   ORDER BY s.submitted_at, s.id LOOP
            v_out := v_out || jsonb_build_object('event_key', 'timesheet_review:' || ts.id || ':' || floor(extract(epoch FROM ts.submitted_at))::bigint,
                'rule', 'timesheet_review', 'severity', 'info',
                'title', ts.name || ' envió sus horas de la semana del ' || to_char(ts.week_start, 'DD/MM'),
                'detail', private.fmt_duration(ts.minutes) || ' h para aprobar', 'entity_type', 'timesheet', 'entity_id', ts.id);
        END LOOP;
    END IF;
    -- mi semana rechazada
    FOR ts IN SELECT s.id, s.week_start, s.reviewed_at, s.review_note FROM public.timesheet s
               WHERE s.tenant_id = v_tenant AND s.status = 'rejected' AND s.member_id = v_me
               ORDER BY s.reviewed_at, s.id LOOP
        v_out := v_out || jsonb_build_object('event_key', 'timesheet_rejected:' || ts.id || ':' || floor(extract(epoch FROM ts.reviewed_at))::bigint,
            'rule', 'timesheet_rejected', 'severity', 'warning',
            'title', 'Te rechazaron las horas de la semana del ' || to_char(ts.week_start, 'DD/MM'),
            'detail', private.alert_snippet(ts.review_note), 'entity_type', 'timesheet', 'entity_id', ts.id);
    END LOOP;
    -- menciones de los últimos 7 días, en tareas que veo
    FOR cm IN SELECT c.id, c.body, t.id AS task_id, t.title, coalesce(a.name, 'Alguien') AS author
                FROM public.task_comment c JOIN public.task t ON t.id = c.task_id LEFT JOIN public.member a ON a.id = c.author_id
               WHERE c.tenant_id = v_tenant AND v_me = ANY (c.mentions) AND c.author_id IS DISTINCT FROM v_me
                 AND (c.created_at AT TIME ZONE 'UTC')::date >= v_today - 7
                 AND ('tareas:view' = ANY (v_perms) OR t.assigned_to = v_me)
               ORDER BY c.created_at, c.id LOOP
        v_out := v_out || jsonb_build_object('event_key', 'task_mention:' || cm.id, 'rule', 'task_mention', 'severity', 'info',
            'title', cm.author || ' te mencionó en «' || cm.title || '»', 'detail', private.alert_snippet(cm.body), 'entity_type', 'task', 'entity_id', cm.task_id);
    END LOOP;

    RETURN QUERY
        SELECT x.j FROM (
            SELECT b.j, 0 AS src, b.ord FROM private.current_alerts_base() WITH ORDINALITY AS b(j, ord)
            UNION ALL
            SELECT a.j || jsonb_build_object('created_at', v_today, 'read_at', s.read_at, 'snoozed_until', s.snoozed_until), 1, a.ord
              FROM unnest(v_out) WITH ORDINALITY AS a(j, ord)
              LEFT JOIN public.alert_state s ON s.member_id = v_me AND s.event_key = a.j ->> 'event_key'
        ) x
        ORDER BY CASE x.j ->> 'severity' WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, x.src, x.ord;
END $$;

REVOKE ALL ON FUNCTION private.current_alerts_base(), private.alert_snippet(text), private.task_comment_biu(), public.current_alerts() FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.current_alerts_base(), public.current_alerts() FROM anon';
    END IF;
END $$;
REVOKE ALL ON FUNCTION private.current_alerts_base() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.current_alerts() TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
