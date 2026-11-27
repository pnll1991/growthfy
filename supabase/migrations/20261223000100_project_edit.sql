-- Growthfy · editar proyectos sin montos (docs/DATA-MODEL.md → «Editar proyectos sin montos»).
-- Pedido: que el rol «Operaciones y contenido» pueda editar los proyectos —sobre todo ir marcando los entregables del mes— sin ver ni tocar
-- nada de plata. Hasta acá editar un proyecto pedía proyectos:manage, que incluye proyectos:fees (ver fees): no se le podía dar a ese rol.
--   * Permiso nuevo proyectos:edit «Editar proyectos sin montos». proyectos:manage lo incluye (como incluye proyectos:fees), salvo que se le
--     niegue. Con él:
--       - se marcan los entregables del mes (set_deliverable_done: proyectos:edit, proyectos:manage o ser uno de los responsables);
--       - se editan los datos no económicos del proyecto: nombre, responsables (principal y segundo), fechas de inicio y fin y estado
--         (activo, en pausa, terminado, cancelado). La RLS de UPDATE de project acepta proyectos:manage o proyectos:edit y el disparador
--         y_project_edit_scope rechaza, sin proyectos:manage, cualquier cambio a otra columna (fee, moneda, precio, tarifa, horas incluidas,
--         rollover, ajuste, cliente, tipo, archivo). Se compara la fila entera menos las columnas permitidas: una columna nueva queda cerrada
--         sin tocar esta regla. Solo aplica a lo que escribe el navegador (private.client_write): las RPC validan lo suyo.
--     Sin cambios: crear, archivar y eliminar proyectos, definir los entregables, ajustar o corregir fees siguen con proyectos:manage; ver
--     montos con proyectos:fees; rentabilidad con finanzas:view. Las tareas del proyecto ya se gestionan con tareas:manage.
--   * Preset OPS: suma proyectos:edit. A las agencias que ya existen se les suma al rol de preset OPS que todavía ve proyectos (aunque lo
--     hayan renombrado o editado); no se toca ninguna excepción (grants/denies) de las personas: quien tenga negado proyectos:* o
--     proyectos:edit sigue sin poder. Si una agencia no lo quiere, lo saca del rol en Equipo.
--   * MCP: la herramienta set_deliverable_done dice quién puede marcar (envoltorio de assistant.catalog_write; la anterior queda como
--     assistant.catalog_write_pre_project_edit).
-- Además, compartir el portal del cliente (docs/DATA-MODEL.md → «Compartir el portal del cliente»). Pedido: que Operaciones le pueda mandar al
-- cliente el link de cómo va todo. Hasta acá el link del portal (share_link kind 'portal') se leía, creaba y revocaba con clientes:manage.
--   * Permiso nuevo clientes:portal «Ver, copiar y compartir el link del portal del cliente (y crearlo si no hay)». clientes:manage lo incluye.
--   * private.share_perm(kind, 'share'): para 'portal', clientes:portal o clientes:manage. La RLS de share_link deja leer los links de portal
--     con él y crear uno solo si el cliente no tiene uno activo y sin vencimiento (private.portal_link_active); create_share_link, con solo
--     clientes:portal, devuelve el activo si ya hay. Revocar y generar uno nuevo (rotar) siguen con clientes:manage (UPDATE y revoke_share_link
--     sin cambios). Los demás datos del cliente, igual. El link de aprobación de Contenidos ya se maneja con contenidos:manage (OPS lo tiene).
--   * Preset OPS: suma clientes:portal; el rol OPS de cada agencia que ve clientes lo suma (sin tocar grants/denies).
-- Vuelta atrás: rollback/20261223000100_project_edit_drop.sql.

BEGIN;

-- ============================================================================================================ catálogo de permisos
-- Mismos códigos y mismo orden que CATALOG en js/rbac.js (lo verifica tests/rbac.test.mjs: gana el último INSERT de las migraciones).
UPDATE public.rbac_permission SET sort = sort + 1000;
INSERT INTO public.rbac_permission (code, module, label, sort) VALUES
    ('crm:view', 'crm', 'Ver oportunidades comerciales y propuestas', 1),
    ('crm:manage', 'crm', 'Gestionar oportunidades, crear y enviar propuestas', 2),
    ('clientes:view', 'clientes', 'Ver clientes, contactos y accesos', 3),
    ('clientes:manage', 'clientes', 'Crear y editar clientes, contactos, accesos y onboarding', 4),
    ('clientes:portal', 'clientes', 'Ver, copiar y compartir el link del portal del cliente (y crearlo si no hay)', 5),
    ('reportes:view', 'reportes', 'Ver Reportes: KPIs de marketing de los clientes (inversión, leads, ROAS)', 6),
    ('proyectos:view', 'proyectos', 'Ver proyectos y retainers', 7),
    ('proyectos:edit', 'proyectos', 'Editar proyectos sin montos: nombre, responsables, fechas, estado y entregables del mes', 8),
    ('proyectos:manage', 'proyectos', 'Crear y editar proyectos, fees y ajustes', 9),
    ('proyectos:fees', 'proyectos', 'Ver fees, precios y ajustes de los proyectos', 10),
    ('tareas:view', 'tareas', 'Ver todas las tareas', 11),
    ('tareas:manage', 'tareas', 'Crear, asignar y editar cualquier tarea', 12),
    ('contenidos:view', 'contenidos', 'Ver el calendario de contenidos', 13),
    ('contenidos:manage', 'contenidos', 'Crear y editar contenidos y pedir aprobación al cliente', 14),
    ('horas:own', 'horas', 'Cargar y editar sus propias horas', 15),
    ('horas:view_all', 'horas', 'Ver las horas de todo el equipo', 16),
    ('horas:manage_all', 'horas', 'Editar y borrar horas de cualquier persona', 17),
    ('gastos:view', 'gastos', 'Ver gastos', 18),
    ('gastos:manage', 'gastos', 'Cargar, editar y borrar gastos', 19),
    ('facturacion:view', 'facturacion', 'Ver facturas y cobros', 20),
    ('facturacion:manage', 'facturacion', 'Emitir facturas, anularlas y registrar cobros', 21),
    ('finanzas:view', 'finanzas', 'Ver MRR, márgenes, costos por hora y rentabilidad', 22),
    ('capacidad:manage', 'capacidad', 'Planificar horas del equipo por semana', 23),
    ('equipo:view', 'equipo', 'Ver el equipo y su capacidad', 24),
    ('equipo:manage', 'equipo', 'Invitar personas, asignar roles, permisos, costos y tarifas', 25),
    ('ia:manage', 'ia', 'Sumar y configurar las IA del equipo (token, avisos y rol)', 26),
    ('conexiones:manage', 'conexiones', 'Conectar herramientas: servidores MCP, Google Ads, GA4, Meta y Search Console', 27),
    ('agencia:manage', 'agencia', 'Configurar la agencia (datos fiscales, moneda, alertas, módulos)', 28)
ON CONFLICT (code) DO UPDATE SET module = EXCLUDED.module, label = EXCLUDED.label, sort = EXCLUDED.sort;

-- Permisos efectivos: clientes:manage incluye clientes:portal; proyectos:manage incluye proyectos:edit y proyectos:fees (como horas:view_all
-- incluye horas:own). Lo replica rbac.effective.
CREATE OR REPLACE FUNCTION private.effective_perms(p_role text[], p_grants text[], p_denies text[]) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(array_agg(c.code ORDER BY c.sort), '{}') FROM public.rbac_permission c
     WHERE NOT private.covers(p_denies, c.code)
       AND (private.covers(coalesce(p_role, '{}') || coalesce(p_grants, '{}'), c.code)
            OR EXISTS (SELECT 1 FROM (VALUES ('clientes:portal', 'clientes:manage'), ('horas:own', 'horas:view_all'), ('proyectos:edit', 'proyectos:manage'), ('proyectos:fees', 'proyectos:manage')) AS i(code, via)
                        WHERE i.code = c.code AND private.covers(coalesce(p_role, '{}') || coalesce(p_grants, '{}'), i.via)
                          AND NOT private.covers(p_denies, i.via)))
$$;

-- El rol de preset OPS de cada agencia (aunque lo hayan renombrado) suma proyectos:edit si todavía ve proyectos. Excepciones: sin tocar.
UPDATE public.role r SET perms = r.perms || ARRAY['proyectos:edit']
 WHERE r.preset = 'OPS' AND private.covers(r.perms, 'proyectos:view') AND NOT private.covers(r.perms, 'proyectos:edit');
-- Lo mismo con clientes:portal para el rol OPS que ve clientes.
UPDATE public.role r SET perms = r.perms || ARRAY['clientes:portal']
 WHERE r.preset = 'OPS' AND private.covers(r.perms, 'clientes:view') AND NOT private.covers(r.perms, 'clientes:portal');

-- Alta de agencia (mismo cuerpo que 20261218000400_reports_perm.sql; OPS suma clientes:portal y proyectos:edit).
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
        (v_tenant, 'Operaciones y contenido', 'OPS', ARRAY['clientes:view', 'clientes:portal', 'proyectos:view', 'proyectos:edit', 'tareas:*', 'contenidos:*', 'horas:own', 'equipo:view', 'ia:manage', 'conexiones:manage']);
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

-- ============================================================================================================ editar el proyecto
DROP POLICY module_update ON public.project;
CREATE POLICY module_update ON public.project FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('proyectos:manage')) OR (SELECT private.has_perm('proyectos:edit'))))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()));

-- Columnas que se pueden cambiar con proyectos:edit (sin proyectos:manage). Lo replica EDIT_FIELDS en js/modules/projects.js.
CREATE FUNCTION private.project_edit_columns() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT ARRAY['name', 'owner_id', 'co_owner_id', 'status', 'start_on', 'end_on'] $$;

-- Último BEFORE UPDATE (después de a_project_owners, a_same_tenant y b_project_guard): mira la fila como va a quedar.
CREATE FUNCTION private.project_edit_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF private.client_write() AND NOT private.has_perm('proyectos:manage')
       AND to_jsonb(NEW) - private.project_edit_columns() IS DISTINCT FROM to_jsonb(OLD) - private.project_edit_columns() THEN
        RAISE EXCEPTION 'Solo podés cambiar el nombre, los responsables, las fechas y el estado del proyecto. El fee, la moneda, las horas y los ajustes los cambia quien administra proyectos.'
            USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER y_project_edit_scope BEFORE UPDATE ON public.project FOR EACH ROW EXECUTE FUNCTION private.project_edit_scope();

-- ============================================================================================================ entregables
-- Mismo cuerpo que 20261222000100_project_owners.sql: marca quien edita proyectos (proyectos:edit, que proyectos:manage incluye) o
-- cualquiera de los dos responsables.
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
    IF NOT (private.has_perm('proyectos:manage') OR private.has_perm('proyectos:edit')
            OR v_owner IS NOT DISTINCT FROM v_me OR (v_co IS NOT NULL AND v_co = v_me)) THEN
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

-- ============================================================================================================ portal del cliente
-- Mismo cuerpo que 20261105000100_phase2_schema.sql, más la acción 'share' del portal (clientes:portal o clientes:manage).
CREATE OR REPLACE FUNCTION private.share_perm(p_kind text, p_action text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN p_kind = 'portal' AND p_action = 'share' THEN private.has_perm('clientes:portal') OR private.has_perm('clientes:manage')
                ELSE private.has_perm(CASE p_kind WHEN 'proposal' THEN 'crm' WHEN 'content' THEN 'contenidos' WHEN 'portal' THEN 'clientes' ELSE 'x' END || ':' || p_action) END
$$;
-- ¿El cliente ya tiene un link de portal activo? (sin RLS: lo usa la política de INSERT de share_link)
CREATE FUNCTION private.portal_link_active(p_tenant uuid, p_client uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (SELECT 1 FROM public.share_link l WHERE l.tenant_id = p_tenant AND l.client_id = p_client AND l.kind = 'portal'
                      AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now()))
$$;

DROP POLICY share_link_read ON public.share_link;
CREATE POLICY share_link_read ON public.share_link FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (private.share_perm(kind, 'manage') OR (kind = 'portal' AND private.share_perm('portal', 'share'))));
DROP POLICY share_link_insert ON public.share_link;
CREATE POLICY share_link_insert ON public.share_link FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (private.share_perm(kind, 'manage')
                OR (kind = 'portal' AND private.share_perm('portal', 'share') AND client_id IS NOT NULL AND expires_at IS NULL
                    AND NOT private.portal_link_active(tenant_id, client_id))));
-- share_link_update (revocar, etiqueta) sigue con share_perm(kind, 'manage').

-- Mismo cuerpo que 20261109000100_proposal_versions.sql. Con clientes:portal y sin clientes:manage, un link de portal: si el cliente ya tiene
-- uno activo lo devuelve (no rota); si no, crea uno sin vencimiento.
CREATE OR REPLACE FUNCTION public.create_share_link(p_kind text, p_client_id uuid, p_proposal_id uuid, p_label text, p_expires_at timestamptz) RETURNS public.share_link
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_p public.proposal; v_link public.share_link; v_label text := nullif(btrim(coalesce(p_label, '')), '');
        v_share boolean := false;
BEGIN
    IF p_kind IS NULL OR p_kind NOT IN ('proposal', 'content', 'portal') THEN RAISE EXCEPTION 'Tipo de link inválido.' USING ERRCODE = '22023'; END IF;
    IF NOT private.share_perm(p_kind, 'manage') THEN
        IF p_kind = 'portal' AND private.share_perm('portal', 'share') THEN v_share := true;
        ELSE RAISE EXCEPTION 'No tenés permiso para crear este tipo de link.' USING ERRCODE = '42501'; END IF;
    END IF;
    IF length(v_label) > 120 THEN RAISE EXCEPTION 'La etiqueta puede tener hasta 120 caracteres.' USING ERRCODE = '22023'; END IF;
    IF p_expires_at IS NOT NULL AND p_expires_at <= now() THEN RAISE EXCEPTION 'El vencimiento del link tiene que ser futuro.' USING ERRCODE = '22023'; END IF;
    IF p_kind = 'proposal' THEN
        SELECT * INTO v_p FROM public.proposal WHERE id = p_proposal_id AND tenant_id = v_tenant;
        IF NOT FOUND THEN RAISE EXCEPTION 'La propuesta no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
        IF v_p.status = 'draft' THEN RAISE EXCEPTION 'Primero enviá la propuesta.' USING ERRCODE = '23514'; END IF;
        IF v_p.superseded_at IS NOT NULL THEN RAISE EXCEPTION 'La propuesta fue reemplazada por una versión nueva: compartí la nueva.' USING ERRCODE = '23514'; END IF;
        INSERT INTO public.share_link (tenant_id, kind, proposal_id, label, expires_at)
        VALUES (v_tenant, 'proposal', v_p.id, v_label, coalesce(p_expires_at, private.end_of_day(v_tenant, v_p.valid_until)))
        RETURNING * INTO v_link;
    ELSE
        IF p_proposal_id IS NOT NULL THEN RAISE EXCEPTION 'Un link de contenidos o de portal no lleva propuesta.' USING ERRCODE = '22023'; END IF;
        IF p_client_id IS NULL OR NOT private.client_in_tenant(p_client_id, v_tenant) THEN
            RAISE EXCEPTION 'El cliente no existe o no tenés acceso.' USING ERRCODE = 'P0002';
        END IF;
        IF v_share THEN
            IF p_expires_at IS NOT NULL THEN RAISE EXCEPTION 'El vencimiento del link lo pone quien administra clientes.' USING ERRCODE = '42501'; END IF;
            PERFORM pg_advisory_xact_lock(hashtextextended('portal_link:' || p_client_id::text, 0));   -- dos a la vez: un solo link
            SELECT * INTO v_link FROM public.share_link l WHERE l.tenant_id = v_tenant AND l.client_id = p_client_id AND l.kind = 'portal'
               AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now()) ORDER BY l.created_at DESC LIMIT 1;
            IF FOUND THEN RETURN v_link; END IF;
        END IF;
        INSERT INTO public.share_link (tenant_id, kind, client_id, label, expires_at)
        VALUES (v_tenant, p_kind, p_client_id, v_label, p_expires_at)
        RETURNING * INTO v_link;
    END IF;
    RETURN v_link;
END $$;

-- ============================================================================================================ MCP
ALTER FUNCTION assistant.catalog_write() RENAME TO catalog_write_pre_project_edit;
CREATE FUNCTION assistant.catalog_write() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT jsonb_agg(CASE WHEN e ->> 'name' = 'set_deliverable_done'
                          THEN jsonb_set(e, '{description}', to_jsonb(replace(e ->> 'description',
                               'Solo puede hacerlo quien gestiona proyectos o la persona responsable del proyecto.',
                               'Solo puede hacerlo quien edita proyectos (con o sin montos) o una de las personas responsables del proyecto.')))
                          ELSE e END ORDER BY o)
      FROM jsonb_array_elements(assistant.catalog_write_pre_project_edit()) WITH ORDINALITY x(e, o)
$$;

-- ============================================================================================================ permisos
REVOKE ALL ON FUNCTION private.project_edit_columns(), private.project_edit_scope(), assistant.catalog_write(), assistant.catalog_write_pre_project_edit(),
    private.portal_link_active(uuid, uuid) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.project_edit_columns(), private.project_edit_scope(), assistant.catalog_write(), assistant.catalog_write_pre_project_edit(),
                 private.portal_link_active(uuid, uuid) FROM anon';
    END IF;
END $$;
-- el disparador corre con quien escribe (authenticated)
GRANT EXECUTE ON FUNCTION private.project_edit_columns(), assistant.catalog_write(), private.portal_link_active(uuid, uuid) TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role';
        EXECUTE 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA assistant TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
