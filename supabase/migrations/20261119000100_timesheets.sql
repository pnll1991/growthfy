-- Growthfy · horas con menos fricción: semanas enviadas, aprobadas o cerradas, y la dirección iCal de cada persona.
--
--   * tenant_settings: ask_hours_on_done (preguntar las horas al terminar una tarea), timesheet_lock_days (cierre automático), timesheet_approval.
--   * public.timesheet: la semana de horas de una persona (enviada / aprobada / rechazada). Solo se escribe con submit_timesheet,
--     reopen_timesheet y review_timesheet (DEFINER, validan sesión, agencia y permiso adentro).
--   * Disparador c_time_entry_week_lock: no se crean, cambian ni borran horas de una semana enviada, aprobada o cerrada, salvo con
--     horas:manage_all (los textos son los de js/data/timesheets.js).
--   * public.member_calendar: la dirección secreta iCal de cada persona; solo la persona la ve (la usa la Edge Function calendar-events).
-- Vuelta atrás: rollback/20261119000100_timesheets_drop.sql.

BEGIN;

-- ---------------------------------------------------------------- configuración de la agencia
ALTER TABLE public.tenant_settings
    ADD COLUMN ask_hours_on_done boolean NOT NULL DEFAULT true,
    ADD COLUMN timesheet_lock_days integer CONSTRAINT settings_timesheet_lock_days CHECK (timesheet_lock_days BETWEEN 0 AND 60),
    ADD COLUMN timesheet_approval boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------- semanas
CREATE TABLE public.timesheet (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id     uuid NOT NULL REFERENCES public.member(id) ON DELETE CASCADE,
    week_start    date NOT NULL CONSTRAINT timesheet_monday CHECK (extract(isodow FROM week_start) = 1),
    status        text NOT NULL CONSTRAINT timesheet_status_check CHECK (status IN ('submitted', 'approved', 'rejected')),
    submitted_at  timestamptz NOT NULL DEFAULT now(),
    reviewed_by   uuid REFERENCES public.member(id) ON DELETE SET NULL,
    reviewed_at   timestamptz,
    review_note   text CONSTRAINT timesheet_note_len CHECK (review_note IS NULL OR length(review_note) <= 1000),
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT timesheet_member_week UNIQUE (member_id, week_start)
);
CREATE INDEX timesheet_tenant_status_idx ON public.timesheet (tenant_id, status, week_start);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.timesheet FOR EACH ROW
    EXECUTE FUNCTION private.same_tenant('member_id:member', 'reviewed_by:member');

ALTER TABLE public.timesheet ENABLE ROW LEVEL SECURITY;
CREATE POLICY timesheet_read ON public.timesheet FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND (member_id = (SELECT private.current_member()) OR (SELECT private.has_perm('horas:view_all')) OR (SELECT private.has_perm('horas:manage_all'))));
REVOKE ALL ON public.timesheet FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.timesheet FROM anon'; END IF;
END $$;
REVOKE ALL ON public.timesheet FROM authenticated;
GRANT SELECT ON public.timesheet TO authenticated;

-- Lunes de la semana de una fecha y «2/11» para los mensajes.
CREATE FUNCTION private.week_of(d date) RETURNS date LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT d - (extract(isodow FROM d)::int - 1) $$;
CREATE FUNCTION private.day_month(d date) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT extract(day FROM d)::int || '/' || extract(month FROM d)::int $$;

-- ¿Por qué no se pueden tocar las horas de esa persona en esa fecha? (mensaje o null). Las mismas reglas que js/data/timesheets.js → weekLock.
CREATE FUNCTION private.week_lock_msg(p_member uuid, p_date date) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_week date := private.week_of(p_date);
    v_tenant uuid := (SELECT m.tenant_id FROM public.member m WHERE m.id = p_member);
    v_status text := (SELECT s.status FROM public.timesheet s WHERE s.member_id = p_member AND s.week_start = private.week_of(p_date));
    v_days int := (SELECT s.timesheet_lock_days FROM public.tenant_settings s WHERE s.tenant_id = (SELECT m.tenant_id FROM public.member m WHERE m.id = p_member));
BEGIN
    -- solo dentro de la agencia de quien pregunta (la service_role no tiene agencia)
    IF p_member IS NULL OR p_date IS NULL OR v_tenant IS NULL OR v_tenant IS DISTINCT FROM coalesce(private.current_tenant(), v_tenant) THEN RETURN NULL; END IF;
    IF v_status = 'approved' THEN
        RETURN 'La semana del ' || private.day_month(v_week) || ' ya está aprobada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedile a quien aprueba las horas que la reabra.';
    ELSIF v_status = 'submitted' THEN
        RETURN 'La semana del ' || private.day_month(v_week) || ' ya está enviada: no se pueden cargar, cambiar ni borrar horas. Para corregirla, retirá el envío.';
    ELSIF v_days IS NOT NULL AND v_status IS DISTINCT FROM 'rejected' AND private.tenant_today(v_tenant) > v_week + 6 + v_days THEN
        RETURN 'La semana del ' || private.day_month(v_week) || ' ya está cerrada: no se pueden cargar, cambiar ni borrar horas. Si hace falta corregirla, pedíselo a quien administra las horas.';
    END IF;
    RETURN NULL;
END $$;

-- Disparador (INVOKER: client_write() mira el rol de quien escribe). Lo que hacen las RPC y quien tiene horas:manage_all pasa.
CREATE FUNCTION private.time_entry_week_lock() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_msg text;
BEGIN
    IF NOT private.client_write() OR private.has_perm('horas:manage_all') THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.member_id = OLD.member_id AND NEW.project_id = OLD.project_id AND NEW.date = OLD.date AND NEW.minutes = OLD.minutes
       AND NEW.billable = OLD.billable AND NEW.note IS NOT DISTINCT FROM OLD.note AND (NEW.task_id IS NOT DISTINCT FROM OLD.task_id OR NEW.task_id IS NULL) THEN
        RETURN NEW;   -- solo invoice_id, o la tarea borrada (task_id → null): no es un cambio de horas
    END IF;
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        v_msg := private.week_lock_msg(OLD.member_id, OLD.date);
        IF v_msg IS NOT NULL THEN RAISE EXCEPTION '%', v_msg USING ERRCODE = '23514'; END IF;
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        v_msg := private.week_lock_msg(NEW.member_id, NEW.date);
        IF v_msg IS NOT NULL THEN RAISE EXCEPTION '%', v_msg USING ERRCODE = '23514'; END IF;
        RETURN NEW;
    END IF;
    RETURN OLD;
END $$;
CREATE TRIGGER c_time_entry_week_lock BEFORE INSERT OR UPDATE OR DELETE ON public.time_entry FOR EACH ROW EXECUTE FUNCTION private.time_entry_week_lock();

-- ---------------------------------------------------------------- RPC
-- Enviar la semana propia. Una rechazada se vuelve a enviar (y se limpia la revisión).
CREATE FUNCTION public.submit_timesheet(p_week date) RETURNS public.timesheet
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('horas:own', 'No tenés permiso para cargar horas.');
    v_me uuid := private.current_member();
    v_cur public.timesheet; v_row public.timesheet;
BEGIN
    IF p_week IS NULL OR extract(isodow FROM p_week) <> 1 THEN RAISE EXCEPTION 'La semana tiene que empezar un lunes.' USING ERRCODE = '22023'; END IF;
    IF p_week > private.week_of(private.tenant_today(v_tenant)) THEN RAISE EXCEPTION 'No se puede enviar una semana que todavía no empezó.' USING ERRCODE = '23514'; END IF;
    SELECT * INTO v_cur FROM public.timesheet s WHERE s.member_id = v_me AND s.week_start = p_week FOR UPDATE;
    IF v_cur.status = 'submitted' THEN RAISE EXCEPTION 'Esta semana ya está enviada.' USING ERRCODE = '23514'; END IF;
    IF v_cur.status = 'approved' THEN RAISE EXCEPTION 'Esta semana ya está aprobada.' USING ERRCODE = '23514'; END IF;
    IF v_cur.id IS NULL THEN
        INSERT INTO public.timesheet (tenant_id, member_id, week_start, status) VALUES (v_tenant, v_me, p_week, 'submitted') RETURNING * INTO v_row;
    ELSE
        UPDATE public.timesheet SET status = 'submitted', submitted_at = now(), reviewed_by = NULL, reviewed_at = NULL, review_note = NULL
         WHERE id = v_cur.id RETURNING * INTO v_row;
    END IF;
    RETURN v_row;
END $$;

-- Reabrir: la persona retira su envío (o su semana rechazada); horas:manage_all reabre cualquiera, también una aprobada.
CREATE FUNCTION public.reopen_timesheet(p_week date, p_member_id uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_member uuid := coalesce(p_member_id, private.current_member());
    v_cur public.timesheet;
BEGIN
    SELECT * INTO v_cur FROM public.timesheet s WHERE s.tenant_id = v_tenant AND s.member_id = v_member AND s.week_start = p_week FOR UPDATE;
    IF NOT private.has_perm('horas:manage_all') THEN
        IF v_member <> v_me THEN RAISE EXCEPTION 'No tenés permiso para reabrir la semana de otra persona.' USING ERRCODE = '42501'; END IF;
        IF v_cur.status = 'approved' THEN
            RAISE EXCEPTION 'La semana ya está aprobada. Si hace falta corregirla, pedile a quien aprueba las horas que la reabra.' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF v_cur.id IS NULL THEN RAISE EXCEPTION 'Esta semana no está enviada.' USING ERRCODE = 'P0002'; END IF;
    DELETE FROM public.timesheet WHERE id = v_cur.id;
END $$;

-- Aprobar o rechazar (con nota) una semana enviada. Acá se engancha el aviso por email/WhatsApp a la persona (kind 'timesheet').
CREATE FUNCTION public.review_timesheet(p_id uuid, p_approve boolean, p_note text DEFAULT NULL) RETURNS public.timesheet
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('horas:manage_all', 'No tenés permiso para aprobar horas.');
    v_note text := nullif(regexp_replace(coalesce(p_note, ''), '^\s+|\s+$', '', 'g'), '');
    v_cur public.timesheet; v_row public.timesheet;
BEGIN
    SELECT * INTO v_cur FROM public.timesheet s WHERE s.id = p_id AND s.tenant_id = v_tenant FOR UPDATE;
    IF v_cur.id IS NULL THEN RAISE EXCEPTION 'No existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_cur.status <> 'submitted' THEN RAISE EXCEPTION 'Esta semana no está esperando aprobación.' USING ERRCODE = '23514'; END IF;
    IF NOT coalesce(p_approve, false) AND coalesce(length(v_note), 0) < 3 THEN
        RAISE EXCEPTION 'Escribí por qué la rechazás (al menos 3 caracteres).' USING ERRCODE = '22023';
    END IF;
    IF length(v_note) > 1000 THEN RAISE EXCEPTION 'La nota puede tener hasta 1000 caracteres.' USING ERRCODE = '22023'; END IF;
    UPDATE public.timesheet SET status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END, reviewed_by = private.current_member(), reviewed_at = now(), review_note = v_note
     WHERE id = v_cur.id RETURNING * INTO v_row;
    RETURN v_row;
END $$;

-- ---------------------------------------------------------------- calendario (ICS) de cada persona
CREATE TABLE public.member_calendar (
    member_id   uuid PRIMARY KEY REFERENCES public.member(id) ON DELETE CASCADE,
    tenant_id   uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    ics_url     text NOT NULL CONSTRAINT member_calendar_url CHECK (ics_url ~ '^https://[^\s/]+\.[^\s/]+/\S*$' AND length(ics_url) <= 2000),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION private.member_calendar_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.ics_url := regexp_replace(btrim(NEW.ics_url), '^webcals?://', 'https://', 'i');
    NEW.updated_at := now();
    RETURN NEW;
END $$;
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.member_calendar FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member');
CREATE TRIGGER b_member_calendar_biu BEFORE INSERT OR UPDATE ON public.member_calendar FOR EACH ROW EXECUTE FUNCTION private.member_calendar_biu();

ALTER TABLE public.member_calendar ENABLE ROW LEVEL SECURITY;
-- Solo la persona: es la llave de su calendario (ni la dirección de la agencia la ve).
CREATE POLICY member_calendar_own ON public.member_calendar FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND member_id = (SELECT private.current_member()))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND member_id = (SELECT private.current_member()));
REVOKE ALL ON public.member_calendar FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.member_calendar FROM anon'; END IF;
END $$;
REVOKE ALL ON public.member_calendar FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.member_calendar TO authenticated;

-- ---------------------------------------------------------------- permisos de ejecución
REVOKE ALL ON FUNCTION private.week_of(date), private.day_month(date), private.week_lock_msg(uuid, date), private.time_entry_week_lock(),
    private.member_calendar_biu(), public.submit_timesheet(date), public.reopen_timesheet(date, uuid), public.review_timesheet(uuid, boolean, text) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.submit_timesheet(date), public.reopen_timesheet(date, uuid), public.review_timesheet(uuid, boolean, text) FROM anon';
    END IF;
END $$;
-- el disparador corre como quien escribe: necesita los ayudantes
GRANT EXECUTE ON FUNCTION private.week_of(date), private.day_month(date), private.week_lock_msg(uuid, date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_timesheet(date), public.reopen_timesheet(date, uuid), public.review_timesheet(uuid, boolean, text) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
