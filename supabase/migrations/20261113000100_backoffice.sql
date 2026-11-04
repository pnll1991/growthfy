-- Growthfy · backoffice del producto (admin.html): métricas de todo el producto, agencias registradas, usuarios y correos, visitas.
--
-- Solo lo usan las cuentas de app_developer (las mismas de la consola de desarrollo). Las tablas nuevas no se tocan desde el navegador: todo pasa
-- por funciones bo_* (SECURITY DEFINER, search_path vacío) que validan is_app_developer() adentro y devuelven jsonb ya armado.
--   * site_visit  : visitas anónimas (login / alta) y de pantallas de la app. Sin IP, sin cookies: un id aleatorio por navegador (visitor).
--   * tenant_note : nota interna del equipo de Growthfy sobre una agencia (soporte, seguimiento comercial).
--   * track_visit : única función nueva con EXECUTE para anon (registrar una visita). Nunca falla, limita por visitante y en total.
--   * bo_overview, bo_agencies, bo_agency, bo_users, bo_traffic, bo_set_note, bo_admins, bo_add_admin, bo_remove_admin.
-- «Activo» se mide con auth.users.last_sign_in_at (último ingreso con contraseña o enlace): una sesión que solo se renueva no cuenta.
-- Los reportes de error y los logs siguen siendo bug_report y app_log (migración 20261104000500).
-- Vuelta atrás: rollback/20261113000100_backoffice_drop.sql (borra las visitas y las notas).

BEGIN;

-- ============================================================================================================ tablas
CREATE TABLE public.site_visit (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    visitor    text NOT NULL CONSTRAINT site_visit_visitor_check CHECK (visitor ~ '^[A-Za-z0-9_-]{8,40}$'),
    path       text NOT NULL CONSTRAINT site_visit_path_check CHECK (path ~ '^[A-Za-z0-9/_.-]{0,100}$'),
    referrer   text CONSTRAINT site_visit_referrer_check CHECK (referrer ~ '^[a-z0-9.-]{1,100}$'),
    utm_source   text CONSTRAINT site_visit_utm_source_len CHECK (length(utm_source) <= 60),
    utm_medium   text CONSTRAINT site_visit_utm_medium_len CHECK (length(utm_medium) <= 60),
    utm_campaign text CONSTRAINT site_visit_utm_campaign_len CHECK (length(utm_campaign) <= 80),
    device     text CONSTRAINT site_visit_device_check CHECK (device IN ('mobile', 'tablet', 'desktop')),
    signed_in  boolean NOT NULL DEFAULT false
);
CREATE INDEX site_visit_created_idx ON public.site_visit (created_at DESC);
CREATE INDEX site_visit_visitor_idx ON public.site_visit (visitor, created_at DESC);
ALTER TABLE public.site_visit ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.tenant_note (
    tenant_id  uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
    note       text NOT NULL CONSTRAINT tenant_note_len CHECK (length(btrim(note)) BETWEEN 1 AND 4000),
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by text
);
ALTER TABLE public.tenant_note ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.site_visit, public.tenant_note FROM PUBLIC, authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.site_visit, public.tenant_note FROM anon'; END IF;
END $$;
GRANT ALL ON public.site_visit, public.tenant_note TO service_role;

-- ============================================================================================================ ayudantes
CREATE OR REPLACE FUNCTION private.bo_guard() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF NOT public.is_app_developer() THEN RAISE EXCEPTION 'Solo el equipo de Growthfy puede entrar al backoffice.' USING ERRCODE = '42501'; END IF;
END $$;

-- Un día por fila entre hoy - (p_days - 1) y hoy (zona horaria de Argentina, como el resto del producto).
CREATE OR REPLACE FUNCTION private.bo_days(p_days int) RETURNS TABLE (d date)
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT g::date FROM generate_series(((now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date - (greatest(1, least(p_days, 365)) - 1)),
                                        (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date, interval '1 day') g
$$;

-- ============================================================================================================ visitas (anon)
-- Registrar una visita. Nunca falla (si algo no sirve, se descarta). Límites: 120 por visitante por hora y 1.500 en total por minuto.
-- Borra de a poco lo que tiene más de 400 días.
CREATE OR REPLACE FUNCTION public.track_visit(p_visitor text, p_path text, p_referrer text DEFAULT NULL, p_utm_source text DEFAULT NULL,
    p_utm_medium text DEFAULT NULL, p_utm_campaign text DEFAULT NULL, p_device text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_path text := lower(left(btrim(coalesce(p_path, '')), 100));
    v_ref text := lower(left(btrim(coalesce(p_referrer, '')), 100));
BEGIN
    IF coalesce(p_visitor, '') !~ '^[A-Za-z0-9_-]{8,40}$' OR v_path !~ '^[A-Za-z0-9/_.-]{0,100}$' THEN RETURN; END IF;
    IF v_ref !~ '^[a-z0-9.-]{1,100}$' THEN v_ref := NULL; END IF;
    IF (SELECT count(*) FROM public.site_visit WHERE created_at > now() - interval '1 minute') >= 1500 THEN RETURN; END IF;
    IF (SELECT count(*) FROM public.site_visit WHERE visitor = p_visitor AND created_at > now() - interval '1 hour') >= 120 THEN RETURN; END IF;
    INSERT INTO public.site_visit (visitor, path, referrer, utm_source, utm_medium, utm_campaign, device, signed_in)
    VALUES (p_visitor, v_path, v_ref, left(nullif(btrim(p_utm_source), ''), 60), left(nullif(btrim(p_utm_medium), ''), 60), left(nullif(btrim(p_utm_campaign), ''), 80),
            CASE WHEN p_device IN ('mobile', 'tablet', 'desktop') THEN p_device END, auth.uid() IS NOT NULL);
    IF random() < 0.01 THEN DELETE FROM public.site_visit WHERE created_at < now() - interval '400 days'; END IF;
EXCEPTION WHEN OTHERS THEN
    RETURN;
END $$;

-- ============================================================================================================ resumen
CREATE OR REPLACE FUNCTION public.bo_overview(p_days int DEFAULT 30) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    n int := greatest(7, least(coalesce(p_days, 30), 365));
    v_now timestamptz := now();
    v jsonb;
BEGIN
    PERFORM private.bo_guard();
    SELECT jsonb_build_object(
        'generated_at', v_now,
        'days', n,
        'totals', jsonb_build_object(
            'agencies', (SELECT count(*) FROM public.tenant),
            'members', (SELECT count(*) FROM public.member WHERE auth_user_id IS NOT NULL),
            'invited_pending', (SELECT count(*) FROM public.member WHERE auth_user_id IS NULL),
            'clients', (SELECT count(*) FROM public.client WHERE NOT is_internal),
            'projects', (SELECT count(*) FROM public.project p JOIN public.client c ON c.id = p.client_id WHERE NOT c.is_internal),
            'invoices', (SELECT count(*) FROM public.invoice WHERE status IN ('issued', 'paid')),
            'accounts', (SELECT count(*) FROM auth.users),
            'accounts_unconfirmed', (SELECT count(*) FROM auth.users WHERE email_confirmed_at IS NULL),
            'accounts_without_agency', (SELECT count(*) FROM auth.users u WHERE NOT EXISTS (SELECT 1 FROM public.member m WHERE m.auth_user_id = u.id))),
        'growth', jsonb_build_object(
            'agencies_7d', (SELECT count(*) FROM public.tenant WHERE created_at > v_now - interval '7 days'),
            'agencies_period', (SELECT count(*) FROM public.tenant WHERE created_at > v_now - make_interval(days => n)),
            'agencies_prev_period', (SELECT count(*) FROM public.tenant WHERE created_at <= v_now - make_interval(days => n) AND created_at > v_now - make_interval(days => 2 * n)),
            'accounts_period', (SELECT count(*) FROM auth.users WHERE created_at > v_now - make_interval(days => n)),
            'accounts_prev_period', (SELECT count(*) FROM auth.users WHERE created_at <= v_now - make_interval(days => n) AND created_at > v_now - make_interval(days => 2 * n))),
        'active', jsonb_build_object(
            'dau', (SELECT count(*) FROM auth.users WHERE last_sign_in_at > v_now - interval '1 day'),
            'wau', (SELECT count(*) FROM auth.users WHERE last_sign_in_at > v_now - interval '7 days'),
            'mau', (SELECT count(*) FROM auth.users WHERE last_sign_in_at > v_now - interval '30 days'),
            'agencies_7d', (SELECT count(DISTINCT m.tenant_id) FROM public.member m JOIN auth.users u ON u.id = m.auth_user_id WHERE u.last_sign_in_at > v_now - interval '7 days'),
            'agencies_30d', (SELECT count(DISTINCT m.tenant_id) FROM public.member m JOIN auth.users u ON u.id = m.auth_user_id WHERE u.last_sign_in_at > v_now - interval '30 days')),
        'support', jsonb_build_object(
            'bugs_new', (SELECT count(*) FROM public.bug_report WHERE status = 'new'),
            'bugs_in_progress', (SELECT count(*) FROM public.bug_report WHERE status = 'in_progress'),
            'bugs_period', (SELECT count(*) FROM public.bug_report WHERE created_at > v_now - make_interval(days => n)),
            'errors_24h', (SELECT count(*) FROM public.app_log WHERE level = 'error' AND created_at > v_now - interval '24 hours'),
            'users_with_errors_24h', (SELECT count(DISTINCT auth_user_id) FROM public.app_log WHERE level = 'error' AND created_at > v_now - interval '24 hours')),
        'ai', jsonb_build_object(
            'tokens_active', (SELECT count(*) FROM public.assistant_token WHERE revoked_at IS NULL AND expires_at > v_now AND kind <> 'session'),
            'agencies_using', (SELECT count(DISTINCT tenant_id) FROM public.ai_audit WHERE created_at > v_now - make_interval(days => n)),
            'calls_period', (SELECT count(*) FROM public.ai_audit WHERE created_at > v_now - make_interval(days => n))),
        'visits', jsonb_build_object(
            'visits', (SELECT count(*) FROM public.site_visit WHERE created_at > v_now - make_interval(days => n)),
            'visitors', (SELECT count(DISTINCT visitor) FROM public.site_visit WHERE created_at > v_now - make_interval(days => n)),
            'prev_visitors', (SELECT count(DISTINCT visitor) FROM public.site_visit WHERE created_at <= v_now - make_interval(days => n) AND created_at > v_now - make_interval(days => 2 * n))),
        'series', jsonb_build_object(
            'agencies', (SELECT coalesce(jsonb_agg(jsonb_build_object('d', d.d, 'n', (SELECT count(*) FROM public.tenant t WHERE (t.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = d.d)) ORDER BY d.d), '[]'::jsonb) FROM private.bo_days(n) d),
            'accounts', (SELECT coalesce(jsonb_agg(jsonb_build_object('d', d.d, 'n', (SELECT count(*) FROM auth.users u WHERE (u.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = d.d)) ORDER BY d.d), '[]'::jsonb) FROM private.bo_days(n) d),
            'visitors', (SELECT coalesce(jsonb_agg(jsonb_build_object('d', d.d, 'n', (SELECT count(DISTINCT s.visitor) FROM public.site_visit s WHERE (s.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = d.d)) ORDER BY d.d), '[]'::jsonb) FROM private.bo_days(n) d),
            'active_users', (SELECT coalesce(jsonb_agg(jsonb_build_object('d', d.d, 'n', (SELECT count(*) FROM auth.users u WHERE (u.last_sign_in_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = d.d)) ORDER BY d.d), '[]'::jsonb) FROM private.bo_days(n) d)),
        'recent_agencies', (SELECT coalesce(jsonb_agg(x ORDER BY x.created_at DESC), '[]'::jsonb) FROM (
            SELECT t.id, t.name, t.created_at,
                   (SELECT m.name FROM public.member m WHERE m.tenant_id = t.id AND m.is_owner ORDER BY m.created_at LIMIT 1) AS owner_name,
                   (SELECT m.email FROM public.member m WHERE m.tenant_id = t.id AND m.is_owner ORDER BY m.created_at LIMIT 1) AS owner_email
              FROM public.tenant t ORDER BY t.created_at DESC LIMIT 8) x),
        'recent_bugs', (SELECT coalesce(jsonb_agg(x ORDER BY x.created_at DESC), '[]'::jsonb) FROM (
            SELECT b.id, b.created_at, b.status, b.message, b.reporter_name, b.tenant_name FROM public.bug_report b WHERE b.status IN ('new', 'in_progress') ORDER BY b.created_at DESC LIMIT 5) x)
    ) INTO v;
    RETURN v;
END $$;

-- ============================================================================================================ agencias
CREATE OR REPLACE FUNCTION public.bo_agencies() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v jsonb;
BEGIN
    PERFORM private.bo_guard();
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC), '[]'::jsonb) INTO v FROM (
        SELECT t.id, t.name, t.created_at, s.currency, s.timezone,
               o.name AS owner_name, o.email AS owner_email,
               (SELECT count(*) FROM public.member m WHERE m.tenant_id = t.id AND m.auth_user_id IS NOT NULL AND m.active) AS members,
               (SELECT count(*) FROM public.member m WHERE m.tenant_id = t.id AND m.auth_user_id IS NULL) AS invited_pending,
               (SELECT count(*) FROM public.client c WHERE c.tenant_id = t.id AND NOT c.is_internal) AS clients,
               (SELECT count(*) FROM public.project p JOIN public.client c ON c.id = p.client_id WHERE p.tenant_id = t.id AND NOT c.is_internal AND p.status = 'active') AS projects,
               (SELECT count(*) FROM public.invoice i WHERE i.tenant_id = t.id AND i.status IN ('issued', 'paid')) AS invoices,
               (SELECT count(*) FROM public.time_entry e WHERE e.tenant_id = t.id) AS time_entries,
               (SELECT max(u.last_sign_in_at) FROM public.member m JOIN auth.users u ON u.id = m.auth_user_id WHERE m.tenant_id = t.id) AS last_login_at,
               (SELECT count(*) FROM public.member m JOIN auth.users u ON u.id = m.auth_user_id WHERE m.tenant_id = t.id AND u.last_sign_in_at > now() - interval '30 days') AS active_members_30d,
               (SELECT count(*) FROM public.bug_report b WHERE b.tenant_id = t.id AND b.status IN ('new', 'in_progress')) AS open_bugs,
               (SELECT count(*) FROM public.ai_audit a WHERE a.tenant_id = t.id AND a.created_at > now() - interval '30 days') AS ai_calls_30d,
               coalesce(array_length(s.enabled_modules, 1), 0) AS modules_on,
               n.note IS NOT NULL AS has_note
          FROM public.tenant t
          LEFT JOIN public.tenant_settings s ON s.tenant_id = t.id
          LEFT JOIN public.tenant_note n ON n.tenant_id = t.id
          LEFT JOIN LATERAL (SELECT m.name, m.email FROM public.member m WHERE m.tenant_id = t.id AND m.is_owner ORDER BY m.created_at LIMIT 1) o ON true
         LIMIT 5000) x;
    RETURN v;
END $$;

CREATE OR REPLACE FUNCTION public.bo_agency(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v jsonb;
BEGIN
    PERFORM private.bo_guard();
    SELECT jsonb_build_object(
        'id', t.id, 'name', t.name, 'created_at', t.created_at, 'logo_url', t.logo_url,
        'settings', jsonb_build_object('locale', s.locale, 'currency', s.currency, 'report_currency', s.report_currency, 'timezone', s.timezone,
                                       'legal_name', s.legal_name, 'cuit', s.cuit, 'city', s.city, 'enabled_modules', s.enabled_modules),
        'note', (SELECT jsonb_build_object('note', n.note, 'updated_at', n.updated_at, 'updated_by', n.updated_by) FROM public.tenant_note n WHERE n.tenant_id = t.id),
        'counts', jsonb_build_object(
            'clients', (SELECT count(*) FROM public.client c WHERE c.tenant_id = t.id AND NOT c.is_internal),
            'projects', (SELECT count(*) FROM public.project p JOIN public.client c ON c.id = p.client_id WHERE p.tenant_id = t.id AND NOT c.is_internal),
            'tasks', (SELECT count(*) FROM public.task k WHERE k.tenant_id = t.id),
            'time_entries', (SELECT count(*) FROM public.time_entry e WHERE e.tenant_id = t.id),
            'invoices', (SELECT count(*) FROM public.invoice i WHERE i.tenant_id = t.id AND i.status IN ('issued', 'paid')),
            'expenses', (SELECT count(*) FROM public.expense x WHERE x.tenant_id = t.id),
            'deals', (SELECT count(*) FROM public.deal d WHERE d.tenant_id = t.id),
            'proposals', (SELECT count(*) FROM public.proposal p WHERE p.tenant_id = t.id),
            'contents', (SELECT count(*) FROM public.content_item ci WHERE ci.tenant_id = t.id),
            'portal_links', (SELECT count(*) FROM public.share_link l WHERE l.tenant_id = t.id)),
        'last30', jsonb_build_object(
            'tasks', (SELECT count(*) FROM public.task k WHERE k.tenant_id = t.id AND k.created_at > now() - interval '30 days'),
            'time_entries', (SELECT count(*) FROM public.time_entry e WHERE e.tenant_id = t.id AND e.created_at > now() - interval '30 days'),
            'invoices', (SELECT count(*) FROM public.invoice i WHERE i.tenant_id = t.id AND i.created_at > now() - interval '30 days'),
            'clients', (SELECT count(*) FROM public.client c WHERE c.tenant_id = t.id AND NOT c.is_internal AND c.created_at > now() - interval '30 days'),
            'ai_calls', (SELECT count(*) FROM public.ai_audit a WHERE a.tenant_id = t.id AND a.created_at > now() - interval '30 days'),
            'errors', (SELECT count(*) FROM public.app_log l WHERE l.tenant_id = t.id AND l.level = 'error' AND l.created_at > now() - interval '30 days')),
        'members', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'email', m.email, 'role', r.name, 'is_owner', m.is_owner, 'active', m.active,
                        'pending', m.auth_user_id IS NULL, 'created_at', m.created_at, 'last_sign_in_at', u.last_sign_in_at, 'confirmed', u.email_confirmed_at IS NOT NULL)
                        ORDER BY m.is_owner DESC, m.created_at), '[]'::jsonb)
                      FROM public.member m JOIN public.role r ON r.id = m.role_id LEFT JOIN auth.users u ON u.id = m.auth_user_id WHERE m.tenant_id = t.id),
        'bugs', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'created_at', b.created_at, 'status', b.status, 'message', left(b.message, 200), 'reporter_name', b.reporter_name) ORDER BY b.created_at DESC), '[]'::jsonb)
                   FROM (SELECT * FROM public.bug_report b0 WHERE b0.tenant_id = t.id ORDER BY b0.created_at DESC LIMIT 10) b)
    ) INTO v
    FROM public.tenant t LEFT JOIN public.tenant_settings s ON s.tenant_id = t.id WHERE t.id = p_id;
    IF v IS NULL THEN RAISE EXCEPTION 'La agencia no existe.' USING ERRCODE = 'P0002'; END IF;
    RETURN v;
END $$;

-- Nota interna sobre una agencia (vacía = borrarla).
CREATE OR REPLACE FUNCTION public.bo_set_note(p_tenant uuid, p_note text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_note text := btrim(coalesce(p_note, ''));
    v_by text;
BEGIN
    PERFORM private.bo_guard();
    IF NOT EXISTS (SELECT 1 FROM public.tenant WHERE id = p_tenant) THEN RAISE EXCEPTION 'La agencia no existe.' USING ERRCODE = 'P0002'; END IF;
    IF length(v_note) > 4000 THEN RAISE EXCEPTION 'La nota es demasiado larga (máximo 4000 caracteres).' USING ERRCODE = '22023'; END IF;
    IF v_note = '' THEN DELETE FROM public.tenant_note WHERE tenant_id = p_tenant; RETURN NULL; END IF;
    SELECT lower(email) INTO v_by FROM auth.users WHERE id = auth.uid();
    INSERT INTO public.tenant_note (tenant_id, note, updated_at, updated_by) VALUES (p_tenant, v_note, now(), v_by)
    ON CONFLICT (tenant_id) DO UPDATE SET note = EXCLUDED.note, updated_at = now(), updated_by = EXCLUDED.updated_by;
    RETURN jsonb_build_object('note', v_note, 'updated_at', now(), 'updated_by', v_by);
END $$;

-- ============================================================================================================ usuarios y correos
CREATE OR REPLACE FUNCTION public.bo_users() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v jsonb;
BEGIN
    PERFORM private.bo_guard();
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC), '[]'::jsonb) INTO v FROM (
        SELECT u.id, lower(u.email) AS email, coalesce(m.name, nullif(u.raw_user_meta_data ->> 'name', '')) AS name,
               u.created_at, u.last_sign_in_at, u.email_confirmed_at IS NOT NULL AS confirmed,
               m.tenant_id, t.name AS tenant_name, r.name AS role, coalesce(m.is_owner, false) AS is_owner, coalesce(m.active, false) AS active,
               EXISTS (SELECT 1 FROM public.app_developer d WHERE d.email = lower(u.email)) AS is_admin
          FROM auth.users u
          LEFT JOIN public.member m ON m.auth_user_id = u.id
          LEFT JOIN public.tenant t ON t.id = m.tenant_id
          LEFT JOIN public.role r ON r.id = m.role_id
         LIMIT 20000) x;
    RETURN v;
END $$;

-- ============================================================================================================ visitas
CREATE OR REPLACE FUNCTION public.bo_traffic(p_days int DEFAULT 30) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    n int := greatest(7, least(coalesce(p_days, 30), 365));
    v_from timestamptz := now() - make_interval(days => n);
    v jsonb;
BEGIN
    PERFORM private.bo_guard();
    SELECT jsonb_build_object(
        'days', n,
        'visits', (SELECT count(*) FROM public.site_visit WHERE created_at > v_from),
        'visitors', (SELECT count(DISTINCT visitor) FROM public.site_visit WHERE created_at > v_from),
        'returning', (SELECT count(DISTINCT visitor) FROM public.site_visit s WHERE s.created_at > v_from
                         AND EXISTS (SELECT 1 FROM public.site_visit o WHERE o.visitor = s.visitor AND o.created_at <= v_from)),
        'signed_in_visitors', (SELECT count(DISTINCT visitor) FROM public.site_visit WHERE created_at > v_from AND signed_in),
        'funnel', jsonb_build_object(
            'visitors', (SELECT count(DISTINCT visitor) FROM public.site_visit WHERE created_at > v_from AND NOT signed_in),
            'accounts', (SELECT count(*) FROM auth.users WHERE created_at > v_from),
            'confirmed', (SELECT count(*) FROM auth.users WHERE created_at > v_from AND email_confirmed_at IS NOT NULL),
            'agencies', (SELECT count(*) FROM public.tenant WHERE created_at > v_from)),
        'series', (SELECT coalesce(jsonb_agg(jsonb_build_object('d', d.d,
                        'visits', (SELECT count(*) FROM public.site_visit s WHERE (s.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = d.d),
                        'visitors', (SELECT count(DISTINCT s.visitor) FROM public.site_visit s WHERE (s.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = d.d))
                        ORDER BY d.d), '[]'::jsonb) FROM private.bo_days(n) d),
        'pages', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
            SELECT CASE WHEN path = '' THEN '(inicio)' ELSE path END AS path, count(*) AS visits, count(DISTINCT visitor) AS visitors
              FROM public.site_visit WHERE created_at > v_from GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 15) x),
        'referrers', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
            SELECT coalesce(referrer, '(directo)') AS referrer, count(*) AS visits, count(DISTINCT visitor) AS visitors
              FROM public.site_visit WHERE created_at > v_from GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10) x),
        'campaigns', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
            SELECT coalesce(utm_source, '—') AS source, coalesce(utm_medium, '—') AS medium, coalesce(utm_campaign, '—') AS campaign, count(DISTINCT visitor) AS visitors
              FROM public.site_visit WHERE created_at > v_from AND (utm_source IS NOT NULL OR utm_medium IS NOT NULL OR utm_campaign IS NOT NULL)
             GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1 LIMIT 10) x),
        'devices', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
            SELECT coalesce(device, 'desconocido') AS device, count(DISTINCT visitor) AS visitors
              FROM public.site_visit WHERE created_at > v_from GROUP BY 1 ORDER BY 2 DESC) x)
    ) INTO v;
    RETURN v;
END $$;

-- ============================================================================================================ quién administra
CREATE OR REPLACE FUNCTION public.bo_admins() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v jsonb;
BEGIN
    PERFORM private.bo_guard();
    SELECT coalesce(jsonb_agg(jsonb_build_object('email', d.email, 'created_at', d.created_at, 'has_account', u.id IS NOT NULL, 'last_sign_in_at', u.last_sign_in_at,
                                                 'is_me', u.id = auth.uid()) ORDER BY d.created_at), '[]'::jsonb) INTO v
      FROM public.app_developer d LEFT JOIN auth.users u ON lower(u.email) = d.email;
    RETURN v;
END $$;

CREATE OR REPLACE FUNCTION public.bo_add_admin(p_email text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_email text := lower(btrim(coalesce(p_email, '')));
BEGIN
    PERFORM private.bo_guard();
    IF v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' THEN RAISE EXCEPTION 'Revisá el email.' USING ERRCODE = '22023'; END IF;
    INSERT INTO public.app_developer (email) VALUES (v_email) ON CONFLICT DO NOTHING;
END $$;

CREATE OR REPLACE FUNCTION public.bo_remove_admin(p_email text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_email text := lower(btrim(coalesce(p_email, '')));
BEGIN
    PERFORM private.bo_guard();
    IF EXISTS (SELECT 1 FROM auth.users WHERE id = auth.uid() AND lower(email) = v_email) THEN
        RAISE EXCEPTION 'No podés sacarte a vos mismo. Pedile a otra persona del equipo que lo haga.' USING ERRCODE = '42501';
    END IF;
    DELETE FROM public.app_developer WHERE email = v_email;
END $$;

-- ============================================================================================================ permisos
DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.proname IN ('bo_guard', 'bo_days', 'track_visit', 'bo_overview', 'bo_agencies', 'bo_agency', 'bo_set_note', 'bo_users', 'bo_traffic', 'bo_admins', 'bo_add_admin', 'bo_remove_admin') LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION private.bo_guard(), private.bo_days(int) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bo_overview(int), public.bo_agencies(), public.bo_agency(uuid), public.bo_set_note(uuid, text), public.bo_users(), public.bo_traffic(int),
    public.bo_admins(), public.bo_add_admin(text), public.bo_remove_admin(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.track_visit(text, text, text, text, text, text, text) TO authenticated, service_role;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.track_visit(text, text, text, text, text, text, text) TO anon'; END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
