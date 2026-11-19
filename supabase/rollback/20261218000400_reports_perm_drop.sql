-- Vuelta atrás de 20261218000400_reports_perm.sql: Reportes y los KPIs vuelven a abrirse con clientes:view; se quita reportes:view de roles, excepciones y catálogo.
-- Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regclass('public.rbac_permission') IS NULL THEN RETURN; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.rbac_permission WHERE code = 'reportes:view') THEN RETURN; END IF;
    UPDATE public.role SET perms = array_remove(array_remove(perms, 'reportes:view'), 'reportes:*') WHERE perms && ARRAY['reportes:view', 'reportes:*'];
    UPDATE public.member SET grants = array_remove(array_remove(grants, 'reportes:view'), 'reportes:*'), denies = array_remove(array_remove(denies, 'reportes:view'), 'reportes:*')
     WHERE grants && ARRAY['reportes:view', 'reportes:*'] OR denies && ARRAY['reportes:view', 'reportes:*'];
    DELETE FROM public.rbac_permission WHERE code = 'reportes:view';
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
    DROP POLICY IF EXISTS module_read ON public.kpi_snapshot;
    CREATE POLICY module_read ON public.kpi_snapshot FOR SELECT TO authenticated
        USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('clientes:view')));
    EXECUTE $f$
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
$f$;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
