-- Growthfy · notificaciones fuera de la app (email y WhatsApp).
--
-- Hasta acá las alertas vivían solo en la campana. Ahora algunos avisos también salen por email (Resend) y, con consentimiento, por WhatsApp
-- (Cloud API de Meta, plantillas aprobadas). La base decide qué y a quién y lo deja en una outbox; la Edge Function `notify` (pg_cron cada 15 minutos)
-- encola lo programado, reclama lotes y envía. Contrato: docs/DATA-MODEL.md → «Notificaciones fuera de la app».
--   * public.notify_settings : por agencia (canales activos, días y horas de los recordatorios de horas y del resumen semanal).
--   * public.notify_pref     : por persona (qué avisos por qué canal, número de WhatsApp con opt-in explícito). Cada persona ve y edita solo la suya.
--   * public.notify_outbox   : la cola (queued / sent / failed / skipped, intentos, error, dedupe único). Desde el navegador solo se leen las filas propias.
--   * private.enqueue_notification(member, kind, payload, dedupe_key) : la puerta única para avisar (idempotente). La usan los disparadores de acá
--     y la van a usar otros módulos (kinds `mention` y `timesheet` ya contemplados).
--   * public.notify_enqueue_due / notify_claim / notify_mark : solo service_role (la Edge Function).
--   * public.send_test_notification() : la persona se manda una prueba.
--   * Disparadores de «respuesta del cliente» sobre content_comment, proposal, client_strategy y activity (sin tocar portal_get / portal_act).
-- Vuelta atrás: rollback/20261116000100_notifications_drop.sql.

BEGIN;

-- ---------------------------------------------------------------- catálogo
-- Tipos de aviso que la persona elige por canal (el orden es el de la pantalla). `test` existe en la outbox pero no es una preferencia.
CREATE FUNCTION private.notify_kinds() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT ARRAY['timesheet_reminder', 'weekly_digest', 'client_reply', 'mention', 'timesheet']::text[] $$;

-- Horarios de recordatorio: [{"dow":5,"time":"16:00"}, …], hasta 4, dow 1..7 (ISO, 1 = lunes), time HH:MM.
CREATE FUNCTION private.notify_valid_slots(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_typeof(p) = 'array' AND jsonb_array_length(p) <= 4
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p) e
                        WHERE jsonb_typeof(e) <> 'object'
                           OR NOT (e ->> 'dow' ~ '^[1-7]$')
                           OR NOT (coalesce(e ->> 'time', '') ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'))
$$;

-- ---------------------------------------------------------------- tablas
CREATE TABLE public.notify_settings (
    tenant_id         uuid PRIMARY KEY DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    email_enabled     boolean NOT NULL DEFAULT true,
    whatsapp_enabled  boolean NOT NULL DEFAULT false,
    reminders_enabled boolean NOT NULL DEFAULT true,
    reminder_slots    jsonb NOT NULL DEFAULT '[{"dow":5,"time":"16:00"},{"dow":1,"time":"09:00"}]'::jsonb
                      CONSTRAINT notify_settings_slots_check CHECK (private.notify_valid_slots(reminder_slots)),
    digest_enabled    boolean NOT NULL DEFAULT true,
    digest_dow        smallint NOT NULL DEFAULT 1 CONSTRAINT notify_settings_dow_check CHECK (digest_dow BETWEEN 1 AND 7),
    digest_time       time NOT NULL DEFAULT '08:30',
    updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.notify_pref (
    member_id          uuid PRIMARY KEY REFERENCES public.member(id) ON DELETE CASCADE,
    tenant_id          uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    email_kinds        text[] NOT NULL DEFAULT ARRAY['timesheet_reminder', 'weekly_digest', 'client_reply', 'mention', 'timesheet']::text[]
                       CONSTRAINT notify_pref_email_kinds_check CHECK (email_kinds <@ private.notify_kinds()),
    whatsapp_kinds     text[] NOT NULL DEFAULT '{}'
                       CONSTRAINT notify_pref_whatsapp_kinds_check CHECK (whatsapp_kinds <@ private.notify_kinds()),
    whatsapp_number    text CONSTRAINT notify_pref_whatsapp_number_check CHECK (whatsapp_number IS NULL OR whatsapp_number ~ '^\+[1-9][0-9]{7,14}$'),
    whatsapp_opt_in    boolean NOT NULL DEFAULT false,
    whatsapp_opt_in_at timestamptz,
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT notify_pref_opt_in_number CHECK (NOT whatsapp_opt_in OR whatsapp_number IS NOT NULL)
);
CREATE INDEX notify_pref_tenant_idx ON public.notify_pref (tenant_id);

CREATE TABLE public.notify_outbox (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id       uuid NOT NULL REFERENCES public.member(id) ON DELETE CASCADE,
    kind            text NOT NULL CONSTRAINT notify_outbox_kind_check CHECK (kind = 'test' OR kind = ANY (private.notify_kinds())),
    channel         text NOT NULL CONSTRAINT notify_outbox_channel_check CHECK (channel IN ('email', 'whatsapp')),
    payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
    dedupe_key      text NOT NULL CONSTRAINT notify_outbox_dedupe_len CHECK (length(dedupe_key) BETWEEN 1 AND 300),
    status          text NOT NULL DEFAULT 'queued' CONSTRAINT notify_outbox_status_check CHECK (status IN ('queued', 'sent', 'failed', 'skipped')),
    attempts        integer NOT NULL DEFAULT 0,
    last_error      text,
    provider_id     text,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    locked_until    timestamptz,
    sent_at         timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT notify_outbox_dedupe UNIQUE (dedupe_key, channel)
);
CREATE INDEX notify_outbox_queue_idx ON public.notify_outbox (next_attempt_at) WHERE status = 'queued';
CREATE INDEX notify_outbox_member_idx ON public.notify_outbox (member_id, created_at DESC);

-- La preferencia es de la agencia de la persona; el consentimiento de WhatsApp lo fecha la base.
CREATE FUNCTION private.notify_pref_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    NEW.tenant_id := (SELECT m.tenant_id FROM public.member m WHERE m.id = NEW.member_id);
    IF NEW.tenant_id IS NULL THEN RAISE EXCEPTION 'La persona no existe en esta agencia.' USING ERRCODE = '23503'; END IF;
    NEW.email_kinds := ARRAY(SELECT DISTINCT unnest(NEW.email_kinds) ORDER BY 1);
    NEW.whatsapp_kinds := ARRAY(SELECT DISTINCT unnest(NEW.whatsapp_kinds) ORDER BY 1);
    IF NOT NEW.whatsapp_opt_in THEN
        NEW.whatsapp_opt_in_at := NULL;
    ELSIF TG_OP = 'INSERT' OR NOT OLD.whatsapp_opt_in OR NEW.whatsapp_number IS DISTINCT FROM OLD.whatsapp_number THEN
        NEW.whatsapp_opt_in_at := now();
    ELSE
        NEW.whatsapp_opt_in_at := OLD.whatsapp_opt_in_at;
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END $$;
CREATE TRIGGER a_notify_pref_guard BEFORE INSERT OR UPDATE ON public.notify_pref FOR EACH ROW EXECUTE FUNCTION private.notify_pref_guard();

CREATE FUNCTION private.notify_settings_touch() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
        RAISE EXCEPTION 'No se puede pasar un registro a otra agencia.' USING ERRCODE = '42501';
    END IF;
    NEW.updated_at := now(); RETURN NEW;
END $$;
CREATE TRIGGER a_notify_settings_touch BEFORE INSERT OR UPDATE ON public.notify_settings FOR EACH ROW EXECUTE FUNCTION private.notify_settings_touch();

-- ---------------------------------------------------------------- RLS
ALTER TABLE public.notify_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notify_pref ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notify_outbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY notify_settings_read ON public.notify_settings FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()));
CREATE POLICY notify_settings_write ON public.notify_settings FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('agencia:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('agencia:manage')));

CREATE POLICY notify_pref_own ON public.notify_pref FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND member_id = (SELECT private.current_member()))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND member_id = (SELECT private.current_member()));

CREATE POLICY notify_outbox_own ON public.notify_outbox FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND member_id = (SELECT private.current_member()));

REVOKE ALL ON public.notify_settings, public.notify_pref, public.notify_outbox FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.notify_settings, public.notify_pref, public.notify_outbox FROM anon';
    END IF;
END $$;
REVOKE ALL ON public.notify_settings, public.notify_pref, public.notify_outbox FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.notify_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.notify_pref TO authenticated;
-- La outbox: solo lectura de lo propio y sin el contenido (payload) ni el id del proveedor.
GRANT SELECT (id, member_id, kind, channel, status, attempts, last_error, sent_at, created_at) ON public.notify_outbox TO authenticated;

-- ---------------------------------------------------------------- encolar (la puerta única)
-- Encola un aviso para una persona por cada canal que corresponda y devuelve cuántas filas encoló (0 si ya estaba o si no hay canal).
--   p_kind      : uno de private.notify_kinds() o 'test' (la prueba ignora las preferencias por tipo, no los canales de la agencia ni el opt-in).
--   p_payload   : objeto con los datos para armar el mensaje (ver supabase/functions/notify/notify.js); `path` = pantalla a la que lleva el link (#/horas).
--   p_dedupe_key: idempotencia. Incluí el evento y la persona («mention:<comentario>:<persona>»): la misma clave nunca se encola dos veces por canal.
-- Nunca encola para personas inactivas o con la invitación pendiente.
CREATE FUNCTION private.enqueue_notification(p_member_id uuid, p_kind text, p_payload jsonb, p_dedupe_key text) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_m public.member; v_s public.notify_settings; v_p public.notify_pref; v_n integer := 0; v_k integer;
    v_email boolean; v_wa boolean;
BEGIN
    IF p_kind IS NULL OR NOT (p_kind = 'test' OR p_kind = ANY (private.notify_kinds())) THEN
        RAISE EXCEPTION 'Tipo de aviso desconocido: %.', coalesce(p_kind, 'null') USING ERRCODE = '22023';
    END IF;
    IF p_dedupe_key IS NULL OR length(btrim(p_dedupe_key)) = 0 OR length(p_dedupe_key) > 300 THEN
        RAISE EXCEPTION 'Falta la clave del aviso.' USING ERRCODE = '22023';
    END IF;
    IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
        RAISE EXCEPTION 'Los datos del aviso tienen que ser un objeto.' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_m FROM public.member m WHERE m.id = p_member_id;
    IF v_m.id IS NULL OR NOT v_m.active OR v_m.auth_user_id IS NULL THEN RETURN 0; END IF;
    SELECT * INTO v_s FROM public.notify_settings s WHERE s.tenant_id = v_m.tenant_id;
    SELECT * INTO v_p FROM public.notify_pref p WHERE p.member_id = v_m.id;

    v_email := coalesce(v_s.email_enabled, true) AND coalesce(v_m.email, '') <> ''
               AND (p_kind = 'test' OR p_kind = ANY (coalesce(v_p.email_kinds, private.notify_kinds())));
    v_wa := coalesce(v_s.whatsapp_enabled, false) AND coalesce(v_p.whatsapp_opt_in, false) AND v_p.whatsapp_number IS NOT NULL
            AND (p_kind = 'test' OR p_kind = ANY (coalesce(v_p.whatsapp_kinds, '{}')));

    IF v_email THEN
        INSERT INTO public.notify_outbox (tenant_id, member_id, kind, channel, payload, dedupe_key)
        VALUES (v_m.tenant_id, v_m.id, p_kind, 'email', coalesce(p_payload, '{}'::jsonb), p_dedupe_key)
        ON CONFLICT (dedupe_key, channel) DO NOTHING;
        GET DIAGNOSTICS v_k = ROW_COUNT; v_n := v_n + v_k;
    END IF;
    IF v_wa THEN
        INSERT INTO public.notify_outbox (tenant_id, member_id, kind, channel, payload, dedupe_key)
        VALUES (v_m.tenant_id, v_m.id, p_kind, 'whatsapp', coalesce(p_payload, '{}'::jsonb), p_dedupe_key)
        ON CONFLICT (dedupe_key, channel) DO NOTHING;
        GET DIAGNOSTICS v_k = ROW_COUNT; v_n := v_n + v_k;
    END IF;
    RETURN v_n;
END $$;

-- Variante que nunca falla (para disparadores: un problema al avisar no puede cortar la acción del cliente).
CREATE FUNCTION private.enqueue_notification_safe(p_member_id uuid, p_kind text, p_payload jsonb, p_dedupe_key text) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN private.enqueue_notification(p_member_id, p_kind, p_payload, p_dedupe_key);
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'notify: no se pudo encolar % (%): %', p_kind, p_dedupe_key, SQLERRM;
    RETURN 0;
END $$;

-- ---------------------------------------------------------------- horas de la semana (misma regla que Inicio: expectedByToday)
-- Semana que mira un recordatorio el día p_day: el lunes, la semana anterior completa; otro día, la semana en curso hasta ese día.
-- Devuelve { week_from, week_to, expected, logged, missing } (minutos). Falta si expected − logged > 30.
CREATE FUNCTION private.notify_week_gap(p_member public.member, p_day date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_from date; v_to date; v_expected integer; v_logged bigint;
BEGIN
    IF extract(isodow FROM p_day) = 1 THEN
        v_from := p_day - 7; v_to := p_day - 1;
    ELSE
        v_from := p_day - (extract(isodow FROM p_day)::int - 1); v_to := p_day;
    END IF;
    v_expected := round(least(5, private.workdays(v_from, v_to)) * coalesce(p_member.weekly_capacity_minutes, 0) / 5.0)::int;
    SELECT coalesce(sum(e.minutes), 0) INTO v_logged FROM public.time_entry e WHERE e.member_id = p_member.id AND e.date BETWEEN v_from AND v_to;
    RETURN jsonb_build_object('week_from', v_from, 'week_to', v_to, 'expected', v_expected, 'logged', v_logged,
                              'missing', greatest(0, v_expected - v_logged), 'closing', extract(isodow FROM p_day) = 1);
END $$;

-- ¿El horario `HH:MM` cayó en las últimas 2 horas de la hora local `p_local`? (minutos desde la medianoche, sin pasar de día)
CREATE FUNCTION private.notify_in_window(p_slot text, p_local timestamp) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT (extract(hour FROM p_local)::int * 60 + extract(minute FROM p_local)::int)
           - (split_part(p_slot, ':', 1)::int * 60 + split_part(p_slot, ':', 2)::int) BETWEEN 0 AND 119
$$;

-- ---------------------------------------------------------------- resumen semanal de una persona
-- Corre current_alerts() como esa persona (mismas reglas, textos y audiencia que la campana) y se queda con lo del resumen.
-- Sin finanzas:view solo quedan los ítems de clientes/proyectos donde la persona es owner. Suma los clientes con health = 'risk'.
CREATE FUNCTION private.notify_digest_for(p_member public.member) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_perms text[] := private.member_perms(p_member.id);
    v_fin boolean := 'finanzas:view' = ANY (private.member_perms(p_member.id));
    v_prev_claims text := coalesce(current_setting('request.jwt.claims', true), '');
    v_items jsonb := '[]'::jsonb; v_risk jsonb; a jsonb; v_ok boolean;
    v_rules text[] := ARRAY['invoice_overdue', 'period_unbilled', 'burn_over', 'burn_warn', 'budget_over', 'contract_ending'];
BEGIN
    IF NOT v_fin AND NOT EXISTS (SELECT 1 FROM public.client c WHERE c.owner_id = p_member.id AND c.archived_at IS NULL AND NOT c.is_internal AND c.status <> 'churned')
       AND NOT EXISTS (SELECT 1 FROM public.project x WHERE x.owner_id = p_member.id AND x.archived_at IS NULL AND x.status IN ('active', 'paused')) THEN
        RETURN NULL;
    END IF;
    PERFORM set_config('request.jwt.claims', json_build_object('sub', p_member.auth_user_id, 'role', 'authenticated')::text, true);
    BEGIN
        FOR a IN SELECT j FROM public.current_alerts() j
                  WHERE j ->> 'rule' = ANY (v_rules) AND (j ->> 'snoozed_until' IS NULL OR (j ->> 'snoozed_until')::timestamptz <= now()) LOOP
            v_ok := v_fin;
            IF NOT v_ok THEN
                v_ok := CASE a ->> 'entity_type'
                    WHEN 'project' THEN EXISTS (SELECT 1 FROM public.project x JOIN public.client c ON c.id = x.client_id
                                                 WHERE x.id = (a ->> 'entity_id')::uuid AND (x.owner_id = p_member.id OR c.owner_id = p_member.id))
                    WHEN 'invoice' THEN EXISTS (SELECT 1 FROM public.invoice i JOIN public.client c ON c.id = i.client_id
                                                 WHERE i.id = (a ->> 'entity_id')::uuid AND c.owner_id = p_member.id)
                    WHEN 'client' THEN EXISTS (SELECT 1 FROM public.client c WHERE c.id = (a ->> 'entity_id')::uuid AND c.owner_id = p_member.id)
                    ELSE false END;
            END IF;
            IF v_ok AND jsonb_array_length(v_items) < 40 THEN
                v_items := v_items || jsonb_build_array(jsonb_build_object('rule', a ->> 'rule', 'severity', a ->> 'severity', 'title', a ->> 'title',
                                                                           'detail', a ->> 'detail', 'entity_type', a ->> 'entity_type', 'entity_id', a ->> 'entity_id'));
            END IF;
        END LOOP;
    EXCEPTION WHEN OTHERS THEN
        PERFORM set_config('request.jwt.claims', v_prev_claims, true);
        RAISE WARNING 'notify: no se pudo armar el resumen de %: %', p_member.id, SQLERRM;
        RETURN NULL;
    END;
    PERFORM set_config('request.jwt.claims', v_prev_claims, true);
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) ORDER BY c.name), '[]'::jsonb) INTO v_risk
      FROM public.client c
     WHERE c.tenant_id = p_member.tenant_id AND c.health = 'risk' AND c.archived_at IS NULL AND NOT c.is_internal AND c.status <> 'churned'
       AND (v_fin OR c.owner_id = p_member.id);
    IF jsonb_array_length(v_items) = 0 AND jsonb_array_length(v_risk) = 0 THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('items', v_items, 'clients_at_risk', v_risk, 'scope', CASE WHEN v_fin THEN 'agency' ELSE 'mine' END);
END $$;

-- ---------------------------------------------------------------- lo programado (solo service_role)
CREATE FUNCTION public.notify_enqueue_due(p_now timestamptz DEFAULT now()) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    t record; m public.member; sl jsonb; v_local timestamp; v_day date; v_dow int; v_gap jsonb; v_dig jsonb;
    v_rem integer := 0; v_digs integer := 0;
BEGIN
    IF p_now IS NULL THEN RAISE EXCEPTION 'Falta la hora.' USING ERRCODE = '22023'; END IF;
    -- limpieza: lo cerrado de más de 90 días
    DELETE FROM public.notify_outbox WHERE status <> 'queued' AND created_at < p_now - interval '90 days';

    FOR t IN SELECT x.id AS tenant_id, coalesce(nullif(st.timezone, ''), 'America/Argentina/Buenos_Aires') AS tz,
                    coalesce(ns.email_enabled, true) OR coalesce(ns.whatsapp_enabled, false) AS any_channel,
                    coalesce(ns.reminders_enabled, true) AS rem_on,
                    coalesce(ns.reminder_slots, '[{"dow":5,"time":"16:00"},{"dow":1,"time":"09:00"}]'::jsonb) AS slots,
                    coalesce(ns.digest_enabled, true) AS dig_on, coalesce(ns.digest_dow, 1) AS dig_dow,
                    to_char(coalesce(ns.digest_time, '08:30'::time), 'HH24:MI') AS dig_time
               FROM public.tenant x
               LEFT JOIN public.tenant_settings st ON st.tenant_id = x.id
               LEFT JOIN public.notify_settings ns ON ns.tenant_id = x.id
              ORDER BY x.created_at, x.id LOOP
        CONTINUE WHEN NOT t.any_channel;
        BEGIN
            v_local := p_now AT TIME ZONE t.tz;
        EXCEPTION WHEN OTHERS THEN
            v_local := p_now AT TIME ZONE 'America/Argentina/Buenos_Aires';
        END;
        v_day := v_local::date; v_dow := extract(isodow FROM v_local)::int;

        -- recordatorio de horas: solo a quien le faltan
        IF t.rem_on THEN
            FOR sl IN SELECT e FROM jsonb_array_elements(t.slots) e LOOP
                CONTINUE WHEN (sl ->> 'dow')::int <> v_dow OR NOT private.notify_in_window(sl ->> 'time', v_local);
                FOR m IN SELECT mm.* FROM public.member mm
                          WHERE mm.tenant_id = t.tenant_id AND mm.active AND mm.auth_user_id IS NOT NULL AND mm.weekly_capacity_minutes > 0
                            AND 'horas:own' = ANY (private.member_perms(mm.id))
                          ORDER BY mm.created_at, mm.id LOOP
                    v_gap := private.notify_week_gap(m, v_day);
                    IF (v_gap ->> 'missing')::int > 30 THEN
                        v_rem := v_rem + private.enqueue_notification_safe(m.id, 'timesheet_reminder',
                            v_gap || jsonb_build_object('name', m.name, 'path', '#/horas'),
                            'timesheet_reminder:' || m.id || ':' || v_day || ':' || (sl ->> 'time'));
                    END IF;
                END LOOP;
            END LOOP;
        END IF;

        -- resumen semanal
        IF t.dig_on AND t.dig_dow = v_dow AND private.notify_in_window(t.dig_time, v_local) THEN
            FOR m IN SELECT mm.* FROM public.member mm
                      WHERE mm.tenant_id = t.tenant_id AND mm.active AND mm.auth_user_id IS NOT NULL
                        AND NOT EXISTS (SELECT 1 FROM public.notify_outbox o WHERE o.dedupe_key = 'weekly_digest:' || mm.id || ':' || v_day)
                      ORDER BY mm.created_at, mm.id LOOP
                v_dig := private.notify_digest_for(m);
                IF v_dig IS NOT NULL THEN
                    v_digs := v_digs + private.enqueue_notification_safe(m.id, 'weekly_digest',
                        v_dig || jsonb_build_object('name', m.name, 'week_of', v_day, 'path', '#/inicio'), 'weekly_digest:' || m.id || ':' || v_day);
                END IF;
            END LOOP;
        END IF;
    END LOOP;
    RETURN jsonb_build_object('reminders', v_rem, 'digests', v_digs);
END $$;

-- Reclama un lote para enviar: FOR UPDATE SKIP LOCKED (dos corridas a la vez no se pisan), +1 intento y bloqueo de 5 minutos.
CREATE FUNCTION public.notify_claim(p_limit integer DEFAULT 50, p_ids uuid[] DEFAULT NULL) RETURNS SETOF jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN QUERY
    WITH c AS (
        SELECT o.id FROM public.notify_outbox o
         WHERE o.status = 'queued' AND o.next_attempt_at <= now() AND (o.locked_until IS NULL OR o.locked_until < now())
           AND (p_ids IS NULL OR o.id = ANY (p_ids))
         ORDER BY o.next_attempt_at, o.created_at, o.id
         LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
         FOR UPDATE SKIP LOCKED
    ), u AS (
        UPDATE public.notify_outbox o SET attempts = o.attempts + 1, locked_until = now() + interval '5 minutes'
          FROM c WHERE o.id = c.id
        RETURNING o.*
    )
    SELECT jsonb_build_object(
        'id', u.id, 'kind', u.kind, 'channel', u.channel, 'payload', u.payload, 'attempts', u.attempts, 'created_at', u.created_at,
        'member', jsonb_build_object('id', m.id, 'name', m.name, 'email', m.email, 'active', m.active AND m.auth_user_id IS NOT NULL,
                                     'whatsapp_to', CASE WHEN p.whatsapp_opt_in THEN p.whatsapp_number END),
        'agency', jsonb_build_object('name', x.name, 'logo_url', x.logo_url,
                                     'timezone', coalesce(st.timezone, 'America/Argentina/Buenos_Aires'), 'locale', coalesce(st.locale, 'es-AR')),
        'channel_enabled', CASE u.channel WHEN 'email' THEN coalesce(ns.email_enabled, true) ELSE coalesce(ns.whatsapp_enabled, false) END)
      FROM u
      JOIN public.member m ON m.id = u.member_id
      JOIN public.tenant x ON x.id = u.tenant_id
      LEFT JOIN public.tenant_settings st ON st.tenant_id = u.tenant_id
      LEFT JOIN public.notify_settings ns ON ns.tenant_id = u.tenant_id
      LEFT JOIN public.notify_pref p ON p.member_id = u.member_id
     ORDER BY u.created_at, u.id;
END $$;

-- Resultado de un envío. failed reintenta (hasta 3 intentos: a los 5 y a los 20 minutos) y después queda failed.
CREATE FUNCTION public.notify_mark(p_id uuid, p_status text, p_error text DEFAULT NULL, p_provider_id text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_o public.notify_outbox; v_st text;
BEGIN
    IF p_status NOT IN ('sent', 'failed', 'skipped') THEN RAISE EXCEPTION 'Estado inválido: %.', p_status USING ERRCODE = '22023'; END IF;
    SELECT * INTO v_o FROM public.notify_outbox WHERE id = p_id FOR UPDATE;
    IF v_o.id IS NULL THEN RAISE EXCEPTION 'No existe ese envío.' USING ERRCODE = 'P0002'; END IF;
    IF v_o.status <> 'queued' THEN RETURN v_o.status; END IF;   -- ya estaba cerrado: no se toca
    v_st := CASE WHEN p_status = 'failed' AND v_o.attempts < 3 THEN 'queued' ELSE p_status END;
    UPDATE public.notify_outbox SET
        status = v_st,
        last_error = CASE WHEN p_status = 'sent' THEN NULL ELSE left(p_error, 500) END,
        provider_id = coalesce(left(p_provider_id, 200), provider_id),
        sent_at = CASE WHEN p_status = 'sent' THEN now() ELSE sent_at END,
        locked_until = NULL,
        next_attempt_at = CASE WHEN v_st = 'queued' THEN now() + make_interval(mins => 5 * v_o.attempts * v_o.attempts) ELSE next_attempt_at END
     WHERE id = p_id;
    RETURN v_st;
END $$;

-- ---------------------------------------------------------------- prueba (la persona)
CREATE FUNCTION public.send_test_notification() RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_me uuid := private.current_member(); v_m public.member; v_key text; v_ids uuid[];
BEGIN
    v_m := private.member_row(v_me);
    IF (SELECT count(DISTINCT o.dedupe_key) FROM public.notify_outbox o WHERE o.member_id = v_me AND o.kind = 'test' AND o.created_at > now() - interval '1 hour') >= 5 THEN
        RAISE EXCEPTION 'Ya mandaste 5 pruebas en la última hora: esperá un rato y probá de nuevo.' USING ERRCODE = '23514';
    END IF;
    v_key := 'test:' || v_me || ':' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS');
    IF private.enqueue_notification(v_me, 'test', jsonb_build_object('name', v_m.name, 'path', '#/inicio'), v_key) = 0 THEN
        RAISE EXCEPTION 'No tenés ningún canal activo: la agencia tiene que activar el email o WhatsApp, y para WhatsApp hace falta tu número con el consentimiento.'
            USING ERRCODE = '23514';
    END IF;
    SELECT array_agg(o.id ORDER BY o.channel) INTO v_ids FROM public.notify_outbox o WHERE o.dedupe_key = v_key AND o.tenant_id = v_tenant;
    RETURN v_ids;
END $$;

-- ---------------------------------------------------------------- respuestas del cliente (portal)
-- Solo avisan si la acción NO la hizo una persona de la agencia con sesión: así un cambio interno no dispara «el cliente respondió».
CREATE FUNCTION private.notify_reply(p_tenant uuid, p_members uuid[], p_payload jsonb, p_key text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_to uuid[]; v_id uuid;
BEGIN
    v_to := ARRAY(SELECT DISTINCT x FROM unnest(p_members) x WHERE x IS NOT NULL);
    IF coalesce(array_length(v_to, 1), 0) = 0 THEN   -- sin responsable: la persona dueña de la agencia
        v_to := ARRAY(SELECT m.id FROM public.member m WHERE m.tenant_id = p_tenant AND m.is_owner AND m.active);
    END IF;
    FOREACH v_id IN ARRAY v_to LOOP
        PERFORM private.enqueue_notification_safe(v_id, 'client_reply', p_payload, p_key || ':' || v_id);
    END LOOP;
END $$;

CREATE FUNCTION private.notify_content_comment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_i record;
BEGIN
    IF NEW.member_id IS NOT NULL OR private.current_member() IS NOT NULL THEN RETURN NULL; END IF;
    SELECT ci.id, ci.title, ci.assigned_to, c.owner_id, c.name AS cname INTO v_i
      FROM public.content_item ci LEFT JOIN public.client c ON c.id = ci.client_id WHERE ci.id = NEW.content_item_id;
    IF v_i.id IS NULL THEN RETURN NULL; END IF;
    PERFORM private.notify_reply(NEW.tenant_id, ARRAY[v_i.assigned_to, v_i.owner_id],
        jsonb_build_object('event', CASE NEW.kind WHEN 'approval' THEN 'content_approved' WHEN 'changes' THEN 'content_changes' ELSE 'content_comment' END,
                           'who', coalesce(nullif(NEW.author_name, ''), 'El cliente'), 'client', coalesce(v_i.cname, ''), 'title', v_i.title,
                           'comment', left(coalesce(NEW.body, ''), 300), 'entity_type', 'content', 'entity_id', v_i.id, 'path', '#/contenidos'),
        'client_reply:content_comment:' || NEW.id);
    RETURN NULL;
END $$;
CREATE TRIGGER z_notify_reply AFTER INSERT ON public.content_comment FOR EACH ROW EXECUTE FUNCTION private.notify_content_comment();

CREATE FUNCTION private.notify_proposal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_event text; v_owner uuid; v_cowner uuid; v_who text; v_client text; v_stamp text;
BEGIN
    IF private.current_member() IS NOT NULL THEN RETURN NULL; END IF;
    IF NEW.status = 'accepted' AND OLD.status IS DISTINCT FROM 'accepted' THEN
        v_event := 'proposal_accepted'; v_stamp := coalesce(NEW.accepted_at::text, '');
    ELSIF NEW.status = 'rejected' AND OLD.status IS DISTINCT FROM 'rejected' THEN
        v_event := 'proposal_rejected'; v_stamp := '';
    ELSIF NEW.changes_requested_at IS NOT NULL AND NEW.changes_requested_at IS DISTINCT FROM OLD.changes_requested_at THEN
        v_event := 'proposal_changes'; v_stamp := NEW.changes_requested_at::text;
    ELSE
        RETURN NULL;
    END IF;
    SELECT d.owner_id, nullif(d.company_name, '') INTO v_owner, v_client FROM public.deal d WHERE d.id = NEW.deal_id;
    IF NEW.client_id IS NOT NULL THEN
        SELECT c.owner_id, coalesce(v_client, c.name) INTO v_cowner, v_client FROM public.client c WHERE c.id = NEW.client_id;
    END IF;
    v_who := coalesce(CASE WHEN v_event = 'proposal_accepted' THEN nullif(NEW.accepted_by_name, '') END, v_client, 'El cliente');
    PERFORM private.notify_reply(NEW.tenant_id, ARRAY[coalesce(v_owner, v_cowner)],
        jsonb_build_object('event', v_event, 'who', v_who, 'client', coalesce(v_client, ''), 'title', '#' || NEW.number || ' ' || coalesce(NEW.title, ''),
                           'comment', CASE WHEN v_event = 'proposal_rejected' THEN left(coalesce(NEW.reject_reason, ''), 300) ELSE '' END,
                           'entity_type', 'proposal', 'entity_id', NEW.id, 'path', '#/propuestas'),
        'client_reply:proposal:' || NEW.id || ':' || v_event || ':' || md5(v_stamp));
    RETURN NULL;
END $$;
CREATE TRIGGER z_notify_reply AFTER UPDATE ON public.proposal FOR EACH ROW EXECUTE FUNCTION private.notify_proposal();

CREATE FUNCTION private.notify_strategy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_c record;
BEGIN
    IF private.current_member() IS NOT NULL OR NEW.status <> 'approved' OR OLD.status = 'approved' THEN RETURN NULL; END IF;
    SELECT c.owner_id, c.name INTO v_c FROM public.client c WHERE c.id = NEW.client_id;
    PERFORM private.notify_reply(NEW.tenant_id, ARRAY[v_c.owner_id],
        jsonb_build_object('event', 'strategy_approved', 'who', coalesce(nullif(NEW.approved_by_name, ''), 'El cliente'), 'client', coalesce(v_c.name, ''),
                           'title', 'Estrategia', 'comment', '', 'entity_type', 'client', 'entity_id', NEW.client_id, 'path', '#/estrategia'),
        'client_reply:strategy:' || NEW.id || ':' || md5(coalesce(NEW.approved_at::text, '')));
    RETURN NULL;
END $$;
CREATE TRIGGER z_notify_reply AFTER UPDATE OF status ON public.client_strategy FOR EACH ROW EXECUTE FUNCTION private.notify_strategy();

-- El comentario de la estrategia desde el portal queda como nota del cliente sin autor («Comentario de <nombre> sobre la estrategia: …»).
CREATE FUNCTION private.notify_strategy_comment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_c record; v_who text;
BEGIN
    IF private.current_member() IS NOT NULL OR NEW.body NOT LIKE 'Comentario de % sobre la estrategia: %' THEN RETURN NULL; END IF;
    SELECT c.owner_id, c.name INTO v_c FROM public.client c WHERE c.id = NEW.client_id;
    v_who := substring(NEW.body FROM '^Comentario de (.*?) sobre la estrategia: ');
    PERFORM private.notify_reply(NEW.tenant_id, ARRAY[v_c.owner_id],
        jsonb_build_object('event', 'strategy_comment', 'who', coalesce(nullif(v_who, ''), 'El cliente'), 'client', coalesce(v_c.name, ''), 'title', 'Estrategia',
                           'comment', left(substring(NEW.body FROM ' sobre la estrategia: (.*)$'), 300), 'entity_type', 'client', 'entity_id', NEW.client_id,
                           'path', '#/estrategia'),
        'client_reply:activity:' || NEW.id);
    RETURN NULL;
END $$;
CREATE TRIGGER z_notify_reply AFTER INSERT ON public.activity FOR EACH ROW
    WHEN (NEW.author_id IS NULL AND NEW.client_id IS NOT NULL AND NEW.deal_id IS NULL) EXECUTE FUNCTION private.notify_strategy_comment();

-- ---------------------------------------------------------------- permisos de las funciones
REVOKE ALL ON FUNCTION private.notify_kinds(), private.notify_valid_slots(jsonb), private.notify_pref_guard(), private.notify_settings_touch(),
    private.enqueue_notification(uuid, text, jsonb, text), private.enqueue_notification_safe(uuid, text, jsonb, text),
    private.notify_week_gap(public.member, date), private.notify_in_window(text, timestamp), private.notify_digest_for(public.member),
    private.notify_reply(uuid, uuid[], jsonb, text), private.notify_content_comment(), private.notify_proposal(), private.notify_strategy(),
    private.notify_strategy_comment(),
    public.notify_enqueue_due(timestamptz), public.notify_claim(integer, uuid[]), public.notify_mark(uuid, text, text, text),
    public.send_test_notification() FROM PUBLIC;
-- Los CHECK y los DEFAULT de las tablas evalúan estas dos como quien escribe.
GRANT EXECUTE ON FUNCTION private.notify_kinds(), private.notify_valid_slots(jsonb) TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.notify_enqueue_due(timestamptz), public.notify_claim(integer, uuid[]), public.notify_mark(uuid, text, text, text), public.send_test_notification() FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.notify_enqueue_due(timestamptz), public.notify_claim(integer, uuid[]), public.notify_mark(uuid, text, text, text) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.notify_enqueue_due(timestamptz), public.notify_claim(integer, uuid[]), public.notify_mark(uuid, text, text, text) TO service_role';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.notify_settings, public.notify_pref, public.notify_outbox TO service_role';
        EXECUTE 'GRANT EXECUTE ON FUNCTION private.notify_kinds(), private.notify_valid_slots(jsonb) TO service_role';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.send_test_notification() TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
