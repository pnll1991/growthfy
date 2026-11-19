-- Growthfy · acceso sin nada económico (docs/DATA-MODEL.md → «Permisos» y «Montos de los proyectos»). Para quien trabaja en contenido,
-- estrategia y operaciones: ve clientes, proyectos, tareas, contenidos y estrategia y usa las IA y las conexiones, pero ningún monto.
--   * Permisos nuevos: proyectos:fees (ver fees, precios, tarifas por hora y ajustes de los proyectos; proyectos:manage lo incluye, como
--     horas:view_all incluye horas:own), ia:manage (sumar y configurar las IA del equipo sin equipo:manage, que abre costos y tarifas; solo
--     IA de un rol con los mismos permisos o menos que quien la administra, para que nadie vea por el token de una IA lo que no ve) y
--     conexiones:manage (Conexiones: MCP, Google Ads, GA4, Meta, Search Console; antes solo agencia:manage, que también abre los datos fiscales).
--   * Rol de fábrica nuevo «Operaciones y contenido» (OPS) en cada agencia: clientes:view, proyectos:view, tareas:*, contenidos:*, horas:own,
--     equipo:view, ia:manage y conexiones:manage. Los roles (y excepciones) que hoy ven proyectos o clientes reciben proyectos:fees: nadie
--     pierde lo que ve.
--   * Los montos se cierran en la base, no solo en pantalla: authenticated ya no lee project.fee_cents ni project.hourly_rate_cents (SELECT
--     por columna sobre las demás; un select('*') sobre project falla: hay que pedir columnas). Con proyectos:fees se leen con
--     public.project_money(p_ids). project_fee se lee con proyectos:fees. retainer_periods devuelve fee_cents NULL sin él y la herramienta del
--     MCP get_client_overview no da fees (restricted incluye «montos»). member_public.bill_rate_cents: NULL sin finanzas:view ni equipo:manage.
--   * Las funciones que leían la fila entera del proyecto con los permisos de quien llama usan private.project_row (sin montos si no tiene
--     proyectos:fees): apply_fee_adjustment, invoice_from_period y las herramientas create_project y list_deliverables.
-- Vuelta atrás: rollback/20261218000100_no_money_drop.sql.

BEGIN;

-- ============================================================================================================ catálogo de permisos
-- Mismos códigos y mismo orden que CATALOG en js/rbac.js (lo verifica tests/rbac.test.mjs: gana el último INSERT de las migraciones).
UPDATE public.rbac_permission SET sort = sort + 1000;
INSERT INTO public.rbac_permission (code, module, label, sort) VALUES
    ('crm:view', 'crm', 'Ver oportunidades comerciales y propuestas', 1),
    ('crm:manage', 'crm', 'Gestionar oportunidades, crear y enviar propuestas', 2),
    ('clientes:view', 'clientes', 'Ver clientes, contactos y accesos', 3),
    ('clientes:manage', 'clientes', 'Crear y editar clientes, contactos, accesos y onboarding', 4),
    ('proyectos:view', 'proyectos', 'Ver proyectos y retainers', 5),
    ('proyectos:manage', 'proyectos', 'Crear y editar proyectos, fees y ajustes', 6),
    ('proyectos:fees', 'proyectos', 'Ver fees, precios y ajustes de los proyectos', 7),
    ('tareas:view', 'tareas', 'Ver todas las tareas', 8),
    ('tareas:manage', 'tareas', 'Crear, asignar y editar cualquier tarea', 9),
    ('contenidos:view', 'contenidos', 'Ver el calendario de contenidos', 10),
    ('contenidos:manage', 'contenidos', 'Crear y editar contenidos y pedir aprobación al cliente', 11),
    ('horas:own', 'horas', 'Cargar y editar sus propias horas', 12),
    ('horas:view_all', 'horas', 'Ver las horas de todo el equipo', 13),
    ('horas:manage_all', 'horas', 'Editar y borrar horas de cualquier persona', 14),
    ('gastos:view', 'gastos', 'Ver gastos', 15),
    ('gastos:manage', 'gastos', 'Cargar, editar y borrar gastos', 16),
    ('facturacion:view', 'facturacion', 'Ver facturas y cobros', 17),
    ('facturacion:manage', 'facturacion', 'Emitir facturas, anularlas y registrar cobros', 18),
    ('finanzas:view', 'finanzas', 'Ver MRR, márgenes, costos por hora y rentabilidad', 19),
    ('capacidad:manage', 'capacidad', 'Planificar horas del equipo por semana', 20),
    ('equipo:view', 'equipo', 'Ver el equipo y su capacidad', 21),
    ('equipo:manage', 'equipo', 'Invitar personas, asignar roles, permisos, costos y tarifas', 22),
    ('ia:manage', 'ia', 'Sumar y configurar las IA del equipo (token, avisos y rol)', 23),
    ('conexiones:manage', 'conexiones', 'Conectar herramientas: servidores MCP, Google Ads, GA4, Meta y Search Console', 24),
    ('agencia:manage', 'agencia', 'Configurar la agencia (datos fiscales, moneda, alertas, módulos)', 25)
ON CONFLICT (code) DO UPDATE SET module = EXCLUDED.module, label = EXCLUDED.label, sort = EXCLUDED.sort;

ALTER TABLE public.role DROP CONSTRAINT role_preset_check;
ALTER TABLE public.role ADD CONSTRAINT role_preset_check CHECK (preset IN ('OWNER', 'ACCOUNT', 'SPECIALIST', 'FINANCE', 'VIEWER', 'OPS'));

-- Permisos efectivos: proyectos:manage incluye proyectos:fees (como horas:view_all incluye horas:own). Lo replica rbac.effective.
CREATE OR REPLACE FUNCTION private.effective_perms(p_role text[], p_grants text[], p_denies text[]) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(array_agg(c.code ORDER BY c.sort), '{}') FROM public.rbac_permission c
     WHERE NOT private.covers(p_denies, c.code)
       AND (private.covers(coalesce(p_role, '{}') || coalesce(p_grants, '{}'), c.code)
            OR EXISTS (SELECT 1 FROM (VALUES ('horas:own', 'horas:view_all'), ('proyectos:fees', 'proyectos:manage')) AS i(code, via)
                        WHERE i.code = c.code AND private.covers(coalesce(p_role, '{}') || coalesce(p_grants, '{}'), i.via)
                          AND NOT private.covers(p_denies, i.via)))
$$;

-- Quien hoy ve proyectos o clientes sigue viendo los fees: se le suma proyectos:fees al rol o a la excepción que se los da.
UPDATE public.role r SET perms = r.perms || ARRAY['proyectos:fees']
 WHERE (private.covers(r.perms, 'proyectos:view') OR private.covers(r.perms, 'clientes:view')) AND NOT private.covers(r.perms, 'proyectos:fees');
UPDATE public.member m SET grants = m.grants || ARRAY['proyectos:fees']
 WHERE (private.covers(m.grants, 'proyectos:view') OR private.covers(m.grants, 'clientes:view')) AND NOT private.covers(m.grants, 'proyectos:fees')
   AND NOT private.covers((SELECT r.perms FROM public.role r WHERE r.id = m.role_id), 'proyectos:fees');

-- El rol nuevo en las agencias que ya existen (si no tienen uno con ese nombre).
INSERT INTO public.role (tenant_id, name, preset, perms)
SELECT t.id, 'Operaciones y contenido', 'OPS', ARRAY['clientes:view', 'proyectos:view', 'tareas:*', 'contenidos:*', 'horas:own', 'equipo:view', 'ia:manage', 'conexiones:manage']
  FROM public.tenant t
 WHERE NOT EXISTS (SELECT 1 FROM public.role r WHERE r.tenant_id = t.id AND (r.preset = 'OPS' OR lower(r.name) = lower('Operaciones y contenido')));

-- Alta de agencia con el rol nuevo (mismo cuerpo que 20261117000100_onboarding.sql; cambian los permisos de los presets).
CREATE OR REPLACE FUNCTION public.create_agency(p_name text, p_member_name text, p_profile jsonb DEFAULT NULL) RETURNS uuid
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
        (v_tenant, 'Especialista', 'SPECIALIST', ARRAY['clientes:view', 'proyectos:view', 'proyectos:fees', 'tareas:view', 'contenidos:*', 'horas:own', 'equipo:view']),
        (v_tenant, 'Administración y finanzas', 'FINANCE', ARRAY['crm:view', 'clientes:view', 'proyectos:view', 'proyectos:fees', 'horas:view_all', 'gastos:*', 'facturacion:*', 'finanzas:view', 'equipo:view']),
        (v_tenant, 'Solo lectura', 'VIEWER', ARRAY['crm:view', 'clientes:view', 'proyectos:view', 'proyectos:fees', 'tareas:view', 'contenidos:view', 'equipo:view']),
        (v_tenant, 'Operaciones y contenido', 'OPS', ARRAY['clientes:view', 'proyectos:view', 'tareas:*', 'contenidos:*', 'horas:own', 'equipo:view', 'ia:manage', 'conexiones:manage']);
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

-- ============================================================================================================ montos de los proyectos
REVOKE SELECT ON public.project FROM authenticated;
DO $$
DECLARE v_cols text;
BEGIN
    SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO v_cols
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'project' AND column_name NOT IN ('fee_cents', 'hourly_rate_cents');
    EXECUTE format('GRANT SELECT (%s) ON public.project TO authenticated', v_cols);
END $$;

DROP POLICY module_read ON public.project_fee;
CREATE POLICY module_read ON public.project_fee FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('proyectos:fees')));

-- Fee, precio y tarifa por hora de los proyectos de la agencia (todos o los de p_ids). Pide proyectos:fees.
CREATE FUNCTION public.project_money(p_ids uuid[] DEFAULT NULL) RETURNS TABLE (id uuid, fee_cents bigint, hourly_rate_cents bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('proyectos:fees', 'No tenés permiso para ver los fees de los proyectos.');
BEGIN
    RETURN QUERY SELECT p.id, p.fee_cents, p.hourly_rate_cents FROM public.project p
                  WHERE p.tenant_id = v_tenant AND (p_ids IS NULL OR p.id = ANY (p_ids)) ORDER BY p.id;
END $$;

-- La fila de un proyecto de la agencia para las funciones que corren con los permisos de quien llama (que ya no leen las columnas de
-- montos): NULL si no ve proyectos; fee_cents y hourly_rate_cents en NULL si no tiene proyectos:fees.
CREATE FUNCTION private.project_row(p_id uuid) RETURNS public.project
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v public.project;
BEGIN
    IF NOT (private.has_perm('proyectos:view') OR private.has_perm('proyectos:manage')) THEN RETURN NULL; END IF;
    SELECT * INTO v FROM public.project p WHERE p.id = p_id AND p.tenant_id = private.current_tenant();
    IF v.id IS NOT NULL AND NOT private.has_perm('proyectos:fees') THEN v.fee_cents := NULL; v.hourly_rate_cents := NULL; END IF;
    RETURN v;
END $$;

-- El fee vigente de un proyecto de la agencia, o NULL sin proyectos:fees.
CREATE FUNCTION private.project_fee_cents(p_id uuid) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT p.fee_cents FROM public.project p WHERE p.id = p_id AND p.tenant_id = private.current_tenant() AND private.has_perm('proyectos:fees')
$$;

CREATE OR REPLACE FUNCTION public.retainer_periods(p_project_id uuid, p_from date, p_to date) RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('proyectos:view', 'No tenés permiso para ver proyectos.');
    v_p public.project; v_fees boolean := private.has_perm('proyectos:fees'); v_cfg jsonb; v_today date; v_per date;
BEGIN
    SELECT * INTO v_p FROM public.project WHERE id = p_project_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.kind <> 'retainer' THEN RAISE EXCEPTION 'Solo los retainers tienen períodos.' USING ERRCODE = '23514'; END IF;
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN RAISE EXCEPTION 'Elegí un rango de meses válido.' USING ERRCODE = '22023'; END IF;
    IF private.period_of(p_to) > private.add_months(private.period_of(p_from), 60) THEN RAISE EXCEPTION 'El rango puede tener hasta 60 meses.' USING ERRCODE = '22023'; END IF;
    v_cfg := '{"burn_warn_pct":80,"burn_crit_pct":100}'::jsonb || coalesce((private.settings_of(v_tenant)).alert_config, '{}'::jsonb);
    v_today := private.tenant_today(v_tenant);
    v_per := private.period_of(p_from);
    WHILE v_per <= private.period_of(p_to) LOOP
        RETURN NEXT private.retainer_period(v_p, v_per, v_today, (v_cfg ->> 'burn_warn_pct')::numeric, (v_cfg ->> 'burn_crit_pct')::numeric)
                    || jsonb_build_object('project_id', v_p.id, 'runs', private.runs_in(v_p.start_on, v_p.end_on, v_per),
                                          'invoice_id', private.billed_invoice(v_p.id, v_per))
                    || CASE WHEN v_fees THEN '{}'::jsonb ELSE jsonb_build_object('fee_cents', NULL) END;
        v_per := private.add_months(v_per, 1);
    END LOOP;
END $$;

CREATE OR REPLACE FUNCTION assistant.t_get_client_overview(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    v_q text := btrim(a ->> 'client'); v_like text; v_c public.client; v_n int; v_today date := assistant.today(); v_month date := private.period_of(assistant.today());
    v_restricted text[] := '{}'; v_money boolean := private.has_perm('proyectos:fees'); v_projects jsonb; v_fees jsonb; v_recv jsonb; v_content int; v_last jsonb; v_owner text;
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
                       'fee_cents', CASE WHEN p.kind = 'retainer' AND v_money THEN private.project_fee_cents(p.id) END,
                       'month_used', r ->> 'used', 'month_available', r ->> 'available', 'burn_pct', round((r ->> 'burn_pct')::numeric, 1), 'pace', r ->> 'pace') AS j
              FROM public.project p
              LEFT JOIN LATERAL (SELECT x FROM public.retainer_periods(p.id, v_month, v_month) x WHERE p.kind = 'retainer' AND p.status = 'active' AND private.runs_in(p.start_on, p.end_on, v_month) LIMIT 1) rp(r) ON true
             WHERE p.client_id = v_c.id AND p.archived_at IS NULL) z;
        IF v_money THEN
            SELECT coalesce(jsonb_agg(jsonb_build_object('currency', f.currency, 'cents', f.s) ORDER BY f.currency), '[]'::jsonb) INTO v_fees
              FROM (SELECT currency, sum(private.project_fee_cents(id))::bigint AS s FROM public.project WHERE client_id = v_c.id AND kind = 'retainer' AND status = 'active' AND archived_at IS NULL GROUP BY currency) f;
        ELSE v_restricted := array_append(v_restricted, 'montos'::text); END IF;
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

CREATE OR REPLACE FUNCTION assistant.t_create_project(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_id uuid; v_cid uuid; v_cur text; v_p public.project; v_kind text := a ->> 'kind';
BEGIN
    IF NOT private.has_perm('proyectos:manage') THEN PERFORM assistant.forbid('crear proyectos'); END IF;
    v_cid := assistant.resolve_client(a ->> 'client');
    SELECT currency INTO v_cur FROM public.client WHERE id = v_cid;
    INSERT INTO public.project (client_id, name, kind, currency, fee_cents, pricing, hourly_rate_cents, hours_budget_minutes, rollover, rollover_cap_minutes, start_on, end_on, owner_id)
    VALUES (v_cid, btrim(a ->> 'name'), v_kind, upper(coalesce(a ->> 'currency', v_cur)), coalesce((a ->> 'fee_cents')::bigint, 0),
            CASE WHEN v_kind = 'retainer' THEN 'fixed' ELSE coalesce(a ->> 'pricing', 'fixed') END, (a ->> 'hourly_rate_cents')::bigint, (a ->> 'hours_budget_minutes')::int,
            coalesce(a ->> 'rollover', 'none'), (a ->> 'rollover_cap_minutes')::int, coalesce((a ->> 'start_on')::date, assistant.today()), (a ->> 'end_on')::date,
            assistant.resolve_member(a ->> 'owner'))
    RETURNING id INTO v_id;
    v_p := private.project_row(v_id);
    RETURN jsonb_build_object('created', true, 'project', jsonb_build_object('id', v_p.id, 'name', assistant.clip(v_p.name), 'client_id', v_p.client_id, 'kind', v_p.kind,
        'currency', v_p.currency, 'fee_cents', v_p.fee_cents, 'hours_budget_minutes', v_p.hours_budget_minutes, 'start_on', v_p.start_on, 'end_on', v_p.end_on));
END $$;

CREATE OR REPLACE FUNCTION assistant.t_list_deliverables(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_month date := assistant.arg_month(a); v_today date := assistant.today(); v_cid uuid; v_pid uuid; v_rows jsonb;
BEGIN
    IF NOT private.has_perm('proyectos:view') THEN PERFORM assistant.forbid('ver los proyectos'); END IF;
    IF nullif(btrim(a ->> 'client'), '') IS NOT NULL THEN v_cid := assistant.resolve_client(a ->> 'client'); END IF;
    IF nullif(btrim(a ->> 'project'), '') IS NOT NULL THEN v_pid := assistant.resolve_project(a ->> 'project', v_cid); END IF;
    SELECT coalesce(jsonb_agg(z.j ORDER BY z.rk, z.pct, z.pname), '[]'::jsonb) INTO v_rows FROM (
        SELECT jsonb_build_object('project_id', p.id, 'project', assistant.clip(p.name), 'client', assistant.clip(c.name), 'kind', p.kind, 'month', v_month,
                   'planned', (x.d ->> 'planned')::bigint, 'done', (x.d ->> 'done')::bigint, 'pct', round((x.d ->> 'pct')::numeric, 1),
                   'elapsed_pct', round((x.d ->> 'elapsed_pct')::numeric, 1), 'pace', x.d ->> 'pace',
                   'items', (SELECT coalesce(jsonb_agg(jsonb_build_object('deliverable_id', pd.id, 'name', assistant.clip(pd.name), 'quantity', pd.quantity,
                                 'done', (SELECT coalesce(sum(l.done), 0) FROM public.deliverable_log l
                                           WHERE l.deliverable_id = pd.id AND CASE WHEN p.kind = 'retainer' THEN l.period = v_month ELSE l.period <= v_month END))
                                 ORDER BY pd.position, pd.name, pd.id), '[]'::jsonb)
                               FROM public.project_deliverable pd WHERE pd.project_id = p.id)) AS j,
               CASE x.d ->> 'pace' WHEN 'behind' THEN 0 WHEN 'ok' THEN 1 ELSE 2 END AS rk, (x.d ->> 'pct')::numeric AS pct, p.name AS pname
          FROM public.project p LEFT JOIN public.client c ON c.id = p.client_id
          CROSS JOIN LATERAL (SELECT private.deliverable_progress(private.project_row(p.id), v_month, v_today) AS d) x
         WHERE p.status = 'active' AND p.archived_at IS NULL AND NOT coalesce(c.is_internal, false)
           AND (v_pid IS NULL OR p.id = v_pid) AND (v_cid IS NULL OR p.client_id = v_cid)
           AND (p.kind <> 'retainer' OR private.runs_in(p.start_on, p.end_on, v_month))
           AND (x.d ->> 'planned')::bigint > 0
           AND (NOT coalesce((a ->> 'only_behind')::boolean, false) OR x.d ->> 'pace' = 'behind')) z;
    RETURN jsonb_build_object('month', v_month, 'projects', (SELECT coalesce(jsonb_agg(e ORDER BY o), '[]'::jsonb) FROM (SELECT e, o FROM jsonb_array_elements(v_rows) WITH ORDINALITY q(e, o) ORDER BY o LIMIT assistant.arg_limit(a)) s));
END $$;

CREATE OR REPLACE FUNCTION public.apply_fee_adjustment(p_project_id uuid, p_effective_on date, p_fee_cents bigint, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('proyectos:manage', 'No tenés permiso para ajustar fees.');
    v_p public.project; v_eff date := private.period_of(p_effective_on);
BEGIN
    PERFORM 1 FROM public.project WHERE id = p_project_id AND tenant_id = v_tenant FOR UPDATE;
    v_p := private.project_row(p_project_id);
    IF v_p.id IS NULL THEN RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.kind <> 'retainer' THEN RAISE EXCEPTION 'Solo los retainers tienen fee mensual.' USING ERRCODE = '23514'; END IF;
    IF v_eff IS NULL THEN RAISE EXCEPTION 'Elegí desde qué mes vale el fee nuevo.' USING ERRCODE = '22023'; END IF;
    IF p_fee_cents IS NULL OR p_fee_cents < 0 THEN RAISE EXCEPTION 'El fee tiene que ser un importe de 0 o más.' USING ERRCODE = '22023'; END IF;
    IF v_eff < private.period_of(v_p.start_on) THEN RAISE EXCEPTION 'El ajuste no puede ser anterior al inicio del retainer.' USING ERRCODE = '23514'; END IF;
    INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason)
    VALUES (v_tenant, v_p.id, v_eff, p_fee_cents, coalesce(nullif(btrim(p_reason), ''), 'ajuste'))
    ON CONFLICT (project_id, effective_on) DO UPDATE SET fee_cents = EXCLUDED.fee_cents, reason = EXCLUDED.reason;
    UPDATE public.project
       SET fee_cents = private.fee_for(v_p.id, private.period_of(private.tenant_today(v_tenant))),
           next_adjust_on = CASE WHEN v_p.adjust_every_months IS NOT NULL THEN private.add_months(v_eff, v_p.adjust_every_months) ELSE v_p.next_adjust_on END
     WHERE id = v_p.id;
END $$;

CREATE OR REPLACE FUNCTION public.invoice_from_period(p_project_id uuid, p_period date, p_include_expenses boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('facturacion:manage', 'No tenés permiso para crear facturas.');
    v_p public.project; v_c public.client; v_set public.tenant_settings; v_period date := private.period_of(p_period);
    v_other record; v_inv uuid; v_fee bigint; v_tax numeric; v_type text;
BEGIN
    IF p_period IS NULL THEN RAISE EXCEPTION 'Elegí el mes a facturar.' USING ERRCODE = '22023'; END IF;
    v_p := private.project_row(p_project_id);
    IF v_p.id IS NULL THEN RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.kind <> 'retainer' THEN RAISE EXCEPTION 'Solo los retainers se facturan por mes.' USING ERRCODE = '23514'; END IF;
    SELECT * INTO v_c FROM public.client WHERE id = v_p.client_id;
    IF v_c.is_internal THEN RAISE EXCEPTION 'El cliente interno no se factura.' USING ERRCODE = '23514'; END IF;
    IF NOT private.runs_in(v_p.start_on, v_p.end_on, v_period) THEN
        RAISE EXCEPTION 'El retainer «%» no corre en % %.', v_p.name, private.month_name(v_period), extract(year FROM v_period)::int USING ERRCODE = '23514';
    END IF;
    SELECT i.id, i.number INTO v_other FROM public.invoice i WHERE i.id = private.billed_invoice(v_p.id, v_period);
    IF private.billed_invoice(v_p.id, v_period) IS NOT NULL THEN
        RAISE EXCEPTION 'El fee de % % de «%» ya está %.', private.month_name(v_period), extract(year FROM v_period)::int, v_p.name,
            CASE WHEN v_other.number IS NULL THEN 'en un borrador de factura' ELSE 'facturado (factura N° ' || v_other.number || ')' END
            USING ERRCODE = '23505';
    END IF;
    v_set := private.settings_of(v_tenant);
    -- Tipo de comprobante e IVA según la condición fiscal de la agencia y del cliente.
    v_type := CASE WHEN v_set.tax_condition = 'RI' THEN CASE v_c.tax_condition WHEN 'RI' THEN 'A' WHEN 'EXTERIOR' THEN 'E' ELSE 'B' END
                   WHEN v_set.tax_condition IN ('MONO', 'EXENTO') THEN CASE WHEN v_c.tax_condition = 'EXTERIOR' THEN 'E' ELSE 'C' END
                   ELSE 'none' END;
    v_tax := CASE WHEN v_type IN ('A', 'B') THEN 21 ELSE 0 END;
    v_fee := private.fee_for(v_p.id, v_period);
    INSERT INTO public.invoice (tenant_id, client_id, currency, tax_pct, fiscal_type)
    VALUES (v_tenant, v_p.client_id, v_p.currency, v_tax, v_type) RETURNING id INTO v_inv;
    INSERT INTO public.invoice_line (tenant_id, invoice_id, description, quantity, unit_cents, project_id, period, kind)
    VALUES (v_tenant, v_inv, 'Fee de ' || private.month_name(v_period) || ' ' || extract(year FROM v_period)::int || ' · ' || v_p.name, 1, v_fee, v_p.id, v_period, 'fee');
    IF coalesce(p_include_expenses, false) THEN
        INSERT INTO public.invoice_line (tenant_id, invoice_id, description, quantity, unit_cents, project_id, expense_id, kind)
        SELECT v_tenant, v_inv, left(x.description || coalesce(' (' || x.supplier || ')', ''), 300), 1, x.amount_cents, x.project_id, x.id, 'expense'
          FROM public.expense x
         WHERE x.tenant_id = v_tenant AND x.client_id = v_p.client_id AND x.rebillable AND x.invoice_id IS NULL AND x.currency = v_p.currency
         ORDER BY x.date, x.created_at;
    END IF;
    RETURN v_inv;
END $$;

-- Tarifa de venta de las personas: solo para quien ve finanzas o administra el equipo (el resto la recibe en NULL).
CREATE OR REPLACE VIEW public.member_public WITH (security_barrier = true) AS
    SELECT m.id, m.tenant_id, m.auth_user_id, m.name, m.email, m.role_id, m.grants, m.denies, m.title,
           CASE WHEN private.has_perm('finanzas:view') OR private.has_perm('equipo:manage') THEN m.bill_rate_cents END AS bill_rate_cents, m.rate_currency,
           m.weekly_capacity_minutes, m.active, m.is_owner, m.created_at, m.kind, m.ai_owner_id
      FROM public.member m
     WHERE m.tenant_id = private.current_tenant();

-- ============================================================================================================ conexiones
DO $$
DECLARE tab text;
BEGIN
    FOREACH tab IN ARRAY ARRAY['connection', 'connection_account'] LOOP
        EXECUTE format('DROP POLICY IF EXISTS admin_all ON public.%I', tab);
        EXECUTE format('CREATE POLICY admin_all ON public.%I FOR ALL TO authenticated
                          USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm(''conexiones:manage'')) OR (SELECT private.has_perm(''agencia:manage''))))
                          WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm(''conexiones:manage'')) OR (SELECT private.has_perm(''agencia:manage''))))', tab);
    END LOOP;
END $$;

-- ============================================================================================================ IA del equipo
-- ¿Esa persona puede administrar una IA de ese rol? equipo:manage, o ia:manage si el rol no tiene permisos que ella no tenga.
CREATE FUNCTION private.ai_can_manage(p_member uuid, p_role uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT 'equipo:manage' = ANY (private.member_perms(p_member))
        OR ('ia:manage' = ANY (private.member_perms(p_member))
            AND EXISTS (SELECT 1 FROM public.role r JOIN public.member m ON m.id = p_member AND m.tenant_id = r.tenant_id
                         WHERE r.id = p_role AND private.effective_perms(r.perms, '{}', '{}') <@ private.member_perms(p_member)))
$$;

CREATE OR REPLACE FUNCTION private.ai_agent_admin(p_agent public.member) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT p_agent.id IS NOT NULL AND (private.ai_can_manage(private.current_member(), p_agent.role_id) OR p_agent.ai_owner_id = private.current_member())
$$;

CREATE OR REPLACE FUNCTION public.create_ai_agent(p_name text, p_owner uuid, p_role uuid, p_title text DEFAULT 'Agente de IA') RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_name text := btrim(coalesce(p_name, '')); v_m public.member; v_id uuid := gen_random_uuid();
BEGIN
    IF NOT (private.has_perm('equipo:manage') OR private.has_perm('ia:manage')) THEN
        RAISE EXCEPTION 'Solo quien administra el equipo o las IA puede crear agentes de IA.' USING ERRCODE = '42501';
    END IF;
    IF length(v_name) NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'El nombre del agente necesita entre 2 y 100 caracteres.' USING ERRCODE = '22023'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.member o WHERE o.id = p_owner AND o.tenant_id = v_tenant AND o.kind = 'human' AND o.active) THEN
        RAISE EXCEPTION 'Elegí de quién es el agente (una persona activa del equipo).' USING ERRCODE = '22023';
    END IF;
    IF NOT private.ai_agent_role_ok(p_role) THEN
        RAISE EXCEPTION 'Elegí un rol para el agente (no puede ser el de dueño: un agente no tiene todos los permisos).' USING ERRCODE = '22023';
    END IF;
    IF NOT private.ai_can_manage(private.current_member(), p_role) THEN
        RAISE EXCEPTION 'Ese rol tiene permisos que vos no tenés: elegí uno con tus permisos o menos.' USING ERRCODE = '42501';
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

CREATE OR REPLACE FUNCTION public.update_ai_agent(p_agent uuid, p_name text DEFAULT NULL, p_role uuid DEFAULT NULL, p_owner uuid DEFAULT NULL, p_active boolean DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_a public.member := private.ai_agent(p_agent); v_name text := nullif(btrim(coalesce(p_name, '')), '');
BEGIN
    IF v_a.id IS NULL THEN RAISE EXCEPTION 'No existe ese agente.' USING ERRCODE = 'P0002'; END IF;
    IF NOT private.ai_can_manage(private.current_member(), v_a.role_id) THEN
        RAISE EXCEPTION 'Solo quien administra el equipo o las IA puede editar agentes de IA (y solo los de un rol con tus permisos o menos).' USING ERRCODE = '42501';
    END IF;
    IF v_name IS NOT NULL AND length(v_name) NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'El nombre del agente necesita entre 2 y 100 caracteres.' USING ERRCODE = '22023'; END IF;
    IF v_name IS NOT NULL AND EXISTS (SELECT 1 FROM public.member x WHERE x.tenant_id = v_a.tenant_id AND x.id <> v_a.id AND lower(x.name) = lower(v_name)) THEN
        RAISE EXCEPTION 'Ya hay alguien del equipo con ese nombre.' USING ERRCODE = '23505';
    END IF;
    IF p_role IS NOT NULL AND NOT private.ai_agent_role_ok(p_role) THEN
        RAISE EXCEPTION 'Elegí un rol para el agente (no puede ser el de dueño: un agente no tiene todos los permisos).' USING ERRCODE = '22023';
    END IF;
    IF p_role IS NOT NULL AND NOT private.ai_can_manage(private.current_member(), p_role) THEN
        RAISE EXCEPTION 'Ese rol tiene permisos que vos no tenés: elegí uno con tus permisos o menos.' USING ERRCODE = '42501';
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

CREATE OR REPLACE FUNCTION public.ai_agent_service(p_action text, p_tenant uuid, p_args jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_a public.member; v_caller uuid := (p_args ->> 'caller_id')::uuid; v_url text := btrim(coalesce(p_args ->> 'url', ''));
BEGIN
    SELECT * INTO v_a FROM public.member m WHERE m.id = (p_args ->> 'agent_id')::uuid AND m.tenant_id = p_tenant AND m.kind = 'ai';
    IF v_a.id IS NULL THEN RAISE EXCEPTION 'No existe ese agente.' USING ERRCODE = 'P0002'; END IF;
    IF NOT (coalesce((p_args ->> 'can_manage')::boolean, false) OR v_a.ai_owner_id = v_caller OR private.ai_can_manage(v_caller, v_a.role_id)) THEN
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

CREATE OR REPLACE FUNCTION public.current_alerts() RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_out jsonb[] := '{}';
    r record;
BEGIN
    -- una IA dejó en revisión una tarea que le di yo
    FOR r IN SELECT t.id, t.title, a.name AS agent, x.id AS run_id, x.note
               FROM public.task t JOIN public.member a ON a.id = t.assigned_to AND a.kind = 'ai'
               JOIN LATERAL (SELECT q.* FROM public.task_ai_run q WHERE q.task_id = t.id ORDER BY q.requested_at DESC, q.id DESC LIMIT 1) x ON true
              WHERE t.tenant_id = v_tenant AND t.status = 'review' AND x.requested_by = v_me
              ORDER BY t.id LOOP
        v_out := v_out || jsonb_build_object('event_key', 'task_ai_review:' || r.id || ':' || r.run_id, 'rule', 'task_ai_review', 'severity', 'warning',
            'title', r.agent || ' terminó «' || r.title || '»: revisala', 'detail', coalesce(nullif(private.alert_snippet(r.note), ''), 'Aprobala o pedile cambios desde la tarea.'),
            'entity_type', 'task', 'entity_id', r.id);
    END LOOP;
    -- los avisos a una IA que administro vienen fallando
    FOR r IN SELECT a.id, a.name, max(e.last_status_code) AS code, max(e.last_error) AS err, count(*)::int AS n
               FROM private.webhook_event e JOIN public.member a ON a.id = e.agent_id AND a.kind = 'ai'
              WHERE e.tenant_id = v_tenant AND e.created_at >= now() - interval '24 hours' AND e.event_type <> 'agent.test'
                AND ((e.status = 'queued' AND e.last_status_code IN (401, 403)) OR e.status = 'dead')
                AND (private.ai_can_manage(v_me, a.role_id) OR a.ai_owner_id = v_me)
              GROUP BY a.id, a.name ORDER BY a.name LOOP
        v_out := v_out || jsonb_build_object('event_key', 'ai_notice_failing:' || r.id || ':' || to_char(now(), 'YYYYMMDD'), 'rule', 'ai_notice_failing', 'severity', 'critical',
            'title', 'No le llegan los avisos a ' || r.name,
            'detail', coalesce(r.err, 'Sin respuesta') || ' · ' || r.n || CASE WHEN r.n = 1 THEN ' aviso' ELSE ' avisos' END || '. Revisá su rutina en Equipo (Probar avisos).',
            'entity_type', 'member', 'entity_id', r.id);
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

-- ============================================================================================================ permisos de funciones
REVOKE ALL ON FUNCTION public.project_money(uuid[]), private.project_row(uuid), private.project_fee_cents(uuid), private.ai_can_manage(uuid, uuid) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.project_money(uuid[]), private.project_row(uuid), private.project_fee_cents(uuid), private.ai_can_manage(uuid, uuid) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.project_money(uuid[]), private.project_row(uuid), private.project_fee_cents(uuid), private.ai_can_manage(uuid, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
