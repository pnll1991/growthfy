-- create_agency de punta a punta y reglas de clientes, contactos, onboarding y proyectos.
BEGIN;
\ir _setup.sql

-- ---------------------------------------------------------------- create_agency
SELECT t.as_anon();
SELECT t.fails($$SELECT public.create_agency('Anónima', 'Nadie')$$, 'permission denied', 'anon no puede crear agencias');
SELECT t.as_user(t.u(999));
SELECT t.fails($$SELECT public.create_agency('Sin cuenta', 'Nadie')$$, 'no tiene email', 'una sesión sin cuenta en auth.users no crea agencias');
SELECT t.as_m('free');
SELECT t.fails($$SELECT public.create_agency('X', 'Nadia')$$, 'entre 2 y 120', 'nombre de agencia muy corto');
SELECT t.fails($$SELECT public.create_agency('Nueva', ' ')$$, 'Tu nombre necesita', 'nombre de persona vacío');
SELECT t.set_id('N', public.create_agency('  Agencia   Nueva ', 'Nadia  Nueva'));
SELECT t.eq('tenant creado con el nombre limpio', t.val('SELECT name FROM public.tenant'), 'Agencia Nueva');
SELECT t.eq('configuración por defecto', t.val($$SELECT locale || '/' || currency || '/' || report_currency || '/' || timezone || '/' || weekly_hours_default || '/' || (enabled_modules IS NULL) FROM public.tenant_settings$$),
    'es-AR/ARS/USD/America/Argentina/Buenos_Aires/40/true');
SELECT t.eq('alertas por defecto', (SELECT alert_config FROM public.tenant_settings),
    '{"burn_warn_pct":80,"burn_crit_pct":100,"invoice_overdue_grace_days":0,"timesheet_missing_days":2,"contract_notice_days":30,"adjust_notice_days":15}'::jsonb);
SELECT t.eq('los 6 roles de fábrica', t.val('SELECT string_agg(preset || ''='' || name, '','' ORDER BY preset) FROM public.role'),
    'ACCOUNT=Account manager,FINANCE=Administración y finanzas,OPS=Operaciones y contenido,OWNER=Dueño / Dirección,SPECIALIST=Especialista,VIEWER=Solo lectura');
SELECT t.eq('permisos del rol FINANCE como en rbac.js', t.val('SELECT array_to_string(perms, '','') FROM public.role WHERE preset = ''FINANCE'''),
    'crm:view,clientes:view,reportes:view,proyectos:view,proyectos:fees,horas:view_all,gastos:*,facturacion:*,finanzas:view,equipo:view');
SELECT t.eq('la persona dueña', t.val($$SELECT m.name || '/' || m.email || '/' || m.is_owner || '/' || r.preset FROM public.member m JOIN public.role r ON r.id = m.role_id$$),
    'Nadia Nueva/nueva@libre.test/true/OWNER');
SELECT t.eq('cliente interno y su proyecto «Gestión interna»',
    t.val($$SELECT c.name || '/' || c.is_internal || '/' || c.status || '/' || p.name || '/' || p.kind || '/' || (p.owner_id = c.owner_id) FROM public.client c JOIN public.project p ON p.client_id = c.id$$),
    'Agencia Nueva (interno)/true/active/Gestión interna/one_off/true');
SELECT t.eq('el cliente interno no tiene onboarding', t.cnt('SELECT 1 FROM public.onboarding_item'), 0);
SELECT t.eq('current_context de la nueva agencia', public.current_context() #>> '{tenant,name}', 'Agencia Nueva');
SELECT t.eq('la dueña tiene los 27 permisos', jsonb_array_length(public.current_context() -> 'permissions'), 27);
SELECT t.fails($$SELECT public.create_agency('Otra más', 'Nadia')$$, 'ya es parte de una agencia', 'no se crea una segunda agencia');
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.create_agency('Paralela', 'Beto')$$, 'ya es parte de una agencia', 'quien ya es de una agencia no crea otra');

-- ---------------------------------------------------------------- clientes
SELECT t.as_m('a2');   -- clientes:manage
INSERT INTO public.client (id, name, cuit, tax_condition, status) VALUES (t.set_id('cn', gen_random_uuid()), ' Nuevo Cliente ', '30-71234567-1', 'RI', 'onboarding');
SELECT t.eq('CUIT normalizado sin guiones', t.val($$SELECT name || '/' || cuit FROM public.client WHERE id = '$$ || t.id('cn') || $$'$$), 'Nuevo Cliente/30712345671');
SELECT t.eq('onboarding de fábrica (8 pasos, en orden)', t.val($$SELECT count(*) || '/' || min(title) FILTER (WHERE position = 0) || '/' || min(title) FILTER (WHERE position = 7) FROM public.onboarding_item WHERE client_id = '$$ || t.id('cn') || $$'$$),
    '8/Kickoff con el cliente/Primer reporte agendado');
INSERT INTO public.client (name, cuit, tax_condition) VALUES ('Sin CUIT', '', 'RI');
SELECT t.eq('el CUIT es opcional (también para un responsable inscripto): vacío se guarda como NULL', t.val($$SELECT (cuit IS NULL)::text FROM public.client WHERE name = 'Sin CUIT'$$), 'true');
SELECT t.as_postgres(); DELETE FROM public.client WHERE name = 'Sin CUIT'; SELECT t.as_m('a2');   -- desde la API se borra solo con delete_client (60_client_delete)
SELECT t.fails($$INSERT INTO public.client (name, cuit) VALUES ('Mal CUIT', '30712345675')$$, 'El CUIT no es válido', 'CUIT con dígito verificador inválido');
SELECT t.fails($$UPDATE public.client SET status = 'churned' WHERE id = '$$ || t.id('cn') || $$'$$, 'indicá la fecha de baja', 'churned exige churned_on');
UPDATE public.client SET status = 'churned', churned_on = '2026-11-10' WHERE id = t.id('cn');
UPDATE public.client SET status = 'active' WHERE id = t.id('cn');
SELECT t.eq('al reactivar se conserva la fecha de la baja (historial)', t.val($$SELECT status || '/' || churned_on FROM public.client WHERE id = '$$ || t.id('cn') || $$'$$), 'active/2026-11-10');
SELECT t.fails($$INSERT INTO public.client (name, status) VALUES ('Raro', 'perdido')$$, 'client_status_check', 'estado de cliente fuera del enum');
SELECT t.fails($$INSERT INTO public.client (name, is_internal) VALUES ('Otro interno', true)$$, 'no se puede marcar ni desmarcar', 'nadie marca un cliente como interno');
SELECT t.fails($$UPDATE public.client SET status = 'churned', churned_on = '2026-11-01' WHERE id = '$$ || t.id('internal_A') || $$'$$, 'no se puede dar de baja ni archivar', 'el interno no se da de baja');
SELECT t.fails($$UPDATE public.client SET archived_at = now() WHERE id = '$$ || t.id('internal_A') || $$'$$, 'no se puede dar de baja ni archivar', 'el interno no se archiva');
SELECT t.fails($$DELETE FROM public.project WHERE client_id = '$$ || t.id('internal_A') || $$'; DELETE FROM public.client WHERE id = '$$ || t.id('internal_A') || $$'$$, 'interno de la agencia no se puede eliminar|violates', 'el interno no se borra');
SELECT t.as_m('a1');
UPDATE public.tenant_settings SET onboarding_template = ARRAY['Paso propio 1', '', 'Paso propio 2'];
SELECT t.as_m('a2');
INSERT INTO public.client (id, name) VALUES (t.set_id('cn2', gen_random_uuid()), 'Con plantilla');
SELECT t.eq('onboarding desde la plantilla de la agencia (sin vacíos)', t.val($$SELECT string_agg(title, ',' ORDER BY position) FROM public.onboarding_item WHERE client_id = '$$ || t.id('cn2') || $$'$$), 'Paso propio 1,Paso propio 2');
UPDATE public.onboarding_item SET done_at = now() WHERE client_id = t.id('cn2') AND title = 'Paso propio 1';
SELECT t.eq('done_by = quien lo marca', t.val($$SELECT done_by FROM public.onboarding_item WHERE client_id = '$$ || t.id('cn2') || $$' AND done_at IS NOT NULL$$), t.id('a2')::text);
SELECT t.as_m('a3');
UPDATE public.onboarding_item SET done_at = now() WHERE client_id = t.id('cn2');
SELECT t.eq('especialista no edita onboarding (sigue un solo paso hecho)', t.cnt('SELECT 1 FROM public.onboarding_item WHERE done_at IS NOT NULL'), 1);

-- contactos: un solo principal por cliente
SELECT t.as_m('a2');
INSERT INTO public.contact (client_id, name, is_primary) VALUES (t.id('cn'), 'Primera', true);
INSERT INTO public.contact (client_id, name, is_primary) VALUES (t.id('cn'), 'Segunda', true);
SELECT t.eq('marcar otro principal desmarca el anterior', t.val($$SELECT string_agg(name, ',') FROM public.contact WHERE client_id = '$$ || t.id('cn') || $$' AND is_primary$$), 'Segunda');
INSERT INTO public.activity (client_id, kind, body) VALUES (t.id('cn'), 'call', 'Llamada de kickoff');
SELECT t.eq('autor de la actividad = quien la carga', t.val($$SELECT author_id FROM public.activity WHERE client_id = '$$ || t.id('cn') || $$'$$), t.id('a2')::text);
SELECT t.fails($$INSERT INTO public.client_access (client_id, platform, account_ref) VALUES ('$$ || t.id('cn') || $$', 'password', 'x')$$, 'client_access_platform_check', 'plataforma fuera del enum');

-- ---------------------------------------------------------------- proyectos
INSERT INTO public.project (id, client_id, name, kind, currency, fee_cents, pricing, hours_budget_minutes, start_on)
VALUES (t.set_id('pr', gen_random_uuid()), t.id('cn'), 'Retainer nuevo', 'retainer', 'USD', 150000, 'hourly', 2400, '2026-11-17');
SELECT t.eq('al crear un retainer se guarda el primer fee (día 1 del mes) y pricing = fixed',
    t.val($$SELECT f.effective_on || '/' || f.fee_cents || '/' || f.reason || '/' || p.pricing FROM public.project_fee f JOIN public.project p ON p.id = f.project_id WHERE f.project_id = '$$ || t.id('pr') || $$'$$),
    '2026-11-01/150000/alta/fixed');
INSERT INTO public.project (id, client_id, name, kind, fee_cents, start_on) VALUES (t.set_id('po', gen_random_uuid()), t.id('cn'), 'Puntual', 'one_off', 500000, '2026-11-01');
SELECT t.eq('un puntual no tiene historial de fees', t.cnt($$SELECT 1 FROM public.project_fee WHERE project_id = '$$ || t.id('po') || $$'$$), 0);
SELECT t.fails($$INSERT INTO public.project (client_id, name, kind, rollover, start_on) VALUES ('$$ || t.id('cn') || $$', 'R', 'retainer', 'capped', '2026-11-01')$$, 'tope de horas que pasan', 'rollover capped exige tope');
SELECT t.fails($$INSERT INTO public.project (client_id, name, kind, start_on, end_on) VALUES ('$$ || t.id('cn') || $$', 'R', 'one_off', '2026-11-10', '2026-11-01')$$, 'fin no puede ser anterior', 'fin antes que inicio');
SELECT t.fails($$INSERT INTO public.project (client_id, name, kind, pricing, start_on) VALUES ('$$ || t.id('cn') || $$', 'H', 'one_off', 'hourly', '2026-11-01')$$, 'tarifa por hora', 'por hora exige tarifa');
SELECT t.fails($$INSERT INTO public.project (client_id, name, kind, adjust_index, start_on) VALUES ('$$ || t.id('cn') || $$', 'R', 'retainer', 'fixed_pct', '2026-11-01')$$, 'porcentaje de ajuste', 'fixed_pct exige porcentaje');
SELECT t.as_m('a3');
SELECT t.fails($$INSERT INTO public.project (client_id, name, kind) VALUES ('$$ || t.id('cn') || $$', 'X', 'one_off')$$, 'row-level security', 'especialista no crea proyectos');

ROLLBACK;
