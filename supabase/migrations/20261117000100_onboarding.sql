-- Growthfy · alta según el tipo de agencia, datos de ejemplo y primeros pasos.
--
--   * tenant_settings.agency_profile jsonb: { services: [...], team_size } (opcional). Lo normaliza un disparador con la misma regla que
--     js/data/onboarding.js → normalizeProfile (lo inválido se descarta; vacío = NULL).
--   * create_agency(p_name, p_member_name, p_profile jsonb DEFAULT NULL): con perfil fija enabled_modules con private.modules_for_profile
--     (la misma regla que modulesForProfile); sin perfil, como siempre (NULL = todos). El llamado viejo de dos parámetros sigue andando.
--   * sample_record + load_sample_data() / remove_sample_data(p_keep_used): datos de ejemplo en la cuenta real, registrados fila por fila
--     para borrar exactamente esas filas (ver «Datos de ejemplo» en docs/DATA-MODEL.md).
--   * member_ui_pref + set_ui_pref(p_key, p_value): preferencias de interfaz de cada persona (p. ej. «Ocultar esta guía» de Inicio).
--     No es para notificaciones.
-- Vuelta atrás: rollback/20261117000100_onboarding_drop.sql.

BEGIN;

-- ============================================================================================================ perfil de la agencia
-- Misma regla que normalizeProfile (js/data/onboarding.js): servicios válidos sin repetir, en el orden del catálogo; tamaño válido o null.
CREATE FUNCTION private.normalize_agency_profile(p jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    WITH s AS (
        SELECT coalesce(array_agg(c.id ORDER BY c.o), '{}') AS services
          FROM unnest(ARRAY['ads', 'content', 'seo', 'web', 'branding', 'consulting']) WITH ORDINALITY AS c(id, o)
         WHERE jsonb_typeof(p) = 'object' AND jsonb_typeof(p -> 'services') = 'array' AND (p -> 'services') ? c.id
    ), t AS (
        SELECT CASE WHEN jsonb_typeof(p) = 'object' AND p ->> 'team_size' IN ('1-3', '4-10', '11-30', '30+') THEN p ->> 'team_size' END AS team_size
    )
    SELECT CASE WHEN cardinality(s.services) > 0 OR t.team_size IS NOT NULL
                THEN jsonb_build_object('services', to_jsonb(s.services), 'team_size', t.team_size) END
      FROM s, t
$$;

-- Misma regla que modulesForProfile / recommendedModules: sin perfil NULL (todos); con perfil, los de todos los días + lo de Fase 2 que se justifica.
CREATE FUNCTION private.modules_for_profile(p jsonb) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
    v jsonb := private.normalize_agency_profile(p);
    v_s text[]; v_t text; v_rec text[] := '{}';
BEGIN
    IF v IS NULL THEN RETURN NULL; END IF;
    v_s := ARRAY(SELECT jsonb_array_elements_text(v -> 'services'));
    v_t := v ->> 'team_size';
    IF 'content' = ANY (v_s) THEN v_rec := v_rec || ARRAY['content', 'strategy']; END IF;
    IF 'branding' = ANY (v_s) THEN v_rec := v_rec || ARRAY['strategy', 'content']; END IF;
    IF 'consulting' = ANY (v_s) THEN v_rec := v_rec || ARRAY['strategy', 'proposals', 'reports']; END IF;
    IF 'ads' = ANY (v_s) OR 'seo' = ANY (v_s) THEN v_rec := v_rec || ARRAY['reports']; END IF;
    IF 'web' = ANY (v_s) THEN v_rec := v_rec || ARRAY['proposals']; END IF;
    IF v_t = '4-10' THEN v_rec := v_rec || ARRAY['capacity']; END IF;
    IF v_t IN ('11-30', '30+') THEN v_rec := v_rec || ARRAY['capacity', 'crm', 'proposals', 'reports']; END IF;
    RETURN ARRAY['home', 'clients', 'projects', 'tasks', 'time', 'invoices', 'expenses', 'team', 'agency', 'assistant', 'import']
        || ARRAY(SELECT m.id FROM unnest(ARRAY['crm', 'proposals', 'content', 'strategy', 'capacity', 'reports']) WITH ORDINALITY AS m(id, o)
                  WHERE m.id = ANY (v_rec) ORDER BY m.o);
END $$;

ALTER TABLE public.tenant_settings ADD COLUMN agency_profile jsonb;

CREATE FUNCTION private.settings_profile_normalize() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.agency_profile IS NOT NULL AND jsonb_typeof(NEW.agency_profile) <> 'object' THEN
        RAISE EXCEPTION 'El perfil de la agencia no es válido.' USING ERRCODE = '22023';
    END IF;
    NEW.agency_profile := private.normalize_agency_profile(NEW.agency_profile);
    RETURN NEW;
END $$;
CREATE TRIGGER b_settings_profile_normalize BEFORE INSERT OR UPDATE OF agency_profile ON public.tenant_settings
    FOR EACH ROW EXECUTE FUNCTION private.settings_profile_normalize();

-- Alta de agencia con perfil opcional. Mismo cuerpo que 20261105000100_phase2_schema.sql (los roles de fábrica no cambian: los verifica
-- tests/rbac.test.mjs sobre esta definición, que es la última) + perfil y módulos. El llamado de dos parámetros usa p_profile = NULL.
DROP FUNCTION public.create_agency(text, text);
CREATE FUNCTION public.create_agency(p_name text, p_member_name text, p_profile jsonb DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
    v_member_name text := btrim(regexp_replace(coalesce(p_member_name, ''), '\s+', ' ', 'g'));
    v_profile jsonb := private.normalize_agency_profile(p_profile);   -- opcional: lo inválido se descarta, nunca frena el alta
    v_email text; v_tenant uuid; v_owner_role uuid; v_member uuid; v_client uuid; v_today date;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Tenés que iniciar sesión para crear una agencia.' USING ERRCODE = '42501'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('create_agency:' || v_uid::text, 0));
    IF EXISTS (SELECT 1 FROM public.member m WHERE m.auth_user_id = v_uid) THEN
        RAISE EXCEPTION 'Tu cuenta ya es parte de una agencia.' USING ERRCODE = '23505';
    END IF;
    IF length(v_name) NOT BETWEEN 2 AND 120 THEN RAISE EXCEPTION 'El nombre de la agencia necesita entre 2 y 120 caracteres.' USING ERRCODE = '22023'; END IF;
    IF length(v_member_name) NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'Tu nombre necesita entre 2 y 100 caracteres.' USING ERRCODE = '22023'; END IF;
    SELECT lower(u.email) INTO v_email FROM auth.users u WHERE u.id = v_uid;
    IF v_email IS NULL THEN RAISE EXCEPTION 'Tu cuenta no tiene email.' USING ERRCODE = '22023'; END IF;

    INSERT INTO public.tenant (name) VALUES (v_name) RETURNING id INTO v_tenant;
    INSERT INTO public.tenant_settings (tenant_id, agency_profile, enabled_modules) VALUES (v_tenant, v_profile, private.modules_for_profile(v_profile));
    v_today := private.tenant_today(v_tenant);
    -- Roles de fábrica: los mismos nombres y permisos que PRESETS en js/rbac.js (lo verifica tests/rbac.test.mjs).
    INSERT INTO public.role (tenant_id, name, preset, perms) VALUES
        (v_tenant, 'Dueño / Dirección', 'OWNER', ARRAY['*']),
        (v_tenant, 'Account manager', 'ACCOUNT', ARRAY['crm:*', 'clientes:*', 'proyectos:*', 'tareas:*', 'contenidos:*', 'horas:view_all', 'capacidad:manage', 'gastos:view', 'facturacion:view', 'equipo:view']),
        (v_tenant, 'Especialista', 'SPECIALIST', ARRAY['clientes:view', 'proyectos:view', 'tareas:view', 'contenidos:*', 'horas:own', 'equipo:view']),
        (v_tenant, 'Administración y finanzas', 'FINANCE', ARRAY['crm:view', 'clientes:view', 'proyectos:view', 'horas:view_all', 'gastos:*', 'facturacion:*', 'finanzas:view', 'equipo:view']),
        (v_tenant, 'Solo lectura', 'VIEWER', ARRAY['crm:view', 'clientes:view', 'proyectos:view', 'tareas:view', 'contenidos:view', 'equipo:view']);
    SELECT id INTO v_owner_role FROM public.role WHERE tenant_id = v_tenant AND preset = 'OWNER';
    INSERT INTO public.member (tenant_id, auth_user_id, name, email, role_id, is_owner)
    VALUES (v_tenant, v_uid, v_member_name, v_email, v_owner_role, true) RETURNING id INTO v_member;
    INSERT INTO public.client (tenant_id, name, tax_condition, country, currency, status, health, owner_id, industry, started_on, is_internal, notes)
    VALUES (v_tenant, left(v_name || ' (interno)', 160), 'RI', 'AR', 'ARS', 'active', 'good', v_member, 'Agencia', v_today, true,
            'Horas internas: comercial, administración, capacitación y marketing propio. No cuenta como ingreso ni en el MRR.')
    RETURNING id INTO v_client;
    INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, pricing, start_on, owner_id)
    VALUES (v_tenant, v_client, 'Gestión interna', 'one_off', 'active', 'ARS', 0, 'fixed', v_today, v_member);
    RETURN v_tenant;
END $$;

-- ============================================================================================================ preferencias de interfaz
-- Una fila por persona; solo la lee la propia persona y se escribe con set_ui_pref (clave por clave).
CREATE TABLE public.member_ui_pref (
    member_id  uuid PRIMARY KEY REFERENCES public.member(id) ON DELETE CASCADE,
    tenant_id  uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    prefs      jsonb NOT NULL DEFAULT '{}' CONSTRAINT member_ui_pref_prefs_check CHECK (jsonb_typeof(prefs) = 'object' AND pg_column_size(prefs) <= 16384),
    updated_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX member_ui_pref_tenant_idx ON public.member_ui_pref (tenant_id);
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.member_ui_pref FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member');
ALTER TABLE public.member_ui_pref ENABLE ROW LEVEL SECURITY;
CREATE POLICY member_ui_pref_own ON public.member_ui_pref FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND member_id = (SELECT private.current_member()));

-- Guarda (o borra, con p_value = NULL) una preferencia de quien llama. Devuelve todas sus preferencias.
CREATE FUNCTION public.set_ui_pref(p_key text, p_value jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_member uuid := private.current_member(); v_out jsonb;
BEGIN
    IF p_key IS NULL OR p_key !~ '^[a-z][a-z0-9_.-]{0,63}$' THEN
        RAISE EXCEPTION 'La preferencia no es válida.' USING ERRCODE = '22023';
    END IF;
    IF p_value IS NOT NULL AND pg_column_size(p_value) > 2048 THEN
        RAISE EXCEPTION 'La preferencia es demasiado larga.' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.member_ui_pref AS u (member_id, tenant_id, prefs)
    VALUES (v_member, v_tenant, CASE WHEN p_value IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(p_key, p_value) END)
    ON CONFLICT (member_id) DO UPDATE
        SET prefs = CASE WHEN p_value IS NULL THEN u.prefs - p_key ELSE u.prefs || jsonb_build_object(p_key, p_value) END, updated_at = now()
    RETURNING prefs INTO v_out;
    RETURN v_out;
EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'Tenés demasiadas preferencias guardadas.' USING ERRCODE = '22023';
END $$;

-- ============================================================================================================ datos de ejemplo
-- Cada fila que carga load_sample_data queda registrada (position = orden de carga; se borra al revés).
CREATE TABLE public.sample_record (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    table_name text NOT NULL CONSTRAINT sample_record_table_check CHECK (table_name ~ '^[a-z_]{1,63}$'),
    row_id     uuid NOT NULL,
    position   integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT sample_record_row_uniq UNIQUE (table_name, row_id)
);
CREATE INDEX sample_record_tenant_idx ON public.sample_record (tenant_id, position);
ALTER TABLE public.sample_record ENABLE ROW LEVEL SECURITY;
-- Toda la agencia ve qué es de ejemplo (para el aviso de Inicio y la marca «Ejemplo»); solo las RPC escriben.
CREATE POLICY sample_record_read ON public.sample_record FOR SELECT TO authenticated USING (tenant_id = (SELECT private.current_tenant()));

CREATE FUNCTION private.sample_track(p_tenant uuid, p_table text, p_ids uuid[]) RETURNS void
LANGUAGE sql VOLATILE SET search_path = '' AS $$
    INSERT INTO public.sample_record (tenant_id, table_name, row_id, position)
    SELECT p_tenant, p_table, x.id, coalesce((SELECT max(s.position) FROM public.sample_record s WHERE s.tenant_id = p_tenant), 0) + x.o::int
      FROM unnest(p_ids) WITH ORDINALITY AS x(id, o)
$$;

-- «3 registros de horas», «1 tarea»… (lo mismo que SAMPLE_LABELS en js/sample-data.js).
CREATE FUNCTION private.sample_label(p_table text, p_n int) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT p_n || ' ' || CASE WHEN p_n = 1 THEN l.one ELSE l.other END
      FROM (SELECT coalesce(x.one, 'dato más') AS one, coalesce(x.other, 'datos más') AS other
              FROM (SELECT 1) d LEFT JOIN (VALUES
                ('client', 'cliente', 'clientes'), ('contact', 'contacto', 'contactos'), ('client_access', 'acceso', 'accesos'),
                ('onboarding_item', 'paso de onboarding', 'pasos de onboarding'), ('activity', 'nota del historial', 'notas del historial'),
                ('project', 'proyecto', 'proyectos'), ('project_fee', 'ajuste de fee', 'ajustes de fee'), ('task', 'tarea', 'tareas'),
                ('time_entry', 'registro de horas', 'registros de horas'), ('expense', 'gasto', 'gastos'), ('invoice', 'factura', 'facturas'),
                ('invoice_line', 'línea de factura', 'líneas de factura'), ('payment', 'cobro', 'cobros'), ('deal', 'oportunidad', 'oportunidades'),
                ('proposal', 'propuesta', 'propuestas'), ('content_item', 'contenido', 'contenidos'), ('share_link', 'link', 'links'),
                ('kpi_snapshot', 'mes de KPIs', 'meses de KPIs'), ('allocation', 'planificación', 'planificaciones'),
                ('client_strategy', 'estrategia', 'estrategias')) AS x(t, one, other) ON x.t = p_table) l
$$;

-- Carga un set chico y coherente: 3 clientes, sus proyectos (dos mensuales y uno puntual), tareas, horas de las últimas dos semanas de quien
-- llama y un borrador de factura. Montos en la moneda base de la agencia. No se puede cargar dos veces.
CREATE FUNCTION public.load_sample_data() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('agencia:manage', 'No tenés permiso para cargar datos de ejemplo.');
    v_me uuid := private.current_member();
    v_today date; v_month date; v_cur text; v_m numeric; v_note text := 'Cliente de ejemplo: lo podés borrar desde Inicio.';
    c1 uuid; c2 uuid; c3 uuid; p1 uuid; p2 uuid; p3 uuid; v_inv uuid; v_line uuid;
    v_tasks uuid[]; v_entries uuid[]; t1 uuid; t2 uuid; t3 uuid;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('sample_data:' || v_tenant::text, 0));
    IF EXISTS (SELECT 1 FROM public.sample_record s WHERE s.tenant_id = v_tenant) THEN
        RAISE EXCEPTION 'Los datos de ejemplo ya están cargados.' USING ERRCODE = '23505';
    END IF;
    SELECT s.currency INTO v_cur FROM public.tenant_settings s WHERE s.tenant_id = v_tenant;
    v_cur := coalesce(v_cur, 'ARS');
    v_today := private.tenant_today(v_tenant); v_month := private.period_of(v_today);
    -- montos razonables en cada moneda (unidades por cada «dólar» del set)
    v_m := CASE v_cur WHEN 'ARS' THEN 1000 WHEN 'CLP' THEN 900 WHEN 'COP' THEN 4000 WHEN 'PYG' THEN 7000 WHEN 'UYU' THEN 40 WHEN 'MXN' THEN 18
                      WHEN 'BRL' THEN 5 WHEN 'PEN' THEN 4 WHEN 'BOB' THEN 7 ELSE 1 END;

    INSERT INTO public.client (tenant_id, name, tax_condition, country, currency, status, health, owner_id, industry, started_on, notes)
    VALUES (v_tenant, 'Panadería La Espiga', 'RI', 'AR', v_cur, 'active', 'good', v_me, 'Gastronomía', private.add_months(v_month, -2), v_note) RETURNING id INTO c1;
    INSERT INTO public.client (tenant_id, name, tax_condition, country, currency, status, health, owner_id, industry, started_on, notes)
    VALUES (v_tenant, 'Estudio Ríos & Asociados', 'RI', 'AR', v_cur, 'active', 'watch', v_me, 'Servicios profesionales', private.add_months(v_month, -1), v_note) RETURNING id INTO c2;
    INSERT INTO public.client (tenant_id, name, tax_condition, country, currency, status, health, owner_id, industry, started_on, notes)
    VALUES (v_tenant, 'Verde Market', 'MONO', 'AR', v_cur, 'onboarding', 'good', v_me, 'E-commerce', v_today - 20, v_note) RETURNING id INTO c3;
    PERFORM private.sample_track(v_tenant, 'client', ARRAY[c1, c2, c3]);
    PERFORM private.sample_track(v_tenant, 'onboarding_item', ARRAY(SELECT o.id FROM public.onboarding_item o WHERE o.client_id IN (c1, c2, c3) ORDER BY o.client_id, o.position));
    -- el cliente más viejo ya hizo el onboarding
    UPDATE public.onboarding_item SET done_at = now(), done_by = v_me WHERE client_id = c1;

    INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, hours_budget_minutes, rollover, start_on, owner_id)
    VALUES (v_tenant, c1, 'Redes y pauta mensual', 'retainer', 'active', v_cur, (900 * v_m * 100)::bigint, 1800, 'next_month', private.add_months(v_month, -2), v_me) RETURNING id INTO p1;
    INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, hours_budget_minutes, rollover, start_on, owner_id)
    VALUES (v_tenant, c2, 'SEO y contenidos', 'retainer', 'active', v_cur, (600 * v_m * 100)::bigint, 1200, 'none', private.add_months(v_month, -1), v_me) RETURNING id INTO p2;
    INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, pricing, hours_budget_minutes, start_on, end_on, owner_id)
    VALUES (v_tenant, c3, 'Rediseño de la tienda online', 'one_off', 'active', v_cur, (2400 * v_m * 100)::bigint, 'fixed', 4800, v_today - 20, v_today + 40, v_me) RETURNING id INTO p3;
    PERFORM private.sample_track(v_tenant, 'project', ARRAY[p1, p2, p3]);
    PERFORM private.sample_track(v_tenant, 'project_fee', ARRAY(SELECT f.id FROM public.project_fee f WHERE f.project_id IN (p1, p2) ORDER BY f.project_id));

    WITH x(project_id, title, status, priority, d0, d1, pos) AS (VALUES
        (p1, 'Calendario de publicaciones del mes', 'in_progress', 'high', -6, 2, 1),
        (p1, 'Reporte mensual de pauta', 'pending', 'normal', 1, 5, 2),
        (p1, 'Campaña de fin de mes', 'review', 'normal', -3, 1, 3),
        (p2, 'Auditoría SEO técnica', 'done', 'normal', -12, -5, 4),
        (p2, 'Artículo para el blog', 'in_progress', 'normal', -2, 3, 5),
        (p3, 'Wireframes de la home', 'done', 'high', -18, -9, 6),
        (p3, 'Diseño de la ficha de producto', 'in_progress', 'high', -8, 4, 7),
        (p3, 'Carga de productos', 'pending', 'low', 3, 12, 8))
    , ins AS (
        INSERT INTO public.task (tenant_id, project_id, title, status, priority, assigned_to, start_date, end_date, position, created_by)
        SELECT v_tenant, x.project_id, x.title, x.status, x.priority, v_me, v_today + x.d0, v_today + x.d1, x.pos, v_me FROM x
        RETURNING id, position)
    SELECT array_agg(id ORDER BY position) INTO v_tasks FROM ins;
    PERFORM private.sample_track(v_tenant, 'task', v_tasks);
    t1 := v_tasks[1]; t2 := v_tasks[5]; t3 := v_tasks[7];

    -- horas de los días hábiles de las últimas dos semanas: una carga por día rotando proyectos y otra día por medio
    WITH d AS (
        SELECT g::date AS day, row_number() OVER (ORDER BY g) - 1 AS i
          FROM generate_series(v_today - 13, v_today - 1, interval '1 day') g WHERE extract(isodow FROM g) < 6
    ), x AS (
        SELECT d.day, (ARRAY[p1, p2, p3])[(d.i % 3) + 1] AS project_id, (ARRAY[t1, t2, t3])[(d.i % 3) + 1] AS task_id,
               (ARRAY[150, 120, 180, 90, 135])[(d.i % 5) + 1] AS minutes, d.i * 2 AS k FROM d
        UNION ALL
        SELECT d.day, (ARRAY[p1, p2, p3])[((d.i + 1) % 3) + 1], NULL, 60, d.i * 2 + 1 FROM d WHERE d.i % 2 = 0
    ), ins AS (
        INSERT INTO public.time_entry (tenant_id, member_id, project_id, task_id, date, minutes, billable, note)
        SELECT v_tenant, v_me, x.project_id, x.task_id, x.day, x.minutes, true, 'Ejemplo' FROM x ORDER BY x.k
        RETURNING id, date, created_at)
    SELECT array_agg(id ORDER BY date, id) INTO v_entries FROM ins;
    PERFORM private.sample_track(v_tenant, 'time_entry', coalesce(v_entries, '{}'));

    INSERT INTO public.invoice (tenant_id, client_id, currency, fiscal_type, tax_pct, notes)
    VALUES (v_tenant, c1, v_cur, 'A', 21, 'Factura de ejemplo: queda en borrador.') RETURNING id INTO v_inv;
    PERFORM private.sample_track(v_tenant, 'invoice', ARRAY[v_inv]);
    INSERT INTO public.invoice_line (tenant_id, invoice_id, description, quantity, unit_cents, project_id, period, kind)
    VALUES (v_tenant, v_inv, 'Redes y pauta mensual · ' || private.month_name(v_month) || ' ' || extract(year FROM v_month)::int, 1,
            (900 * v_m * 100)::bigint, p1, v_month, 'fee') RETURNING id INTO v_line;
    PERFORM private.sample_track(v_tenant, 'invoice_line', ARRAY[v_line]);

    RETURN jsonb_build_object('clients', 3, 'projects', 3, 'tasks', cardinality(v_tasks), 'time_entries', coalesce(cardinality(v_entries), 0), 'invoices', 1);
END $$;

-- Borra exactamente las filas de ejemplo, al revés del orden de carga.
--   * Si hay datos reales colgando de una fila de ejemplo (horas, tareas, contactos, cobros… que no son de ejemplo) o una factura de ejemplo
--     ya no es borrador, sin p_keep_used no borra nada y explica qué hay (HINT 'keep_used').
--   * Con p_keep_used = true borra el resto y se queda con lo usado: esas filas, las de ejemplo de las que dependen (cliente, proyecto…) y las
--     que se borrarían en cascada con ellas pasan a ser datos de la agencia (dejan de estar registradas como de ejemplo).
CREATE FUNCTION public.remove_sample_data(p_keep_used boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('agencia:manage', 'No tenés permiso para borrar los datos de ejemplo.');
    fk record; r record; v_real text[] := '{}'; v_add text[]; v_parts text[] := '{}'; v_invs text; v_n int; v_removed int := 0; v_kept int;
    v_key text;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('sample_data:' || v_tenant::text, 0));
    IF NOT EXISTS (SELECT 1 FROM public.sample_record s WHERE s.tenant_id = v_tenant) THEN
        RAISE EXCEPTION 'No hay datos de ejemplo para borrar.' USING ERRCODE = 'P0002';
    END IF;
    CREATE TEMP TABLE IF NOT EXISTS gf_sample_fk (child text, col text, parent text, cascade boolean, child_key text) ON COMMIT DROP;
    CREATE TEMP TABLE IF NOT EXISTS gf_sample_keep (table_name text, row_id uuid, PRIMARY KEY (table_name, row_id)) ON COMMIT DROP;
    DELETE FROM pg_temp.gf_sample_fk; DELETE FROM pg_temp.gf_sample_keep;

    -- Claves foráneas de una columna que apuntan a una tabla con filas de ejemplo (las de otros módulos también cuentan).
    INSERT INTO pg_temp.gf_sample_fk
    SELECT cl.relname, a.attname, pl.relname, c.confdeltype = 'c',
           CASE WHEN EXISTS (SELECT 1 FROM pg_attribute i WHERE i.attrelid = cl.oid AND i.attname = 'id' AND NOT i.attisdropped) THEN 'id' END
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid JOIN pg_namespace cn ON cn.oid = cl.relnamespace
      JOIN pg_class pl ON pl.oid = c.confrelid JOIN pg_namespace pn ON pn.oid = pl.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1] AND pa.attname = 'id'
     WHERE c.contype = 'f' AND cardinality(c.conkey) = 1 AND cn.nspname = 'public' AND pn.nspname = 'public'
       AND pl.relname IN (SELECT DISTINCT s.table_name FROM public.sample_record s WHERE s.tenant_id = v_tenant);

    -- 1) Datos reales que cuelgan de filas de ejemplo: los cuenta (por tabla, sin repetir) y marca sus padres de ejemplo para conservarlos.
    FOR fk IN SELECT * FROM pg_temp.gf_sample_fk LOOP
        EXECUTE format($q$
            SELECT coalesce(array_agg(DISTINCT %L || ':' || x.%s::text), '{}') FROM public.%I x
             WHERE x.%I IN (SELECT s.row_id FROM public.sample_record s WHERE s.tenant_id = $1 AND s.table_name = %L)
               AND NOT EXISTS (SELECT 1 FROM public.sample_record s WHERE s.table_name = %L AND s.row_id::text = x.%s::text)$q$,
            fk.child, coalesce(fk.child_key, 'ctid'), fk.child, fk.col, fk.parent, fk.child, coalesce(fk.child_key, 'ctid'))
        INTO v_add USING v_tenant;
        v_real := v_real || v_add;
        EXECUTE format($q$
            INSERT INTO pg_temp.gf_sample_keep SELECT DISTINCT %L, x.%I FROM public.%I x
             WHERE x.%I IN (SELECT s.row_id FROM public.sample_record s WHERE s.tenant_id = $1 AND s.table_name = %L)
               AND NOT EXISTS (SELECT 1 FROM public.sample_record s WHERE s.table_name = %L AND s.row_id::text = x.%s::text)
            ON CONFLICT DO NOTHING$q$,
            fk.parent, fk.col, fk.child, fk.col, fk.parent, fk.child, coalesce(fk.child_key, 'ctid'))
        USING v_tenant;
    END LOOP;
    -- 2) Facturas de ejemplo que ya no son borrador (emitidas, cobradas o anuladas): una factura con número no se borra.
    SELECT string_agg('N° ' || i.number, ', ' ORDER BY i.number) INTO v_invs
      FROM public.invoice i JOIN public.sample_record s ON s.table_name = 'invoice' AND s.row_id = i.id
     WHERE s.tenant_id = v_tenant AND i.status <> 'draft';
    INSERT INTO pg_temp.gf_sample_keep
    SELECT 'invoice', i.id FROM public.invoice i JOIN public.sample_record s ON s.table_name = 'invoice' AND s.row_id = i.id
     WHERE s.tenant_id = v_tenant AND i.status <> 'draft' ON CONFLICT DO NOTHING;

    IF EXISTS (SELECT 1 FROM pg_temp.gf_sample_keep) AND NOT coalesce(p_keep_used, false) THEN
        FOR r IN SELECT split_part(k, ':', 1) AS t, count(DISTINCT k)::int AS n FROM unnest(v_real) k GROUP BY 1 ORDER BY 2 DESC, 1 LOOP
            v_parts := v_parts || private.sample_label(r.t, r.n);
        END LOOP;
        RAISE EXCEPTION '%', 'No se pueden borrar todos los datos de ejemplo: '
            || concat_ws(' y ', CASE WHEN cardinality(v_parts) > 0 THEN 'cargaste ' || array_to_string(v_parts, ', ') || ' sobre ellos' END,
                         CASE WHEN v_invs IS NOT NULL THEN 'la factura de ejemplo ' || v_invs || ' ya no es un borrador' END)
            || '. Podés borrar el resto y quedarte con eso: pasa a ser parte de tus datos.'
            USING ERRCODE = '23514', HINT = 'keep_used';
    END IF;

    -- 3) Conservar también lo que lo sostiene: los padres de ejemplo de lo conservado y sus hijos de ejemplo que se borrarían en cascada.
    LOOP
        v_n := (SELECT count(*) FROM pg_temp.gf_sample_keep);
        FOR fk IN SELECT * FROM pg_temp.gf_sample_fk WHERE child_key = 'id' AND child IN (SELECT DISTINCT s.table_name FROM public.sample_record s WHERE s.tenant_id = v_tenant) LOOP
            EXECUTE format($q$
                INSERT INTO pg_temp.gf_sample_keep SELECT DISTINCT %L, x.%I FROM public.%I x
                 WHERE x.id IN (SELECT k.row_id FROM pg_temp.gf_sample_keep k WHERE k.table_name = %L)
                   AND x.%I IN (SELECT s.row_id FROM public.sample_record s WHERE s.tenant_id = $1 AND s.table_name = %L)
                ON CONFLICT DO NOTHING$q$, fk.parent, fk.col, fk.child, fk.child, fk.col, fk.parent) USING v_tenant;
            IF fk.cascade THEN
                EXECUTE format($q$
                    INSERT INTO pg_temp.gf_sample_keep SELECT %L, x.id FROM public.%I x
                     WHERE x.%I IN (SELECT k.row_id FROM pg_temp.gf_sample_keep k WHERE k.table_name = %L)
                       AND x.id IN (SELECT s.row_id FROM public.sample_record s WHERE s.tenant_id = $1 AND s.table_name = %L)
                    ON CONFLICT DO NOTHING$q$, fk.child, fk.child, fk.col, fk.parent, fk.child) USING v_tenant;
            END IF;
        END LOOP;
        EXIT WHEN (SELECT count(*) FROM pg_temp.gf_sample_keep) = v_n;
    END LOOP;

    -- 4) Borrar el resto al revés del orden de carga (las filas que ya se fueron en cascada no cuentan).
    FOR r IN SELECT s.table_name, s.row_id FROM public.sample_record s
              WHERE s.tenant_id = v_tenant AND NOT EXISTS (SELECT 1 FROM pg_temp.gf_sample_keep k WHERE k.table_name = s.table_name AND k.row_id = s.row_id)
              ORDER BY s.position DESC LOOP
        EXECUTE format('DELETE FROM public.%I WHERE id = $1 AND tenant_id = $2', r.table_name) USING r.row_id, v_tenant;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        v_removed := v_removed + v_n;
    END LOOP;
    SELECT count(*)::int INTO v_kept FROM pg_temp.gf_sample_keep;
    DELETE FROM public.sample_record s WHERE s.tenant_id = v_tenant;
    RETURN jsonb_build_object('removed', v_removed, 'kept', v_kept);
END $$;

-- ============================================================================================================ privilegios
REVOKE ALL ON public.member_ui_pref, public.sample_record FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON public.member_ui_pref, public.sample_record FROM anon'; END IF;
END $$;
REVOKE ALL ON public.member_ui_pref, public.sample_record FROM authenticated;
GRANT SELECT ON public.member_ui_pref, public.sample_record TO authenticated;

DO $$
DECLARE f text;
BEGIN
    FOREACH f IN ARRAY ARRAY['public.create_agency(text, text, jsonb)', 'public.set_ui_pref(text, jsonb)', 'public.load_sample_data()',
                             'public.remove_sample_data(boolean)', 'private.normalize_agency_profile(jsonb)', 'private.modules_for_profile(jsonb)',
                             'private.settings_profile_normalize()', 'private.sample_track(uuid, text, uuid[])', 'private.sample_label(text, int)'] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f); END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.create_agency(text, text, jsonb), public.set_ui_pref(text, jsonb), public.load_sample_data(),
    public.remove_sample_data(boolean) TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.create_agency(text, text, jsonb), public.set_ui_pref(text, jsonb), public.load_sample_data(), public.remove_sample_data(boolean), private.normalize_agency_profile(jsonb), private.modules_for_profile(jsonb) TO service_role';
        EXECUTE 'GRANT ALL ON public.member_ui_pref, public.sample_record TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
