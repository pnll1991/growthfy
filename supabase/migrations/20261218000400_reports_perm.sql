-- Growthfy · Reportes con permiso propio (docs/DATA-MODEL.md → «Acceso sin montos»). Hasta ahora Reportes (y los KPIs de marketing de los clientes:
-- inversión publicitaria, CPC, CPL, ROAS) se abrían con clientes:view, así que el rol «Operaciones y contenido» los veía.
--   * Permiso nuevo reportes:view. Los roles y las excepciones que veían clientes lo reciben (nadie pierde lo que veía), salvo los de preset OPS.
--   * kpi_snapshot se lee con reportes:view (antes clientes:view); cargar y borrar sigue pidiendo clientes:manage.
--   * Los roles de fábrica nuevos: ACCOUNT, SPECIALIST, FINANCE y VIEWER con reportes:view; OPS sin él.
-- Vuelta atrás: rollback/20261218000400_reports_perm_drop.sql.

BEGIN;

UPDATE public.rbac_permission SET sort = sort + 1000;
INSERT INTO public.rbac_permission (code, module, label, sort) VALUES
    ('crm:view', 'crm', 'Ver oportunidades comerciales y propuestas', 1),
    ('crm:manage', 'crm', 'Gestionar oportunidades, crear y enviar propuestas', 2),
    ('clientes:view', 'clientes', 'Ver clientes, contactos y accesos', 3),
    ('clientes:manage', 'clientes', 'Crear y editar clientes, contactos, accesos y onboarding', 4),
    ('reportes:view', 'reportes', 'Ver Reportes: KPIs de marketing de los clientes (inversión, leads, ROAS)', 5),
    ('proyectos:view', 'proyectos', 'Ver proyectos y retainers', 6),
    ('proyectos:manage', 'proyectos', 'Crear y editar proyectos, fees y ajustes', 7),
    ('proyectos:fees', 'proyectos', 'Ver fees, precios y ajustes de los proyectos', 8),
    ('tareas:view', 'tareas', 'Ver todas las tareas', 9),
    ('tareas:manage', 'tareas', 'Crear, asignar y editar cualquier tarea', 10),
    ('contenidos:view', 'contenidos', 'Ver el calendario de contenidos', 11),
    ('contenidos:manage', 'contenidos', 'Crear y editar contenidos y pedir aprobación al cliente', 12),
    ('horas:own', 'horas', 'Cargar y editar sus propias horas', 13),
    ('horas:view_all', 'horas', 'Ver las horas de todo el equipo', 14),
    ('horas:manage_all', 'horas', 'Editar y borrar horas de cualquier persona', 15),
    ('gastos:view', 'gastos', 'Ver gastos', 16),
    ('gastos:manage', 'gastos', 'Cargar, editar y borrar gastos', 17),
    ('facturacion:view', 'facturacion', 'Ver facturas y cobros', 18),
    ('facturacion:manage', 'facturacion', 'Emitir facturas, anularlas y registrar cobros', 19),
    ('finanzas:view', 'finanzas', 'Ver MRR, márgenes, costos por hora y rentabilidad', 20),
    ('capacidad:manage', 'capacidad', 'Planificar horas del equipo por semana', 21),
    ('equipo:view', 'equipo', 'Ver el equipo y su capacidad', 22),
    ('equipo:manage', 'equipo', 'Invitar personas, asignar roles, permisos, costos y tarifas', 23),
    ('ia:manage', 'ia', 'Sumar y configurar las IA del equipo (token, avisos y rol)', 24),
    ('conexiones:manage', 'conexiones', 'Conectar herramientas: servidores MCP, Google Ads, GA4, Meta y Search Console', 25),
    ('agencia:manage', 'agencia', 'Configurar la agencia (datos fiscales, moneda, alertas, módulos)', 26)
ON CONFLICT (code) DO UPDATE SET module = EXCLUDED.module, label = EXCLUDED.label, sort = EXCLUDED.sort;

UPDATE public.role r SET perms = r.perms || ARRAY['reportes:view']
 WHERE private.covers(r.perms, 'clientes:view') AND NOT private.covers(r.perms, 'reportes:view') AND r.preset IS DISTINCT FROM 'OPS';
UPDATE public.member m SET grants = m.grants || ARRAY['reportes:view']
 WHERE private.covers(m.grants, 'clientes:view') AND NOT private.covers(m.grants, 'reportes:view')
   AND NOT private.covers((SELECT r.perms FROM public.role r WHERE r.id = m.role_id), 'reportes:view');

DROP POLICY module_read ON public.kpi_snapshot;
CREATE POLICY module_read ON public.kpi_snapshot FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('reportes:view')));

-- Alta de agencia (mismo cuerpo que 20261218000100_no_money.sql; los presets suman reportes:view, menos OPS).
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
        (v_tenant, 'Account manager', 'ACCOUNT', ARRAY['crm:*', 'clientes:*', 'reportes:view', 'proyectos:*', 'tareas:*', 'contenidos:*', 'horas:view_all', 'capacidad:manage', 'gastos:view', 'facturacion:view', 'equipo:view']),
        (v_tenant, 'Especialista', 'SPECIALIST', ARRAY['clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'tareas:view', 'contenidos:*', 'horas:own', 'equipo:view']),
        (v_tenant, 'Administración y finanzas', 'FINANCE', ARRAY['crm:view', 'clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'horas:view_all', 'gastos:*', 'facturacion:*', 'finanzas:view', 'equipo:view']),
        (v_tenant, 'Solo lectura', 'VIEWER', ARRAY['crm:view', 'clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'tareas:view', 'contenidos:view', 'equipo:view']),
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

NOTIFY pgrst, 'reload schema';

COMMIT;
