-- Alta según el tipo de agencia, datos de ejemplo y primeros pasos: regla perfil → módulos (paridad con js/data/onboarding.js),
-- create_agency con y sin perfil, perfil en tenant_settings, set_ui_pref, load_sample_data / remove_sample_data (permisos, aislamiento,
-- una sola carga, borrado exacto, datos reales colgando, factura emitida y «quedarme con lo usado»).
BEGIN;
\ir _setup.sql

-- ---------------------------------------------------------------- regla perfil → módulos
-- tests/onboarding.test.mjs lee esta misma tabla (entre CASOS-INICIO y CASOS-FIN) y la compara con modulesForProfile / normalizeProfile.
CREATE TABLE t.profile_case (profile jsonb, modules text[], normalized jsonb);
INSERT INTO t.profile_case VALUES
    -- CASOS-INICIO
    (NULL, NULL, NULL),
    ('{}', NULL, NULL),
    ('[]', NULL, NULL),
    ('"x"', NULL, NULL),
    ('{"services":[]}', NULL, NULL),
    ('{"services":["nada"],"team_size":"99"}', NULL, NULL),
    ('{"team_size":"1-3"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections}', '{"services":[],"team_size":"1-3"}'),
    ('{"team_size":"4-10"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,capacity}', '{"services":[],"team_size":"4-10"}'),
    ('{"team_size":"11-30"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,crm,proposals,capacity,reports}', '{"services":[],"team_size":"11-30"}'),
    ('{"team_size":"30+"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,crm,proposals,capacity,reports}', '{"services":[],"team_size":"30+"}'),
    ('{"services":["content"]}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,content,strategy}', '{"services":["content"],"team_size":null}'),
    ('{"services":["branding"]}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,content,strategy}', '{"services":["branding"],"team_size":null}'),
    ('{"services":["consulting"]}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,proposals,strategy,reports}', '{"services":["consulting"],"team_size":null}'),
    ('{"services":["ads"]}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,reports}', '{"services":["ads"],"team_size":null}'),
    ('{"services":["seo"]}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,reports}', '{"services":["seo"],"team_size":null}'),
    ('{"services":["web"]}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,proposals}', '{"services":["web"],"team_size":null}'),
    ('{"services":["web","ads","web"],"team_size":"1-3"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,proposals,reports}', '{"services":["ads","web"],"team_size":"1-3"}'),
    ('{"services":["seo","content"],"team_size":"4-10"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,content,strategy,capacity,reports}', '{"services":["content","seo"],"team_size":"4-10"}'),
    ('{"services":["ads"],"team_size":"30+"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,crm,proposals,capacity,reports}', '{"services":["ads"],"team_size":"30+"}'),
    ('{"services":["consulting","branding","content","web","seo","ads"],"team_size":"11-30"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,crm,proposals,content,strategy,capacity,reports}', '{"services":["ads","content","seo","web","branding","consulting"],"team_size":"11-30"}'),
    ('{"services":"content","team_size":"4-10"}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,capacity}', '{"services":[],"team_size":"4-10"}'),
    ('{"services":["ads",7,null]}', '{home,clients,projects,tasks,invoices,expenses,team,agency,assistant,import,connections,reports}', '{"services":["ads"],"team_size":null}')
    -- CASOS-FIN
    ;
SELECT t.eq('modules_for_profile = modulesForProfile en todos los casos',
    (SELECT string_agg(coalesce(profile::text, 'null'), ' | ') FROM t.profile_case WHERE private.modules_for_profile(profile) IS DISTINCT FROM modules), NULL);
SELECT t.eq('normalize_agency_profile = normalizeProfile en todos los casos',
    (SELECT string_agg(coalesce(profile::text, 'null'), ' | ') FROM t.profile_case WHERE private.normalize_agency_profile(profile) IS DISTINCT FROM normalized), NULL);
SELECT t.eq('hay casos', (SELECT count(*)::int FROM t.profile_case), 22);

-- ---------------------------------------------------------------- create_agency con perfil
SELECT t.as_m('free');
SELECT t.set_id('F', public.create_agency('Agencia Contenidos', 'Nueva Persona', '{"services":["content","seo"],"team_size":"4-10","otra":1}'));
SELECT t.as_postgres();
SELECT t.eq('el perfil queda guardado y limpio', (SELECT agency_profile FROM public.tenant_settings WHERE tenant_id = t.id('F')),
    '{"services":["content","seo"],"team_size":"4-10"}'::jsonb);
SELECT t.eq('con perfil, los módulos se fijan según la regla', (SELECT enabled_modules FROM public.tenant_settings WHERE tenant_id = t.id('F')),
    private.modules_for_profile('{"services":["content","seo"],"team_size":"4-10"}'));
SELECT t.ok((SELECT NOT ('crm' = ANY (enabled_modules)) FROM public.tenant_settings WHERE tenant_id = t.id('F')), 'oportunidades arranca apagado si el perfil no lo justifica');
SELECT t.eq('los roles de fábrica no cambian', (SELECT count(*)::int FROM public.role WHERE tenant_id = t.id('F') AND preset IS NOT NULL), 6);
SELECT t.eq('sin perfil (llamado de dos parámetros): todos los módulos, como siempre', (SELECT enabled_modules FROM public.tenant_settings WHERE tenant_id = t.id('A')), NULL);
SELECT t.eq('sin perfil: agency_profile null', (SELECT agency_profile FROM public.tenant_settings WHERE tenant_id = t.id('A')), NULL);

-- un perfil roto no frena el alta
INSERT INTO auth.users (id, email) VALUES (t.u(302), 'otra@libre.test');
SELECT t.as_user(t.u(302));
SELECT t.set_id('G', public.create_agency('Agencia Rara', 'Otra Persona', '"cualquier cosa"'));
SELECT t.as_postgres();
SELECT t.eq('perfil inválido → sin perfil y todos los módulos', (SELECT row(agency_profile, enabled_modules)::text FROM public.tenant_settings WHERE tenant_id = t.id('G')), '(,)');

-- ---------------------------------------------------------------- editar el perfil (Configuración)
SELECT t.as_m('a1');
UPDATE public.tenant_settings SET agency_profile = '{"services":["ads","ads","x"],"team_size":"1-3"}' WHERE tenant_id = t.id('A');
SELECT t.eq('la dueña edita el perfil y se normaliza', (SELECT agency_profile FROM public.tenant_settings WHERE tenant_id = t.id('A')),
    '{"services":["ads"],"team_size":"1-3"}'::jsonb);
SELECT t.eq('editar el perfil no toca los módulos', (SELECT enabled_modules FROM public.tenant_settings WHERE tenant_id = t.id('A')), NULL);
SELECT t.fails($$UPDATE public.tenant_settings SET agency_profile = '[1]' WHERE tenant_id = t.id('A')$$, 'perfil de la agencia no es válido', 'un perfil que no es objeto se rechaza');
SELECT t.as_m('a5');
UPDATE public.tenant_settings SET agency_profile = '{"team_size":"30+"}' WHERE tenant_id = t.id('A');
SELECT t.as_postgres();
SELECT t.eq('solo lectura no cambia el perfil', (SELECT agency_profile ->> 'team_size' FROM public.tenant_settings WHERE tenant_id = t.id('A')), '1-3');

-- ---------------------------------------------------------------- preferencias de interfaz
SELECT t.as_m('a3');
SELECT t.eq('set_ui_pref guarda y devuelve las preferencias', public.set_ui_pref('home.setup_hidden', 'true'), '{"home.setup_hidden": true}'::jsonb);
SELECT t.eq('se suman claves', public.set_ui_pref('home.otra', '"x"') ->> 'home.otra', 'x');
SELECT t.eq('la persona lee la suya', t.cnt($$SELECT 1 FROM public.member_ui_pref WHERE prefs ? 'home.setup_hidden'$$), 1);
SELECT t.eq('null borra la clave', public.set_ui_pref('home.otra', NULL), '{"home.setup_hidden": true}'::jsonb);
SELECT t.fails($$SELECT public.set_ui_pref('Mala Clave', 'true')$$, 'preferencia no es válida', 'clave inválida');
SELECT t.fails($$SELECT public.set_ui_pref('home.x', to_jsonb(repeat('a', 3000)))$$, 'demasiado larga', 'valor demasiado largo');
SELECT t.fails($$INSERT INTO public.member_ui_pref (member_id, prefs) VALUES (t.id('a3'), '{}')$$, 'permission denied', 'no se escribe la tabla directo');
SELECT t.as_m('a1');
SELECT t.eq('nadie lee las preferencias de otra persona (ni la dueña)', t.cnt($$SELECT 1 FROM public.member_ui_pref$$), 0);
SELECT t.as_m('b1');
SELECT t.eq('otra agencia tampoco', t.cnt($$SELECT 1 FROM public.member_ui_pref$$), 0);
SELECT t.as_anon();
SELECT t.fails($$SELECT public.set_ui_pref('home.x', 'true')$$, 'permission denied', 'anon no guarda preferencias');

-- ---------------------------------------------------------------- datos de ejemplo: cargar
SELECT t.as_m('a3');
SELECT t.fails($$SELECT public.load_sample_data()$$, 'No tenés permiso para cargar datos de ejemplo', 'sin agencia:manage no se cargan');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.load_sample_data()$$, 'permission denied', 'anon no carga');

SELECT t.as_m('a1');
SELECT t.set_id('n_clients_before', (SELECT t.u(count(*)::int) FROM public.client));
SELECT t.eq('carga y cuenta lo que creó', public.load_sample_data() - 'time_entries', '{"clients":3,"projects":3,"tasks":8,"invoices":1}'::jsonb);
SELECT t.eq('3 clientes de ejemplo', t.cnt($$SELECT 1 FROM public.sample_record WHERE table_name = 'client'$$), 3);
SELECT t.eq('un mensual y un puntual al menos', (SELECT string_agg(DISTINCT p.kind, ',' ORDER BY p.kind) FROM public.project p JOIN public.sample_record s ON s.row_id = p.id), 'one_off,retainer');
SELECT t.ok(t.cnt($$SELECT 1 FROM public.time_entry e JOIN public.sample_record s ON s.row_id = e.id$$) >= 9, 'horas de las últimas dos semanas');
SELECT t.eq('las horas son de quien llama, en días hábiles de las últimas dos semanas',
    t.cnt($$SELECT 1 FROM public.time_entry e JOIN public.sample_record s ON s.row_id = e.id
             WHERE e.member_id <> t.id('a1') OR e.date < '2026-11-12'::date - 13 OR e.date >= '2026-11-12' OR extract(isodow FROM e.date) > 5$$), 0);
SELECT t.eq('un borrador de factura con su línea', (SELECT i.status || ':' || i.total_cents FROM public.invoice i JOIN public.sample_record s ON s.row_id = i.id),
    'draft:108900000');
SELECT t.ok(t.cnt($$SELECT 1 FROM public.sample_record WHERE table_name IN ('onboarding_item', 'project_fee', 'invoice_line')$$) > 0, 'se registran también las filas que crean los disparadores');
SELECT t.fails($$SELECT public.load_sample_data()$$, 'ya están cargados', 'no se cargan dos veces');
SELECT t.as_m('a5');
SELECT t.eq('toda la agencia ve qué es de ejemplo', t.cnt($$SELECT 1 FROM public.sample_record WHERE table_name = 'client'$$), 3);
SELECT t.fails($$DELETE FROM public.sample_record$$, 'permission denied', 'nadie toca el registro a mano');
SELECT t.fails($$SELECT public.remove_sample_data()$$, 'No tenés permiso para borrar los datos de ejemplo', 'solo lectura no borra');
SELECT t.as_m('b1');
SELECT t.eq('otra agencia no ve el registro', t.cnt($$SELECT 1 FROM public.sample_record$$), 0);
SELECT t.fails($$SELECT public.remove_sample_data()$$, 'No hay datos de ejemplo', 'otra agencia no tiene nada para borrar');

-- ---------------------------------------------------------------- borrar: exactamente lo de ejemplo
SELECT t.as_m('a1');
SELECT t.ok((public.remove_sample_data() ->> 'kept')::int = 0, 'borra todo sin conservar nada');
SELECT t.as_postgres();
SELECT t.eq('no queda registro', (SELECT count(*)::int FROM public.sample_record WHERE tenant_id = t.id('A')), 0);
SELECT t.eq('vuelve a la misma cantidad de clientes', t.u((SELECT count(*)::int FROM public.client WHERE tenant_id = t.id('A'))), t.id('n_clients_before'));
SELECT t.eq('no quedan proyectos, tareas, horas ni facturas de ejemplo',
    (SELECT count(*)::int FROM public.project WHERE tenant_id = t.id('A') AND name IN ('Redes y pauta mensual', 'SEO y contenidos', 'Rediseño de la tienda online'))
    + (SELECT count(*)::int FROM public.time_entry WHERE tenant_id = t.id('A') AND note = 'Ejemplo')
    + (SELECT count(*)::int FROM public.invoice WHERE tenant_id = t.id('A')), 0);
SELECT t.eq('lo real sigue', (SELECT count(*)::int FROM public.project WHERE id IN (t.id('p1'), t.id('p_internal_A'))), 2);
SELECT t.eq('se libera el período facturado del borrador', (SELECT count(*)::int FROM private.billed_period b JOIN public.invoice_line l ON l.id = b.line_id WHERE l.tenant_id = t.id('A')), 0);

-- ---------------------------------------------------------------- borrar con datos reales colgando
SELECT t.as_m('a1');
SELECT public.load_sample_data();
SELECT t.as_postgres();
SELECT t.set_id('sp3', (SELECT p.id FROM public.project p JOIN public.sample_record s ON s.row_id = p.id WHERE p.kind = 'one_off'));
SELECT t.set_id('sc3', (SELECT client_id FROM public.project WHERE id = t.id('sp3')));
SELECT t.as_m('a3');
INSERT INTO public.time_entry (project_id, date, minutes) VALUES (t.id('sp3'), '2026-11-11', 45);
SELECT t.as_m('a1');
INSERT INTO public.contact (client_id, name) VALUES (t.id('sc3'), 'Contacto real');
SELECT t.fails($$SELECT public.remove_sample_data()$$, 'cargaste 1 contacto, 1 registro de horas sobre ellos', 'avisa qué hay cargado y no borra nada');
SELECT t.eq('no se borró nada', t.cnt($$SELECT 1 FROM public.sample_record WHERE table_name = 'client'$$), 3);
SELECT t.eq('borrar el resto y quedarse con lo usado', (public.remove_sample_data(true) ->> 'removed')::int > 0, true);
SELECT t.as_postgres();
SELECT t.eq('se queda el cliente con lo real y su proyecto', (SELECT count(*)::int FROM public.project WHERE id = t.id('sp3') AND client_id = t.id('sc3')), 1);
SELECT t.eq('las horas reales siguen', (SELECT count(*)::int FROM public.time_entry WHERE project_id = t.id('sp3') AND member_id = t.id('a3')), 1);
SELECT t.eq('las horas de ejemplo de ese proyecto se borran (no las sostiene nada)', (SELECT count(*)::int FROM public.time_entry WHERE project_id = t.id('sp3') AND note = 'Ejemplo'), 0);
SELECT t.eq('el onboarding del cliente conservado se queda con él', (SELECT count(*)::int > 0 FROM public.onboarding_item WHERE client_id = t.id('sc3')), true);
SELECT t.eq('los otros clientes de ejemplo se fueron', (SELECT count(*)::int FROM public.client WHERE tenant_id = t.id('A') AND name IN ('Panadería La Espiga', 'Estudio Ríos & Asociados')), 0);
SELECT t.eq('lo conservado deja de ser de ejemplo', (SELECT count(*)::int FROM public.sample_record WHERE tenant_id = t.id('A')), 0);

-- ---------------------------------------------------------------- borrar con la factura de ejemplo emitida
SELECT t.as_m('a1');
SELECT public.load_sample_data();
SELECT t.as_postgres();
SELECT t.set_id('sinv', (SELECT row_id FROM public.sample_record WHERE tenant_id = t.id('A') AND table_name = 'invoice'));
SELECT t.as_m('a1');
SELECT public.issue_invoice(t.id('sinv'));
SELECT t.fails($$SELECT public.remove_sample_data()$$, 'la factura de ejemplo N° \d+ ya no es un borrador', 'una factura emitida no se borra');
SELECT public.remove_sample_data(true);
SELECT t.as_postgres();
SELECT t.eq('la factura emitida y sus líneas se quedan', (SELECT count(*)::int FROM public.invoice_line WHERE invoice_id = t.id('sinv')), 1);
SELECT t.eq('también su cliente y el proyecto facturado', (SELECT count(*)::int FROM public.client c JOIN public.invoice i ON i.client_id = c.id
    JOIN public.invoice_line l ON l.invoice_id = i.id JOIN public.project p ON p.id = l.project_id WHERE i.id = t.id('sinv')), 1);
SELECT t.eq('el resto se borró', (SELECT count(*)::int FROM public.client WHERE tenant_id = t.id('A') AND name = 'Verde Market'), 1);   -- el de la vuelta anterior

ROLLBACK;
