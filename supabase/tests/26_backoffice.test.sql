-- Backoffice del producto: solo app_developer lo usa; track_visit es lo único que puede llamar anon (y no falla nunca); las métricas
-- cuentan agencias, usuarios y visitas de todo el producto; las notas internas y la lista de administradores.
BEGIN;
\ir _setup.sql

UPDATE auth.users SET email_confirmed_at = now() WHERE id <> t.u(301);
UPDATE auth.users SET last_sign_in_at = now() - interval '2 hours' WHERE id IN (t.u(101), t.u(201));
UPDATE auth.users SET last_sign_in_at = now() - interval '20 days' WHERE id = t.u(102);
INSERT INTO public.app_developer (email) VALUES ('ana@norte.test');

-- ---------------------------------------------------------------- acceso: solo administradores
SELECT t.as_m('a3');
SELECT t.fails('SELECT public.bo_overview()', 'Solo el equipo de Growthfy', 'una persona de agencia no abre el resumen');
SELECT t.fails('SELECT public.bo_agencies()', 'Solo el equipo de Growthfy', 'ni la lista de agencias');
SELECT t.fails($$SELECT public.bo_agency('$$ || t.id('A') || $$')$$, 'Solo el equipo de Growthfy', 'ni una agencia');
SELECT t.fails('SELECT public.bo_users()', 'Solo el equipo de Growthfy', 'ni los usuarios');
SELECT t.fails('SELECT public.bo_traffic()', 'Solo el equipo de Growthfy', 'ni las visitas');
SELECT t.fails($$SELECT public.bo_set_note('$$ || t.id('A') || $$', 'hola')$$, 'Solo el equipo de Growthfy', 'ni escribe notas');
SELECT t.fails($$SELECT public.bo_add_admin('x@y.test')$$, 'Solo el equipo de Growthfy', 'ni se suma como administradora');
SELECT t.fails('SELECT * FROM public.site_visit', 'permission denied', 'no lee las visitas directo');
SELECT t.fails('SELECT * FROM public.tenant_note', 'permission denied', 'ni las notas');
SELECT t.as_anon();
SELECT t.fails('SELECT public.bo_overview()', 'permission denied', 'anon no llama al resumen');

-- ---------------------------------------------------------------- visitas (anon)
SELECT public.track_visit('vis-aaaaaaaa1', '', 'www.google.com', 'google', 'cpc', 'lanzamiento', 'desktop');
SELECT public.track_visit('vis-aaaaaaaa1', 'clientes', NULL, NULL, NULL, NULL, 'desktop');
SELECT public.track_visit('vis-bbbbbbbb2', '', 'www.google.com', NULL, NULL, NULL, 'mobile');
SELECT public.track_visit('vis-cccccccc3', '', 'https://raro.com/x?y=1', NULL, NULL, NULL, 'robot');
SELECT public.track_visit('mal', '', NULL, NULL, NULL, NULL, NULL);
SELECT public.track_visit('vis-dddddddd4', 'ruta con espacios', NULL, NULL, NULL, NULL, NULL);
SELECT public.track_visit(NULL, NULL);
SELECT t.as_m('a1');
SELECT public.track_visit('vis-eeeeeeee5', 'horas', NULL, NULL, NULL, NULL, 'tablet');
SELECT t.as_postgres();
SELECT t.eq('se guardan solo las visitas válidas', (SELECT count(*)::int FROM public.site_visit), 5);
SELECT t.eq('el referrer que no es un host se descarta y el dispositivo raro también', (SELECT count(*)::int FROM public.site_visit WHERE visitor = 'vis-cccccccc3' AND referrer IS NULL AND device IS NULL), 1);
SELECT t.eq('la visita con sesión queda marcada', (SELECT count(*)::int FROM public.site_visit WHERE signed_in), 1);
-- límite por visitante: 120 por hora
INSERT INTO public.site_visit (visitor, path) SELECT 'vis-spamspam1', 'x' FROM generate_series(1, 120);
SELECT t.as_anon();
SELECT public.track_visit('vis-spamspam1', 'x');
SELECT t.as_postgres();
SELECT t.eq('pasado el límite por visitante se descarta', (SELECT count(*)::int FROM public.site_visit WHERE visitor = 'vis-spamspam1'), 120);
DELETE FROM public.site_visit WHERE visitor = 'vis-spamspam1';

-- ---------------------------------------------------------------- resumen
SELECT t.as_m('a1');
SELECT t.eq('la administradora es administradora', public.is_app_developer(), true);
SELECT t.eq('agencias', (public.bo_overview() #>> '{totals,agencies}')::int, 2);
SELECT t.eq('miembros con cuenta', (public.bo_overview() #>> '{totals,members}')::int, 7);
SELECT t.eq('cuentas', (public.bo_overview() #>> '{totals,accounts}')::int, 8);
SELECT t.eq('cuentas sin confirmar el email', (public.bo_overview() #>> '{totals,accounts_unconfirmed}')::int, 1);
SELECT t.eq('cuentas sin agencia', (public.bo_overview() #>> '{totals,accounts_without_agency}')::int, 1);
SELECT t.eq('activos en 24 h', (public.bo_overview() #>> '{active,dau}')::int, 2);
SELECT t.eq('activos en 30 días', (public.bo_overview() #>> '{active,mau}')::int, 3);
SELECT t.eq('agencias activas en 7 días', (public.bo_overview() #>> '{active,agencies_7d}')::int, 2);
SELECT t.eq('visitantes distintos', (public.bo_overview() #>> '{visits,visitors}')::int, 4);
SELECT t.eq('serie de agencias: 30 días', jsonb_array_length(public.bo_overview() #> '{series,agencies}'), 30);
SELECT t.eq('serie de agencias: todas las altas de hoy', (SELECT sum((x ->> 'n')::int)::int FROM jsonb_array_elements(public.bo_overview() #> '{series,agencies}') x), 2);
SELECT t.eq('serie de 90 días', jsonb_array_length(public.bo_overview(90) #> '{series,visitors}'), 90);
SELECT t.eq('tope de 365 días', jsonb_array_length(public.bo_overview(9999) #> '{series,visitors}'), 365);
SELECT t.eq('agencias recientes', jsonb_array_length(public.bo_overview() -> 'recent_agencies'), 2);
SELECT public.submit_bug_report('El botón de guardar no responde', 'clients', '{}');
SELECT t.eq('reportes nuevos', (public.bo_overview() #>> '{support,bugs_new}')::int, 1);
SELECT t.eq('el reporte reciente trae la agencia', public.bo_overview() #>> '{recent_bugs,0,tenant_name}', 'Agencia Norte');

-- ---------------------------------------------------------------- agencias
SELECT t.eq('lista de agencias', jsonb_array_length(public.bo_agencies()), 2);
SELECT t.eq('la dueña de Norte', (SELECT x ->> 'owner_email' FROM jsonb_array_elements(public.bo_agencies()) x WHERE x ->> 'name' = 'Agencia Norte'), 'ana@norte.test');
SELECT t.eq('miembros activos de Norte', (SELECT (x ->> 'members')::int FROM jsonb_array_elements(public.bo_agencies()) x WHERE x ->> 'name' = 'Agencia Norte'), 6);
SELECT t.eq('clientes de Norte sin contar el interno', (SELECT (x ->> 'clients')::int FROM jsonb_array_elements(public.bo_agencies()) x WHERE x ->> 'name' = 'Agencia Norte'), 1);
SELECT t.eq('último ingreso de Sur', (SELECT (x ->> 'last_login_at') IS NOT NULL FROM jsonb_array_elements(public.bo_agencies()) x WHERE x ->> 'name' = 'Agencia Sur'), true);
SELECT t.eq('reportes abiertos de Norte', (SELECT (x ->> 'open_bugs')::int FROM jsonb_array_elements(public.bo_agencies()) x WHERE x ->> 'name' = 'Agencia Norte'), 1);
SELECT t.eq('ficha: personas', jsonb_array_length(public.bo_agency(t.id('A')) -> 'members'), 6);
SELECT t.eq('ficha: la dueña va primero', public.bo_agency(t.id('A')) #>> '{members,0,email}', 'ana@norte.test');
SELECT t.eq('ficha: clientes', (public.bo_agency(t.id('A')) #>> '{counts,clients}')::int, 1);
SELECT t.eq('ficha: reportes', jsonb_array_length(public.bo_agency(t.id('A')) -> 'bugs'), 1);
SELECT t.fails($$SELECT public.bo_agency('00000000-0000-0000-0000-00000000dead')$$, 'La agencia no existe', 'agencia inexistente');

-- ---------------------------------------------------------------- notas internas
SELECT t.eq('sin nota', public.bo_agency(t.id('A')) -> 'note', 'null'::jsonb);
SELECT t.eq('guarda la nota', public.bo_set_note(t.id('A'), '  Pidió demo de IA  ') ->> 'note', 'Pidió demo de IA');
SELECT t.eq('la ficha trae la nota y quién la escribió', public.bo_agency(t.id('A')) #>> '{note,updated_by}', 'ana@norte.test');
SELECT t.eq('la lista marca que tiene nota', (SELECT (x ->> 'has_note')::boolean FROM jsonb_array_elements(public.bo_agencies()) x WHERE x ->> 'name' = 'Agencia Norte'), true);
SELECT t.eq('la nota vacía la borra', public.bo_set_note(t.id('A'), '   '), NULL);
SELECT t.eq('y ya no está', public.bo_agency(t.id('A')) -> 'note', 'null'::jsonb);
SELECT t.fails($$SELECT public.bo_set_note('$$ || t.id('A') || $$', repeat('x', 4001))$$, 'demasiado larga', 'nota muy larga');
SELECT t.fails($$SELECT public.bo_set_note('00000000-0000-0000-0000-00000000dead', 'x')$$, 'La agencia no existe', 'nota de una agencia inexistente');

-- ---------------------------------------------------------------- usuarios
SELECT t.eq('todas las cuentas', jsonb_array_length(public.bo_users()), 8);
SELECT t.eq('la cuenta sin agencia se ve y no tiene agencia', (SELECT (x ->> 'tenant_name') IS NULL AND (x ->> 'confirmed')::boolean = false FROM jsonb_array_elements(public.bo_users()) x WHERE x ->> 'email' = 'nueva@libre.test'), true);
SELECT t.eq('marca a los administradores', (SELECT string_agg(x ->> 'email', ',') FROM jsonb_array_elements(public.bo_users()) x WHERE (x ->> 'is_admin')::boolean), 'ana@norte.test');
SELECT t.eq('rol y agencia de una persona', (SELECT (x ->> 'tenant_name') || '/' || (x ->> 'role') FROM jsonb_array_elements(public.bo_users()) x WHERE x ->> 'email' = 'caro@norte.test'), 'Agencia Norte/Especialista');

-- ---------------------------------------------------------------- visitas
SELECT t.eq('visitas del período', (public.bo_traffic() ->> 'visits')::int, 5);
SELECT t.eq('visitantes', (public.bo_traffic() ->> 'visitors')::int, 4);
SELECT t.eq('visitantes con sesión', (public.bo_traffic() ->> 'signed_in_visitors')::int, 1);
SELECT t.eq('embudo: visitantes sin sesión', (public.bo_traffic() #>> '{funnel,visitors}')::int, 3);
SELECT t.eq('embudo: cuentas nuevas', (public.bo_traffic() #>> '{funnel,accounts}')::int, 8);
SELECT t.eq('embudo: agencias nuevas', (public.bo_traffic() #>> '{funnel,agencies}')::int, 2);
SELECT t.eq('página más vista', public.bo_traffic() #>> '{pages,0,path}', '(inicio)');
SELECT t.eq('primer origen (directo: 3 visitas contra 2)', public.bo_traffic() #>> '{referrers,0,referrer}', '(directo)');
SELECT t.eq('segundo origen', public.bo_traffic() #>> '{referrers,1,referrer}', 'www.google.com');
SELECT t.eq('hay un origen directo', (SELECT count(*)::int FROM jsonb_array_elements(public.bo_traffic() -> 'referrers') x WHERE x ->> 'referrer' = '(directo)'), 1);
SELECT t.eq('campaña con UTM', public.bo_traffic() #>> '{campaigns,0,campaign}', 'lanzamiento');
SELECT t.eq('serie diaria: 30 días', jsonb_array_length(public.bo_traffic() -> 'series'), 30);
SELECT t.eq('dispositivos', jsonb_array_length(public.bo_traffic() -> 'devices'), 4);

-- ---------------------------------------------------------------- administradores
SELECT t.eq('lista de administradores', jsonb_array_length(public.bo_admins()), 1);
SELECT t.eq('y se reconoce a sí misma', public.bo_admins() #>> '{0,is_me}', 'true');
SELECT t.fails($$SELECT public.bo_add_admin('no es un email')$$, 'Revisá el email', 'email inválido');
SELECT public.bo_add_admin('  Nuevo@Norte.test ');
SELECT public.bo_add_admin('nuevo@norte.test');
SELECT t.eq('suma a otra (sin repetir y en minúsculas)', jsonb_array_length(public.bo_admins()), 2);
SELECT t.fails($$SELECT public.bo_remove_admin('ana@norte.test')$$, 'No podés sacarte', 'no se saca a sí misma');
SELECT public.bo_remove_admin('nuevo@norte.test');
SELECT t.eq('saca a la otra', jsonb_array_length(public.bo_admins()), 1);

ROLLBACK;
