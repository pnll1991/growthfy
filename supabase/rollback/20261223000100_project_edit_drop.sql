-- Vuelta atrás de 20261223000100_project_edit.sql: editar un proyecto y marcar entregables vuelve a pedir proyectos:manage (o ser
-- responsable, para marcar); se quita proyectos:edit de roles, excepciones y catálogo; vuelven effective_perms, create_agency,
-- set_deliverable_done, la RLS de UPDATE de project y el catálogo del MCP anteriores. Lo que ya se editó o marcó queda. Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regprocedure('assistant.catalog_write_pre_project_edit()') IS NOT NULL THEN
        DROP FUNCTION assistant.catalog_write();
        ALTER FUNCTION assistant.catalog_write_pre_project_edit() RENAME TO catalog_write;
    END IF;
    IF to_regclass('public.project') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS y_project_edit_scope ON public.project;
    END IF;
    DROP FUNCTION IF EXISTS private.project_edit_scope();
    DROP FUNCTION IF EXISTS private.project_edit_columns();
    IF to_regclass('public.rbac_permission') IS NULL THEN RETURN; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.rbac_permission WHERE code = 'proyectos:edit') THEN RETURN; END IF;

    UPDATE public.role SET perms = array_remove(perms, 'proyectos:edit') WHERE 'proyectos:edit' = ANY (perms);
    UPDATE public.member SET grants = array_remove(grants, 'proyectos:edit'), denies = array_remove(denies, 'proyectos:edit')
     WHERE 'proyectos:edit' = ANY (grants) OR 'proyectos:edit' = ANY (denies);
    DELETE FROM public.rbac_permission WHERE code = 'proyectos:edit';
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

    EXECUTE $f$
CREATE OR REPLACE FUNCTION private.effective_perms(p_role text[], p_grants text[], p_denies text[]) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(array_agg(c.code ORDER BY c.sort), '{}') FROM public.rbac_permission c
     WHERE NOT private.covers(p_denies, c.code)
       AND (private.covers(coalesce(p_role, '{}') || coalesce(p_grants, '{}'), c.code)
            OR EXISTS (SELECT 1 FROM (VALUES ('horas:own', 'horas:view_all'), ('proyectos:fees', 'proyectos:manage')) AS i(code, via)
                        WHERE i.code = c.code AND private.covers(coalesce(p_role, '{}') || coalesce(p_grants, '{}'), i.via)
                          AND NOT private.covers(p_denies, i.via)))
$$;
$f$;

    IF to_regclass('public.project') IS NOT NULL THEN
        DROP POLICY IF EXISTS module_update ON public.project;
        CREATE POLICY module_update ON public.project FOR UPDATE TO authenticated
            USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('proyectos:manage')))
            WITH CHECK (tenant_id = (SELECT private.current_tenant()));
    END IF;

    IF to_regprocedure('public.set_deliverable_done(uuid, date, integer)') IS NOT NULL THEN
        EXECUTE $f$
CREATE OR REPLACE FUNCTION public.set_deliverable_done(p_deliverable_id uuid, p_period date, p_done integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require();
    v_me uuid := private.current_member();
    v_owner uuid; v_co uuid; v_found boolean; v_period date;
BEGIN
    SELECT true, pr.owner_id, pr.co_owner_id INTO v_found, v_owner, v_co
      FROM public.project_deliverable d JOIN public.project pr ON pr.id = d.project_id
     WHERE d.id = p_deliverable_id AND d.tenant_id = v_tenant;
    IF v_found IS NOT TRUE THEN RAISE EXCEPTION 'El entregable no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF NOT (private.has_perm('proyectos:manage') OR v_owner IS NOT DISTINCT FROM v_me OR (v_co IS NOT NULL AND v_co = v_me)) THEN
        RAISE EXCEPTION 'No tenés permiso para marcar entregables de este proyecto.' USING ERRCODE = '42501';
    END IF;
    IF p_period IS NULL THEN RAISE EXCEPTION 'Elegí el mes.' USING ERRCODE = '23514'; END IF;
    IF p_done IS NULL OR p_done < 0 OR p_done > 99999 THEN RAISE EXCEPTION 'La cantidad entregada tiene que ser un número entre 0 y 99.999.' USING ERRCODE = '23514'; END IF;
    v_period := private.period_of(p_period);
    IF p_done = 0 THEN
        DELETE FROM public.deliverable_log WHERE deliverable_id = p_deliverable_id AND period = v_period;
        RETURN 0;
    END IF;
    INSERT INTO public.deliverable_log (tenant_id, deliverable_id, period, done, updated_by)
         VALUES (v_tenant, p_deliverable_id, v_period, p_done, v_me)
    ON CONFLICT (deliverable_id, period) DO UPDATE SET done = EXCLUDED.done, updated_by = EXCLUDED.updated_by, updated_at = now();
    RETURN p_done;
END $$;
$f$;
    END IF;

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
$f$;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
