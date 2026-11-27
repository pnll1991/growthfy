-- Permisos por rol de fábrica (PRESETS de js/rbac.js), excepciones por persona (deny gana, horas:view_all incluye horas:own),
-- costos ocultos (member / member_public) y current_context.
BEGIN;
\ir _setup.sql

-- datos de A para leer
SELECT t.as_m('a1');
INSERT INTO public.time_entry (member_id, project_id, date, minutes) VALUES (t.id('a3'), t.id('p1'), '2026-11-10', 120), (t.id('a6'), t.id('p1'), '2026-11-10', 60);
INSERT INTO public.expense (client_id, description, amount_cents) VALUES (t.id('c1'), 'Herramienta', 5000);
INSERT INTO public.task (project_id, title, assigned_to) VALUES (t.id('p1'), 'De Caro', t.id('a3')), (t.id('p1'), 'De Fede', t.id('a6'));
SELECT t.set_id('inv1', public.invoice_from_period(t.id('p1'), '2026-10-01'));

-- permisos efectivos de cada rol (orden del catálogo)
SELECT t.as_m('a1');
SELECT t.eq('dueña: todos los permisos', array_length(public.effective_permissions(), 1), 28);
SELECT t.as_m('a2');
SELECT t.eq('account: permisos del preset', public.effective_permissions(),
    ARRAY['crm:view', 'crm:manage', 'clientes:view', 'clientes:manage', 'clientes:portal', 'reportes:view', 'proyectos:view', 'proyectos:edit', 'proyectos:manage', 'proyectos:fees', 'tareas:view', 'tareas:manage',
          'contenidos:view', 'contenidos:manage', 'horas:own', 'horas:view_all', 'gastos:view', 'facturacion:view', 'capacidad:manage', 'equipo:view']);
SELECT t.as_m('a3');
SELECT t.eq('especialista: permisos del preset', public.effective_permissions(),
    ARRAY['clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'tareas:view', 'contenidos:view', 'contenidos:manage', 'horas:own', 'equipo:view']);
SELECT t.as_m('a4');
SELECT t.eq('finanzas: permisos del preset (horas:view_all incluye horas:own)', public.effective_permissions(),
    ARRAY['crm:view', 'clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'horas:own', 'horas:view_all', 'gastos:view', 'gastos:manage', 'facturacion:view', 'facturacion:manage',
          'finanzas:view', 'equipo:view']);
SELECT t.as_m('a5');
SELECT t.eq('solo lectura: permisos del preset', public.effective_permissions(), ARRAY['crm:view', 'clientes:view', 'reportes:view', 'proyectos:view', 'proyectos:fees', 'tareas:view', 'contenidos:view', 'equipo:view']);

-- especialista: ni facturas, ni gastos, ni costos, ni horas ajenas
SELECT t.as_m('a3');
SELECT t.eq('especialista no ve facturas', t.cnt('SELECT 1 FROM public.invoice'), 0);
SELECT t.eq('especialista no ve líneas de factura', t.cnt('SELECT 1 FROM public.invoice_line'), 0);
SELECT t.eq('especialista no ve gastos', t.cnt('SELECT 1 FROM public.expense'), 0);
SELECT t.eq('especialista ve solo sus horas', t.cnt('SELECT 1 FROM public.time_entry'), 1);
SELECT t.eq('especialista no lee member (ni su fila con su costo: 20261218000200_own_rates)', t.cnt('SELECT 1 FROM public.member'), 0);
SELECT t.eq('current_context: sin sus tarifas', (public.current_context() -> 'member') ?| ARRAY['cost_rate_cents', 'bill_rate_cents'], false);
SELECT t.eq('current_context: su fila igual', public.current_context() #>> '{member,name}', 'Caro Especialista');
SELECT t.eq('especialista ve a todo el equipo en member_public', t.cnt('SELECT 1 FROM public.member_public'), 6);
SELECT t.ok(NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'member_public' AND column_name = 'cost_rate_cents'),
            'member_public no tiene la columna de costo');
SELECT t.eq('especialista ve todas las tareas (tareas:view)', t.cnt('SELECT 1 FROM public.task'), 2);
SELECT t.fails('SELECT public.agency_metrics(''2026-11-01'')', 'No tenés permiso para ver las finanzas', 'especialista no ve agency_metrics');
SELECT t.fails($$SELECT public.issue_invoice('$$ || t.id('inv1') || $$')$$, 'No tenés permiso para emitir facturas', 'especialista no emite facturas');
SELECT t.fails($$INSERT INTO public.client (name) VALUES ('X')$$, 'row-level security', 'especialista no crea clientes');
SELECT t.fails($$INSERT INTO public.task (title) VALUES ('X')$$, 'row-level security', 'especialista no crea tareas');
SELECT t.fails($$INSERT INTO public.time_entry (member_id, project_id, minutes) VALUES ('$$ || t.id('a6') || $$', '$$ || t.id('p1') || $$', 30)$$,
               'row-level security', 'especialista no carga horas de otra persona');
INSERT INTO public.time_entry (project_id, date, minutes) VALUES (t.id('p1'), '2026-11-11', 45);
SELECT t.eq('especialista carga sus horas (member_id por defecto = quien llama)', t.cnt('SELECT 1 FROM public.time_entry'), 2);
UPDATE public.time_entry SET minutes = 999 WHERE member_id = t.id('a6');
SELECT t.as_postgres();
SELECT t.eq('especialista no edita horas ajenas', t.val($$SELECT minutes FROM public.time_entry WHERE member_id = '$$ || t.id('a6') || $$'$$), '60');
SELECT t.as_m('a3');
UPDATE public.tenant_settings SET locale = 'en-US';
SELECT t.eq('especialista no cambia la configuración de la agencia', t.val('SELECT locale FROM public.tenant_settings'), 'es-AR');

-- finanzas: facturas, gastos, costos y todas las horas; no edita horas ajenas ni tareas
SELECT t.as_m('a4');
SELECT t.eq('finanzas ve facturas', t.cnt('SELECT 1 FROM public.invoice'), 1);
SELECT t.eq('finanzas ve gastos', t.cnt('SELECT 1 FROM public.expense'), 1);
SELECT t.eq('finanzas ve todas las horas', t.cnt('SELECT 1 FROM public.time_entry'), 3);
SELECT t.eq('finanzas ve costos de todo el equipo (member)', t.cnt('SELECT 1 FROM public.member WHERE cost_rate_cents > 0'), 6);
SELECT t.ok(public.agency_metrics('2026-11-01') ? 'mrr_cents', 'finanzas ve agency_metrics');
SELECT t.eq('finanzas no ve tareas (sin tareas:view ni asignadas)', t.cnt('SELECT 1 FROM public.task'), 0);
SELECT t.fails($$UPDATE public.time_entry SET minutes = 1 WHERE member_id = '$$ || t.id('a3') || $$'$$, 'Solo podés marcar estas horas como facturadas',
               'finanzas no edita horas ajenas (sin horas:manage_all; solo puede marcar invoice_id)');

-- account: clientes/proyectos/tareas, ve horas y facturas, no costos ni finanzas
SELECT t.as_m('a2');
SELECT t.eq('account ve facturas (facturacion:view)', t.cnt('SELECT 1 FROM public.invoice'), 1);
SELECT t.eq('account no lee member (ni su fila: 20261218000200_own_rates)', t.cnt('SELECT 1 FROM public.member'), 0);
SELECT t.fails('SELECT public.agency_metrics(''2026-11-01'')', 'No tenés permiso', 'account no ve agency_metrics');
SELECT t.fails($$SELECT public.void_invoice('$$ || t.id('inv1') || $$', 'x')$$, 'No tenés permiso para anular', 'account no anula facturas');
INSERT INTO public.client (name, status) VALUES ('Nuevo por account', 'onboarding');
SELECT t.eq('account crea clientes', t.cnt('SELECT 1 FROM public.client WHERE name = ''Nuevo por account'''), 1);

-- solo lectura: lee, no escribe
SELECT t.as_m('a5');
SELECT t.ok(t.cnt('SELECT 1 FROM public.client') >= 2, 'solo lectura ve clientes');
SELECT t.eq('solo lectura no ve horas', t.cnt('SELECT 1 FROM public.time_entry'), 0);
SELECT t.fails($$INSERT INTO public.time_entry (project_id, minutes) VALUES ('$$ || t.id('p1') || $$', 30)$$, 'row-level security', 'solo lectura no carga horas');
UPDATE public.project SET name = 'x';
SELECT t.as_postgres();
SELECT t.eq('solo lectura no edita proyectos', t.val($$SELECT name FROM public.project WHERE id = '$$ || t.id('p1') || $$'$$), 'Retainer Uno');

-- excepciones por persona: grant suma, deny gana, deny de horas:view_all quita también el horas:own implícito
SELECT t.as_m('a1');
UPDATE public.member SET grants = ARRAY['horas:view_all'] WHERE id = t.id('a3');
SELECT t.as_m('a3');
SELECT t.ok('horas:view_all' = ANY (public.effective_permissions()), 'grant horas:view_all para la especialista');
SELECT t.eq('con el grant ve todas las horas', t.cnt('SELECT 1 FROM public.time_entry'), 3);
SELECT t.as_m('a1');
UPDATE public.member SET grants = ARRAY['facturacion:*'], denies = ARRAY['facturacion:manage'] WHERE id = t.id('a3');
SELECT t.as_m('a3');
SELECT t.ok('facturacion:view' = ANY (public.effective_permissions()) AND NOT 'facturacion:manage' = ANY (public.effective_permissions()), 'deny gana sobre el comodín');
SELECT t.as_m('a1');
UPDATE public.member SET grants = '{}', denies = ARRAY['horas:view_all'] WHERE id = t.id('a4');
SELECT t.as_m('a4');
SELECT t.ok(NOT 'horas:own' = ANY (public.effective_permissions()), 'deny horas:view_all quita también el horas:own implícito');
SELECT t.as_m('a1');
UPDATE public.member SET denies = ARRAY['horas:own'] WHERE id = t.id('a4');
SELECT t.as_m('a4');
SELECT t.ok('horas:view_all' = ANY (public.effective_permissions()) AND NOT 'horas:own' = ANY (public.effective_permissions()), 'deny horas:own deja horas:view_all');
SELECT t.as_m('a1');
SELECT t.fails($$UPDATE public.member SET grants = ARRAY['clientes:borrar'] WHERE id = '$$ || t.id('a3') || $$'$$, 'Permiso desconocido: clientes:borrar', 'grant con permiso inexistente');
SELECT t.fails($$UPDATE public.member SET grants = ARRAY['gastos:view'], denies = ARRAY['gastos:view'] WHERE id = '$$ || t.id('a3') || $$'$$, 'agregado y quitado a la vez', 'grant y deny iguales');
SELECT t.fails($$INSERT INTO public.role (name, perms) VALUES ('Raro', ARRAY['inventario:*'])$$, 'Permiso desconocido: inventario:\*', 'rol con módulo inexistente');
INSERT INTO public.role (name, perms) VALUES ('Diseño senior', ARRAY['tareas:*', 'horas:own', 'clientes:view']);
SELECT t.eq('rol nuevo con comodín válido', t.cnt('SELECT 1 FROM public.role WHERE name = ''Diseño senior'''), 1);
SELECT t.fails($$INSERT INTO public.role (name, perms) VALUES ('diseño SENIOR', '{}')$$, 'Ya hay un rol con ese nombre', 'nombre de rol repetido');

-- cambiar el rol de alguien cambia su acceso al momento
UPDATE public.member SET role_id = t.id('role_FINANCE'), grants = '{}', denies = '{}' WHERE id = t.id('a3');
SELECT t.as_m('a3');
SELECT t.eq('con el rol nuevo ve facturas', t.cnt('SELECT 1 FROM public.invoice'), 1);
-- persona desactivada: sin acceso
SELECT t.as_m('a1');
UPDATE public.member SET active = false WHERE id = t.id('a3');
SELECT t.as_m('a3');
SELECT t.eq('persona desactivada no ve nada', t.cnt('SELECT 1 FROM public.client'), 0);
SELECT t.fails('SELECT public.current_context()', 'desactivado', 'current_context avisa que está desactivada');

-- reglas del equipo (mismos mensajes que js/modules/team.js)
SELECT t.as_m('a1');
SELECT t.fails($$UPDATE public.member SET active = false WHERE id = '$$ || t.id('a1') || $$'$$, 'No se puede desactivar a quien creó la agencia', 'no se desactiva a la dueña');
SELECT t.fails($$UPDATE public.member SET role_id = '$$ || t.id('role_ACCOUNT') || $$' WHERE id = '$$ || t.id('a1') || $$'$$, 'conservar un rol con todos los permisos', 'la dueña conserva «*»');
SELECT t.fails($$UPDATE public.role SET perms = ARRAY['clientes:*'] WHERE id = '$$ || t.id('role_OWNER') || $$'$$, 'conservar un rol con todos los permisos', 'el rol de la dueña conserva «*»');
SELECT t.fails($$UPDATE public.member SET is_owner = true WHERE id = '$$ || t.id('a2') || $$'$$, 'No se puede cambiar quién creó la agencia', 'nadie se marca como dueño');
SELECT t.fails($$UPDATE public.member SET auth_user_id = '$$ || t.u(301) || $$' WHERE id = '$$ || t.id('a2') || $$'$$, 'se vincula con la invitación', 'no se vincula una cuenta a mano');
SELECT t.fails($$DELETE FROM public.role WHERE id = '$$ || t.id('role_ACCOUNT') || $$'$$, 'tiene personas asignadas', 'no se borra un rol en uso');
SELECT t.fails($$INSERT INTO public.member (name, email, role_id) VALUES ('Otra Ana', 'ANA@norte.test', '$$ || t.id('role_VIEWER') || $$')$$, 'Ya hay una persona con ese email', 'email repetido en la agencia');
UPDATE public.member SET role_id = t.id('role_ACCOUNT'), grants = ARRAY['equipo:manage'] WHERE id = t.id('a2');
SELECT t.as_m('a2');
SELECT t.fails($$UPDATE public.member SET grants = '{}' WHERE id = '$$ || t.id('a2') || $$'$$, 'No podés quitarte a vos mismo el permiso de administrar el equipo', 'nadie se quita equipo:manage');
SELECT t.as_m('a2');
SELECT t.ok(t.cnt('SELECT 1 FROM public.member WHERE cost_rate_cents > 0') = 6, 'equipo:manage ve los costos del equipo');

-- current_context: persona con role_name, agencia, configuración y permisos
SELECT t.as_m('a4');
SELECT t.eq('current_context.member.role_name', public.current_context() #>> '{member,role_name}', 'Administración y finanzas');
SELECT t.eq('current_context.tenant.name', public.current_context() #>> '{tenant,name}', 'Agencia Norte');
SELECT t.eq('current_context.settings.report_currency', public.current_context() #>> '{settings,report_currency}', 'USD');
SELECT t.eq('current_context.permissions', jsonb_array_length(public.current_context() -> 'permissions'), 12);
SELECT t.as_m('free');
SELECT t.ok(public.current_context() -> 'member' = 'null'::jsonb, 'current_context sin agencia: member null');

ROLLBACK;
