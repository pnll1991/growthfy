-- Editar proyectos sin montos (20261223000300_project_edit): proyectos:edit deja cambiar nombre, responsables, fechas y estado y marcar los
-- entregables del mes; el fee, la moneda, las horas, los ajustes, el cliente, el tipo y el archivo siguen con proyectos:manage. El rol de
-- fábrica «Operaciones y contenido» lo tiene (también el de las agencias que ya existían); las excepciones de cada persona se respetan.
-- Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

-- Olga: operaciones y contenido (no es responsable de p1, que es de Beto)
INSERT INTO auth.users (id, email) VALUES (t.u(107), 'olga@norte.test');
INSERT INTO public.member (tenant_id, auth_user_id, name, email, role_id, title, cost_rate_cents, bill_rate_cents, rate_currency, weekly_capacity_minutes)
VALUES (t.id('A'), t.u(107), 'Olga Operaciones', 'olga@norte.test', t.id('role_OPS'), 'Contenido', 400000, 1800000, 'ARS', 2400);
SELECT t.set_id('a7', (SELECT id FROM public.member WHERE auth_user_id = t.u(107)));
SELECT t.set_id('uid_a7', t.u(107));
INSERT INTO public.project_deliverable (id, tenant_id, project_id, name, quantity) VALUES (t.set_id('d1', gen_random_uuid()), t.id('A'), t.id('p1'), 'Posteos', 6);
CREATE FUNCTION t.p1() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
    SELECT concat_ws('|', x.name, x.status, x.start_on, coalesce(x.end_on::text, ''), coalesce(m1.name, ''), coalesce(m2.name, ''), x.fee_cents, x.currency,
                     x.hours_budget_minutes, (x.archived_at IS NOT NULL)::text)
      FROM public.project x LEFT JOIN public.member m1 ON m1.id = x.owner_id LEFT JOIN public.member m2 ON m2.id = x.co_owner_id WHERE x.id = t.id('p1')
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- ================================================================= catálogo y roles
SELECT t.eq('permiso en el catálogo, después de ver proyectos', t.val($$SELECT string_agg(code, ',' ORDER BY sort) FROM public.rbac_permission WHERE module = 'proyectos'$$),
    'proyectos:view,proyectos:edit,proyectos:manage,proyectos:fees');
SELECT t.eq('el rol de fábrica OPS lo tiene', t.val($$SELECT array_to_string(perms, ',') FROM public.role WHERE preset = 'OPS' AND tenant_id = '$$ || t.id('A') || $$'$$),
    'clientes:view,clientes:portal,proyectos:view,proyectos:edit,tareas:*,contenidos:*,horas:own,equipo:view,ia:manage,conexiones:manage');
SELECT t.eq('todos los roles OPS que ven proyectos lo tienen (también los de agencias que ya existían)',
    t.sval($$SELECT count(*)::text FROM public.role WHERE preset = 'OPS' AND private.covers(perms, 'proyectos:view') AND NOT private.covers(perms, 'proyectos:edit')$$), '0');
SELECT t.eq('los demás presets, sin cambios', t.sval($$SELECT string_agg(preset, ',' ORDER BY preset) FROM public.role WHERE tenant_id = '$$ || t.id('A') || $$' AND 'proyectos:edit' = ANY (perms)$$), 'OPS');
SELECT t.as_m('a7');
SELECT t.eq('Olga: proyectos:view y proyectos:edit, sin manage ni fees', (SELECT array_agg(p ORDER BY p) FROM unnest(public.effective_permissions()) p WHERE p LIKE 'proyectos:%'),
    ARRAY['proyectos:edit', 'proyectos:view']);
SELECT t.eq('proyectos:manage incluye proyectos:edit', private.effective_perms(ARRAY['proyectos:manage'], '{}', '{}'), ARRAY['proyectos:edit', 'proyectos:manage', 'proyectos:fees']);
SELECT t.eq('salvo que se le niegue', private.effective_perms(ARRAY['proyectos:manage'], '{}', ARRAY['proyectos:edit']), ARRAY['proyectos:manage', 'proyectos:fees']);
SELECT t.eq('proyectos:edit solo no da fees', private.effective_perms(ARRAY['proyectos:edit'], '{}', '{}'), ARRAY['proyectos:edit']);

-- ================================================================= lo que sí cambia
SELECT t.eq('antes', t.p1(), 'Retainer Uno|active|2026-09-01||Beto Account||10000000|ARS|1200|false');
UPDATE public.project SET name = 'Retainer Uno 2027', co_owner_id = t.id('a7'), end_on = '2027-08-31' WHERE id = t.id('p1');
SELECT t.eq('nombre, segundo responsable y fin del contrato', t.p1(), 'Retainer Uno 2027|active|2026-09-01|2027-08-31|Beto Account|Olga Operaciones|10000000|ARS|1200|false');
UPDATE public.project SET owner_id = t.id('a3'), co_owner_id = NULL, start_on = '2026-10-01' WHERE id = t.id('p1');
SELECT t.eq('responsable principal e inicio', t.p1(), 'Retainer Uno 2027|active|2026-10-01|2027-08-31|Caro Especialista||10000000|ARS|1200|false');
UPDATE public.project SET status = 'paused' WHERE id = t.id('p1');
SELECT t.eq('pausar', t.p1(), 'Retainer Uno 2027|paused|2026-10-01|2027-08-31|Caro Especialista||10000000|ARS|1200|false');
UPDATE public.project SET status = 'active' WHERE id = t.id('p1');
SELECT t.fails($$UPDATE public.project SET end_on = '2026-01-01' WHERE id = '$$ || t.id('p1') || $$'$$, 'fecha de fin', 'las reglas de la base valen igual');

-- ================================================================= lo que no
-- fee y moneda: los frena antes b_project_money_edit (20261222000200_fee_inline: pide proyectos:fees); si no, y_project_edit_scope
SELECT t.fails($$UPDATE public.project SET fee_cents = 1 WHERE id = '$$ || t.id('p1') || $$'$$, 'No tenés permiso para ver ni corregir fees|Solo podés cambiar', 'fee');
SELECT t.fails($$UPDATE public.project SET name = 'Otro', fee_cents = 1 WHERE id = '$$ || t.id('p1') || $$'$$, 'No tenés permiso|Solo podés cambiar', 'fee junto con el nombre: nada');
SELECT t.fails($$UPDATE public.project SET currency = 'USD' WHERE id = '$$ || t.id('p1') || $$'$$, 'No tenés permiso para cambiar la moneda|Solo podés cambiar', 'moneda');
SELECT t.fails($$UPDATE public.project SET hours_budget_minutes = 60 WHERE id = '$$ || t.id('p1') || $$'$$, 'Solo podés cambiar', 'horas incluidas');
SELECT t.fails($$UPDATE public.project SET adjust_index = 'ipc', adjust_every_months = 3, next_adjust_on = '2027-01-01' WHERE id = '$$ || t.id('p1') || $$'$$, 'Solo podés cambiar', 'ajuste');
SELECT t.fails($$UPDATE public.project SET archived_at = now() WHERE id = '$$ || t.id('p1') || $$'$$, 'Solo podés cambiar', 'archivar');
SELECT t.fails($$UPDATE public.project SET client_id = '$$ || t.id('internal_A') || $$' WHERE id = '$$ || t.id('p1') || $$'$$, 'Solo podés cambiar', 'cliente');
SELECT t.fails($$UPDATE public.project SET kind = 'one_off' WHERE id = '$$ || t.id('p1') || $$'$$, 'Solo podés cambiar', 'tipo');
SELECT t.fails($$SELECT public.apply_fee_adjustment('$$ || t.id('p1') || $$', '2027-01-01', 11000000, 'ajuste')$$, 'permiso', 'ajustar el fee');
SELECT t.fails($$INSERT INTO public.project (client_id, name, kind, currency, fee_cents, pricing, start_on) VALUES ('$$ || t.id('c1') || $$', 'Nuevo', 'one_off', 'ARS', 0, 'fixed', '2026-11-01')$$,
    'row-level security', 'crear proyectos');
SELECT t.fails($$INSERT INTO public.project_deliverable (project_id, name, quantity) VALUES ('$$ || t.id('p1') || $$', 'Reels', 2)$$, 'row-level security', 'definir entregables');
DELETE FROM public.project WHERE id = t.id('p1');
SELECT t.eq('ni nada de plata ni archivar ni borrar', t.p1(), 'Retainer Uno 2027|active|2026-10-01|2027-08-31|Caro Especialista||10000000|ARS|1200|false');

-- ================================================================= entregables del mes
SELECT t.eq('marca entregables sin ser responsable', public.set_deliverable_done(t.id('d1'), '2026-11-01', 4), 4);
SELECT t.eq('quedó guardado', t.sval($$SELECT done::text FROM public.deliverable_log WHERE deliverable_id = '$$ || t.id('d1') || $$'$$), '4');
SELECT t.ok(assistant.catalog_write() @> '[{"name":"set_deliverable_done"}]'
            AND (SELECT e ->> 'description' FROM jsonb_array_elements(assistant.catalog_write()) e WHERE e ->> 'name' = 'set_deliverable_done') LIKE '%quien edita proyectos%',
    'el MCP dice quién puede marcar');

-- ================================================================= sin el permiso
SELECT t.as_m('a5');   -- solo lectura
UPDATE public.project SET name = 'Lectura' WHERE id = t.id('p1');
SELECT t.fails($$SELECT public.set_deliverable_done('$$ || t.id('d1') || $$', '2026-11-01', 5)$$, 'No tenés permiso para marcar', 'solo lectura no marca');
SELECT t.as_postgres();
UPDATE public.member SET denies = ARRAY['proyectos:edit'] WHERE id = t.id('a7');
SELECT t.as_m('a7');
UPDATE public.project SET name = 'Negado' WHERE id = t.id('p1');
SELECT t.fails($$SELECT public.set_deliverable_done('$$ || t.id('d1') || $$', '2026-11-01', 5)$$, 'No tenés permiso para marcar', 'con proyectos:edit negado no marca');
SELECT t.as_postgres();
UPDATE public.member SET denies = ARRAY['proyectos:*'] WHERE id = t.id('a7');
SELECT t.as_m('a7');
UPDATE public.project SET name = 'Negado' WHERE id = t.id('p1');
SELECT t.eq('ni solo lectura ni negado cambian nada', t.p1(), 'Retainer Uno 2027|active|2026-10-01|2027-08-31|Caro Especialista||10000000|ARS|1200|false');

-- ================================================================= quien administra proyectos, como siempre
SELECT t.as_m('a2');   -- account: proyectos:*
UPDATE public.project SET hours_budget_minutes = 1500, name = 'Retainer Uno' WHERE id = t.id('p1');
SELECT t.eq('proyectos:manage cambia todo', t.p1(), 'Retainer Uno|active|2026-10-01|2027-08-31|Caro Especialista||10000000|ARS|1500|false');
SELECT t.as_m('a1');
SELECT public.apply_fee_adjustment(t.id('p1'), '2027-01-01', 11000000, 'ajuste');
SELECT t.eq('las RPC siguen andando (el disparador solo mira lo que escribe el navegador)',
    t.sval($$SELECT fee_cents::text FROM public.project_fee WHERE project_id = '$$ || t.id('p1') || $$' AND effective_on = '2027-01-01'$$), '11000000');

-- ================================================================= portal del cliente (clientes:portal)
SELECT t.as_postgres();
UPDATE public.member SET denies = '{}' WHERE id = t.id('a7');
SELECT t.eq('catálogo: clientes:portal después de clientes:manage', t.val($$SELECT string_agg(code, ',' ORDER BY sort) FROM public.rbac_permission WHERE module = 'clientes'$$),
    'clientes:view,clientes:manage,clientes:portal');
SELECT t.eq('clientes:manage lo incluye', private.effective_perms(ARRAY['clientes:manage'], '{}', '{}'), ARRAY['clientes:manage', 'clientes:portal']);
SELECT t.eq('todos los roles OPS que ven clientes lo tienen',
    t.sval($$SELECT count(*)::text FROM public.role WHERE preset = 'OPS' AND private.covers(perms, 'clientes:view') AND NOT private.covers(perms, 'clientes:portal')$$), '0');
SELECT t.eq('de los presets, OPS y los que tienen clientes:* (account)', t.sval($$SELECT string_agg(preset, ',' ORDER BY preset) FROM public.role
    WHERE tenant_id = '$$ || t.id('A') || $$' AND private.covers(perms, 'clientes:portal') AND NOT perms @> ARRAY['*']$$), 'ACCOUNT,OPS');
SELECT t.as_m('a7');
SELECT t.eq('sin link todavía', t.cnt($$SELECT 1 FROM public.share_link WHERE kind = 'portal' AND client_id = '$$ || t.id('c1') || $$'$$), 0);
SELECT t.set_id('sl1', (public.create_share_link('portal', t.id('c1'), NULL, 'Portal de Cliente Uno', NULL)).id);
SELECT t.eq('crea el link del portal y lo lee (con el token)', t.val($$SELECT (length(token) > 20)::text FROM public.share_link WHERE id = '$$ || t.id('sl1') || $$'$$), 'true');
SELECT t.eq('si ya hay uno, create_share_link devuelve el mismo', (public.create_share_link('portal', t.id('c1'), NULL, 'otro', NULL)).id, t.id('sl1'));
SELECT t.fails($$INSERT INTO public.share_link (kind, client_id, label) VALUES ('portal', '$$ || t.id('c1') || $$', 'directo')$$, 'row-level security',
    'tampoco crea un segundo por la API');
SELECT t.fails($$SELECT public.create_share_link('portal', '$$ || t.id('c1') || $$', NULL, 'x', now() + interval '1 day')$$, 'vencimiento', 'el vencimiento lo pone quien administra clientes');
SELECT t.fails($$SELECT public.revoke_share_link('$$ || t.id('sl1') || $$')$$, 'No tenés permiso para revocar|no tenés acceso', 'no lo revoca');
UPDATE public.share_link SET revoked_at = now() WHERE id = t.id('sl1');
SELECT t.eq('ni por la API', t.sval($$SELECT (revoked_at IS NULL)::text FROM public.share_link WHERE id = '$$ || t.id('sl1') || $$'$$), 'true');
SELECT t.fails($$SELECT public.create_share_link('proposal', NULL, gen_random_uuid(), 'x', NULL)$$, 'No tenés permiso para crear este tipo', 'links de propuestas, no');
UPDATE public.client SET name = 'Otro' WHERE id = t.id('c1');
SELECT t.eq('los datos del cliente siguen sin editarse', t.sval($$SELECT name FROM public.client WHERE id = '$$ || t.id('c1') || $$'$$), 'Cliente Uno');
SELECT t.eq('el portal anda con ese link', public.portal_get((SELECT token FROM public.share_link WHERE id = t.id('sl1'))) #>> '{client,name}', 'Cliente Uno');
SELECT t.as_m('a3');   -- especialista: sin clientes:portal
SELECT t.eq('no ve los links del portal', t.cnt($$SELECT 1 FROM public.share_link WHERE kind = 'portal'$$), 0);
SELECT t.fails($$SELECT public.create_share_link('portal', '$$ || t.id('c1') || $$', NULL, 'x', NULL)$$, 'No tenés permiso para crear', 'ni lo crea');
SELECT t.as_postgres();
UPDATE public.member SET denies = ARRAY['clientes:portal'] WHERE id = t.id('a7');
SELECT t.as_m('a7');
SELECT t.eq('negado: no lo ve', t.cnt($$SELECT 1 FROM public.share_link WHERE kind = 'portal'$$), 0);
SELECT t.as_m('a1');   -- dueña: rota y revoca
SELECT t.set_id('sl2', (public.create_share_link('portal', t.id('c1'), NULL, 'Portal nuevo', NULL)).id);
SELECT t.ok(t.id('sl2') <> t.id('sl1'), 'quien administra clientes crea uno nuevo aunque haya otro (rotar)');
SELECT public.revoke_share_link(t.id('sl1'));
SELECT t.eq('y revoca el anterior', t.sval($$SELECT (revoked_at IS NOT NULL)::text FROM public.share_link WHERE id = '$$ || t.id('sl1') || $$'$$), 'true');

ROLLBACK;
