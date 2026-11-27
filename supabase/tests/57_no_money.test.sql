-- Acceso sin nada económico (20261218000100_no_money): el rol «Operaciones y contenido» ve clientes, proyectos, tareas y contenidos y usa las IA
-- y las conexiones, pero ningún monto: ni por la API (columnas de project, project_fee, project_money, retainer_periods, member_public), ni por el
-- MCP. proyectos:manage incluye proyectos:fees. Con ia:manage solo administra IA de un rol con sus permisos o menos. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated, service_role;
CREATE FUNCTION t.c(k text, tool text, args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tok WHERE tok.k = c.k), tool, args)
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- Olga: operaciones y contenido
INSERT INTO auth.users (id, email) VALUES (t.u(107), 'olga@norte.test');
INSERT INTO public.member (tenant_id, auth_user_id, name, email, role_id, title, cost_rate_cents, bill_rate_cents, rate_currency, weekly_capacity_minutes)
VALUES (t.id('A'), t.u(107), 'Olga Operaciones', 'olga@norte.test', t.id('role_OPS'), 'Contenido', 400000, 1800000, 'ARS', 2400);
SELECT t.set_id('a7', (SELECT id FROM public.member WHERE auth_user_id = t.u(107)));
SELECT t.set_id('uid_a7', t.u(107));
INSERT INTO public.project (id, tenant_id, client_id, name, kind, currency, fee_cents, pricing, hourly_rate_cents, hours_budget_minutes, start_on, owner_id)
VALUES (t.set_id('p2', gen_random_uuid()), t.id('A'), t.id('c1'), 'Landing por hora', 'one_off', 'ARS', 0, 'hourly', 2500000, 600, '2026-10-01', t.id('a2'));
INSERT INTO public.project_deliverable (tenant_id, project_id, name, quantity) VALUES (t.id('A'), t.id('p1'), 'Posts', 8);

-- ================================================================= catálogo y rol
SELECT t.eq('el rol de fábrica OPS', t.val($$SELECT name || ' = ' || array_to_string(perms, ',') FROM public.role WHERE preset = 'OPS' AND tenant_id = '$$ || t.id('A') || $$'$$),
    'Operaciones y contenido = clientes:view,clientes:portal,proyectos:view,proyectos:edit,tareas:*,contenidos:*,horas:own,equipo:view,ia:manage,conexiones:manage');
SELECT t.as_m('a7');
SELECT t.eq('permisos efectivos: sin finanzas, facturación, gastos, comercial ni fees', public.effective_permissions(),
    ARRAY['clientes:view', 'clientes:portal', 'proyectos:view', 'proyectos:edit', 'tareas:view', 'tareas:manage', 'contenidos:view', 'contenidos:manage', 'horas:own', 'equipo:view', 'ia:manage', 'conexiones:manage']);
SELECT t.eq('proyectos:manage incluye proyectos:fees (y proyectos:edit, 20261223000300)', private.effective_perms(ARRAY['proyectos:manage'], '{}', '{}'), ARRAY['proyectos:edit', 'proyectos:manage', 'proyectos:fees']);
SELECT t.eq('salvo que se le niegue proyectos:fees', private.effective_perms(ARRAY['proyectos:manage'], '{}', ARRAY['proyectos:fees']), ARRAY['proyectos:edit', 'proyectos:manage']);
SELECT t.eq('o el que lo da', private.effective_perms(ARRAY['proyectos:*'], '{}', ARRAY['proyectos:manage']), ARRAY['proyectos:view', 'proyectos:edit', 'proyectos:fees']);

-- ================================================================= montos de los proyectos
SELECT t.as_m('a7');
SELECT t.eq('ve los proyectos (sin montos)', t.val($$SELECT string_agg(name || '/' || kind || '/' || pricing || '/' || coalesce(hours_budget_minutes, 0), ', ' ORDER BY name) FROM public.project WHERE client_id = '$$ || t.id('c1') || $$'$$),
    'Landing por hora/one_off/hourly/600, Retainer Uno/retainer/fixed/1200');
SELECT t.fails('SELECT fee_cents FROM public.project', 'permission denied', 'no lee fee_cents');
SELECT t.fails('SELECT hourly_rate_cents FROM public.project', 'permission denied', 'no lee hourly_rate_cents');
SELECT t.fails('SELECT * FROM public.project', 'permission denied', 'ni con select *');
SELECT t.fails('SELECT * FROM public.project_money()', 'No tenés permiso para ver los fees', 'project_money pide proyectos:fees');
SELECT t.eq('no ve el historial de fees', t.cnt('SELECT 1 FROM public.project_fee'), 0);
SELECT t.eq('retainer_periods: horas sí, fee no', t.val($$SELECT (r ->> 'included') || '/' || coalesce(r ->> 'fee_cents', 'null') FROM public.retainer_periods('$$ || t.id('p1') || $$', '2026-11-01', '2026-11-01') r$$), '1200/null');
SELECT t.eq('member_public: sin tarifas de venta', t.val('SELECT count(*) FILTER (WHERE bill_rate_cents IS NOT NULL) || ''/'' || count(*) FROM public.member_public'), '0/7');
SELECT t.eq('ve los entregables', t.cnt('SELECT 1 FROM public.project_deliverable'), 1);
SELECT t.eq('ni facturas ni gastos', t.cnt('SELECT 1 FROM public.invoice') + t.cnt('SELECT 1 FROM public.expense'), 0);
SELECT t.fails('SELECT public.agency_metrics(''2026-11-01'')', 'permiso', 'ni las métricas de la agencia');
SELECT t.eq('ni los KPIs de marketing (Reportes: reportes:view)', t.cnt('SELECT 1 FROM public.kpi_snapshot'), 0);

SELECT t.as_m('a3');   -- especialista: sigue viendo los fees (su rol recibió proyectos:fees)
SELECT t.eq('especialista: project_money', t.val($$SELECT fee_cents || '/' || coalesce(hourly_rate_cents::text, '-') FROM public.project_money(ARRAY['$$ || t.id('p1') || $$', '$$ || t.id('p2') || $$']::uuid[]) ORDER BY fee_cents DESC LIMIT 1$$), '10000000/-');
SELECT t.eq('especialista: la tarifa por hora del puntual', t.val($$SELECT hourly_rate_cents FROM public.project_money(ARRAY['$$ || t.id('p2') || $$']::uuid[])$$), '2500000');
SELECT t.eq('especialista: el historial de fees', t.cnt('SELECT 1 FROM public.project_fee') > 0, true);
SELECT t.eq('especialista: retainer_periods con fee', t.val($$SELECT r ->> 'fee_cents' FROM public.retainer_periods('$$ || t.id('p1') || $$', '2026-11-01', '2026-11-01') r$$), '10000000');
SELECT t.eq('especialista: project_money solo de su agencia', t.cnt('SELECT 1 FROM public.project_money() WHERE id = ''' || t.id('pb1') || ''''), 0);
SELECT t.as_m('a1');
SELECT t.eq('dueña: member_public con tarifas', t.val($$SELECT bill_rate_cents FROM public.member_public WHERE id = '$$ || t.id('a7') || $$'$$), '1800000');

-- ================================================================= por el MCP
SELECT t.as_m('a7'); INSERT INTO t.tok VALUES ('a7', public.create_assistant_token('a7') ->> 'token');
SELECT t.as_m('a3'); INSERT INTO t.tok VALUES ('a3', public.create_assistant_token('a3') ->> 'token');
SELECT t.as_anon();
SELECT t.eq('get_client_overview: sin fee mensual ni fee por proyecto', (SELECT (j #> '{data,monthly_fee}') = 'null'::jsonb AND (j #> '{data,projects,0,fee_cents}') = 'null'::jsonb
                                                                          AND (j #> '{data,restricted}') ? 'montos' AND (j #> '{data,restricted}') ? 'facturacion'
                                                                         FROM (SELECT t.c('a7', 'get_client_overview', '{"client":"Cliente Uno"}') AS j) x), true);
SELECT t.eq('get_client_overview: ve los proyectos', jsonb_array_length(t.c('a7', 'get_client_overview', '{"client":"Cliente Uno"}') #> '{data,projects}'), 2);
SELECT t.eq('get_client_overview: la especialista ve el fee', t.c('a3', 'get_client_overview', '{"client":"Cliente Uno"}') #>> '{data,monthly_fee,0,cents}', '10000000');
SELECT t.eq('list_deliverables anda sin leer los montos', t.c('a7', 'list_deliverables') #>> '{data,projects,0,project}', 'Retainer Uno');
SELECT t.eq('list_retainers_at_risk anda', t.c('a7', 'list_retainers_at_risk') ->> 'ok', 'true');
SELECT t.eq('get_agency_summary: no', t.c('a7', 'get_agency_summary') #>> '{error,code}', 'forbidden');

-- ================================================================= conexiones
SELECT t.as_m('a7');
INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'Canva', 'https://mcp.example.com/canva');
SELECT t.eq('conexiones:manage administra las conexiones', t.cnt('SELECT 1 FROM public.connection'), 1);
SELECT t.as_m('a5');
SELECT t.eq('sin el permiso no las ve', t.cnt('SELECT 1 FROM public.connection'), 0);
SELECT t.fails($$INSERT INTO public.connection (provider, name, endpoint_url) VALUES ('mcp', 'Otro', 'https://mcp.example.com/otro')$$, 'row-level security', 'ni las crea');
SELECT t.as_m('a1');
SELECT t.eq('agencia:manage también', t.cnt('SELECT 1 FROM public.connection'), 1);

-- ================================================================= IA del equipo con ia:manage
SELECT t.as_m('a1');
SELECT t.set_id('gfin', (public.create_ai_agent('Grok Finanzas', t.id('a1'), t.id('role_FINANCE')) ->> 'id')::uuid);
SELECT t.as_m('a7');
SELECT t.set_id('gops', (public.create_ai_agent('Grok de Olga', t.id('a7'), t.id('role_OPS')) ->> 'id')::uuid);
SELECT t.ok(t.id('gops') IS NOT NULL, 'crea una IA con su mismo rol');
SELECT t.fails(format('SELECT public.create_ai_agent(%L, %L, %L)', 'Grok Plata', t.id('a7'), t.id('role_FINANCE')), 'permisos que vos no tenés', 'no con un rol que ve más que ella');
SELECT t.fails(format('SELECT public.create_ai_agent(%L, %L, %L)', 'Grok Spec', t.id('a7'), t.id('role_SPECIALIST')), 'permisos que vos no tenés', 'ni con uno que ve fees');
SELECT t.fails(format('SELECT public.update_ai_agent(%L, p_role => %L)', t.id('gops'), t.id('role_FINANCE')), 'permisos que vos no tenés', 'ni pasarla a un rol que ve más');
SELECT t.fails(format('SELECT public.update_ai_agent(%L, p_name => %L)', t.id('gfin'), 'Grok Mío'), 'Solo quien administra el equipo o las IA', 'no edita una IA de un rol que ve más');
SELECT t.fails(format('SELECT public.create_ai_agent_token(%L)', t.id('gfin')), 'Solo quien administra', 'ni le crea un token (vería por él lo que ella no ve)');
SELECT t.eq('a la suya le crea el token', public.create_ai_agent_token(t.id('gops')) ? 'token', true);
SELECT t.eq('list_ai_agents: administra la suya y no la de finanzas',
    (SELECT string_agg((a ->> 'name') || '=' || (a ->> 'can_admin'), ',' ORDER BY a ->> 'name') FROM jsonb_array_elements(public.list_ai_agents()) a), 'Grok de Olga=true,Grok Finanzas=false');
SELECT t.eq('update_ai_agent de la suya', public.update_ai_agent(t.id('gops'), p_name => 'Grok Olga') ->> 'name', 'Grok Olga');
SELECT t.as_postgres();   -- la Edge Function connections llama con la clave de servicio
SELECT t.eq('ai_agent_service (rutina) la deja', public.ai_agent_service('check', t.id('A'), jsonb_build_object('agent_id', t.id('gops'), 'caller_id', t.id('a7'), 'can_manage', false)) ->> 'ok', 'true');
SELECT t.fails(format('SELECT public.ai_agent_service(''check'', %L, %L)', t.id('A'), jsonb_build_object('agent_id', t.id('gfin'), 'caller_id', t.id('a7'), 'can_manage', false)),
    'Solo quien administra el equipo', 'ni la rutina de la de finanzas');
SELECT t.as_m('a5');
SELECT t.fails(format('SELECT public.create_ai_agent(%L, %L, %L)', 'Grok Eva', t.id('a5'), t.id('role_VIEWER')), 'Solo quien administra el equipo o las IA', 'sin ia:manage no crea IA');

-- ================================================================= las funciones que leían la fila entera siguen andando
SELECT t.as_m('a2');   -- account (proyectos:*): ajusta fees
SELECT public.apply_fee_adjustment(t.id('p1'), '2026-12-01', 11000000, 'ajuste');
SELECT t.eq('apply_fee_adjustment anda', t.val($$SELECT fee_cents FROM public.project_fee WHERE project_id = '$$ || t.id('p1') || $$' AND effective_on = '2026-12-01'$$), '11000000');
SELECT t.as_m('a4');   -- finanzas: factura el mes
SELECT t.ok(public.invoice_from_period(t.id('p1'), '2026-10-01') IS NOT NULL, 'invoice_from_period anda');

ROLLBACK;
