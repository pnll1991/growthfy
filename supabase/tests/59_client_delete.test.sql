-- Archivar y eliminar clientes (20261219000100_client_delete): archivar / restaurar y borrar piden dueño o dirección (clientes:manage +
-- agencia:manage) en la base; el borrado va solo por delete_client, con el nombre escrito y sin facturas, horas ni gastos. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

-- c_dup: duplicado sin movimientos económicos, con de todo lo que se borra con él. c_fac / c_hs / c_gas: con factura, horas y gasto.
INSERT INTO public.client (id, tenant_id, name, currency, status) VALUES
    (t.set_id('c_dup', gen_random_uuid()), t.id('A'), 'Global Solutions', 'ARS', 'onboarding'),
    (t.set_id('c_fac', gen_random_uuid()), t.id('A'), 'Con Factura', 'ARS', 'active'),
    (t.set_id('c_hs', gen_random_uuid()), t.id('A'), 'Con Horas', 'ARS', 'active'),
    (t.set_id('c_gas', gen_random_uuid()), t.id('A'), 'Con Gasto', 'ARS', 'active');
INSERT INTO public.project (id, tenant_id, client_id, name, kind, currency, fee_cents, hours_budget_minutes, start_on, owner_id) VALUES
    (t.set_id('p_dup', gen_random_uuid()), t.id('A'), t.id('c_dup'), 'Retainer duplicado', 'retainer', 'ARS', 5000000, 600, '2026-10-01', t.id('a2')),
    (t.set_id('p_hs', gen_random_uuid()), t.id('A'), t.id('c_hs'), 'Proyecto con horas', 'retainer', 'ARS', 5000000, 600, '2026-10-01', t.id('a2'));
INSERT INTO public.project_deliverable (tenant_id, project_id, name, quantity) VALUES (t.id('A'), t.id('p_dup'), 'Posts', 8);
INSERT INTO public.task (tenant_id, project_id, title) VALUES (t.id('A'), t.id('p_dup'), 'Tarea del proyecto');
INSERT INTO public.task (tenant_id, client_id, title) VALUES (t.id('A'), t.id('c_dup'), 'Tarea suelta del cliente');
INSERT INTO public.content_item (tenant_id, client_id, title) VALUES (t.id('A'), t.id('c_dup'), 'Pieza');
INSERT INTO public.contact (tenant_id, client_id, name) VALUES (t.id('A'), t.id('c_dup'), 'Contacto');
INSERT INTO public.kpi_snapshot (tenant_id, client_id, period, channel, spend_cents) VALUES (t.id('A'), t.id('c_dup'), '2026-10-01', 'meta', 1);
INSERT INTO public.deal (id, tenant_id, title, company_name, value_cents, currency, client_id) VALUES (t.set_id('d_dup', gen_random_uuid()), t.id('A'), 'Deal', 'Global', 1000, 'ARS', t.id('c_dup'));
INSERT INTO public.invoice (tenant_id, client_id, currency, tax_pct) VALUES (t.id('A'), t.id('c_fac'), 'ARS', 0);   -- un borrador también cuenta
INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes) VALUES (t.id('A'), t.id('a2'), t.id('p_hs'), '2026-11-10', 30);
INSERT INTO public.expense (tenant_id, client_id, description, amount_cents) VALUES (t.id('A'), t.id('c_gas'), 'Pauta', 1000);

-- ================================================================= archivar: solo dueño o dirección
SELECT t.as_m('a2');   -- account manager: clientes:manage, sin agencia:manage
SELECT t.fails($$UPDATE public.client SET archived_at = now() WHERE id = '$$ || t.id('c_dup') || $$'$$, 'Solo la dirección de la agencia puede archivar', 'account manager no archiva');
UPDATE public.client SET notes = 'sigue editando' WHERE id = t.id('c_dup');
SELECT t.eq('account manager sigue editando el cliente', t.val($$SELECT notes FROM public.client WHERE id = '$$ || t.id('c_dup') || $$'$$), 'sigue editando');
SELECT t.fails($$INSERT INTO public.client (name, archived_at) VALUES ('Nace archivado', now())$$, 'Solo la dirección de la agencia puede archivar', 'ni lo crea ya archivado');
SELECT t.as_m('a3');   -- especialista: solo ve
UPDATE public.client SET archived_at = now() WHERE id = t.id('c_dup');
SELECT t.eq('sin clientes:manage no archiva (RLS)', t.sval($$SELECT (archived_at IS NULL)::text FROM public.client WHERE id = '$$ || t.id('c_dup') || $$'$$), 'true');
SELECT t.as_m('a1');   -- dueña
UPDATE public.client SET archived_at = now() WHERE id = t.id('c_dup');
SELECT t.eq('la dueña archiva', t.val($$SELECT (archived_at IS NOT NULL)::text FROM public.client WHERE id = '$$ || t.id('c_dup') || $$'$$), 'true');
SELECT t.as_m('a2');
SELECT t.fails($$UPDATE public.client SET archived_at = NULL WHERE id = '$$ || t.id('c_dup') || $$'$$, 'Solo la dirección de la agencia puede archivar', 'account manager no restaura');
SELECT t.as_m('a1');
UPDATE public.client SET archived_at = NULL WHERE id = t.id('c_dup');
SELECT t.eq('la dueña restaura', t.val($$SELECT (archived_at IS NULL)::text FROM public.client WHERE id = '$$ || t.id('c_dup') || $$'$$), 'true');
SELECT t.as_m('b1');
UPDATE public.client SET archived_at = now() WHERE id = t.id('c_dup');
SELECT t.eq('otra agencia no archiva', t.sval($$SELECT (archived_at IS NULL)::text FROM public.client WHERE id = '$$ || t.id('c_dup') || $$'$$), 'true');

-- un rol a medida con agencia:manage pero sin clientes:manage tampoco (hacen falta los dos)
SELECT t.as_postgres();
UPDATE public.member SET grants = ARRAY['agencia:manage'] WHERE id = t.id('a3');
SELECT t.as_m('a3');
UPDATE public.client SET archived_at = now() WHERE id = t.id('c_dup');
SELECT t.eq('agencia:manage sin clientes:manage no archiva', t.sval($$SELECT (archived_at IS NULL)::text FROM public.client WHERE id = '$$ || t.id('c_dup') || $$'$$), 'true');
SELECT t.fails($$SELECT public.client_delete_preview('$$ || t.id('c_dup') || $$')$$, 'Solo la dirección de la agencia puede eliminar', 'ni ve la vista previa del borrado');
SELECT t.as_postgres();
UPDATE public.member SET grants = '{}' WHERE id = t.id('a3');

-- ================================================================= borrar: nunca directo
SELECT t.as_m('a1');
SELECT t.fails($$DELETE FROM public.client WHERE id = '$$ || t.id('c_dup') || $$'$$, 'se eliminan desde su ficha', 'ni la dueña borra con un DELETE directo');
SELECT t.as_m('a2');
SELECT t.fails($$DELETE FROM public.client WHERE id = '$$ || t.id('c_gas') || $$'$$, 'se eliminan desde su ficha', 'account manager: DELETE directo falla');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_dup') || $$', 'Global Solutions')$$, 'Solo la dirección de la agencia puede eliminar', 'account manager no elimina');
SELECT t.fails($$SELECT public.client_delete_preview('$$ || t.id('c_dup') || $$')$$, 'Solo la dirección de la agencia puede eliminar', 'account manager no ve la vista previa');
SELECT t.as_m('a5');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_dup') || $$', 'Global Solutions')$$, 'Solo la dirección de la agencia puede eliminar', 'solo lectura no elimina');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_dup') || $$', 'Global Solutions')$$, 'permission denied|iniciar sesión', 'anónimo no elimina');
SELECT t.as_m('b1');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_dup') || $$', 'Global Solutions')$$, 'no existe o no tenés acceso', 'el dueño de otra agencia no lo encuentra');
SELECT t.fails($$SELECT public.client_delete_preview('$$ || t.id('c_dup') || $$')$$, 'no existe o no tenés acceso', 'ni lo ve en la vista previa');

-- ================================================================= vista previa y reglas
SELECT t.as_m('a1');
SELECT t.eq('vista previa: se puede y qué se lleva', (SELECT (j ->> 'can_delete') || ' ' || (j -> 'deletes' ->> 'projects') || ' ' || (j -> 'deletes' ->> 'tasks') || ' ' || (j -> 'deletes' ->> 'content_items')
        || ' ' || (j -> 'deletes' ->> 'contacts') || ' ' || (j -> 'deletes' ->> 'onboarding_items') || ' ' || (j -> 'deletes' ->> 'kpi_snapshots') || ' ' || (j -> 'unlinks' ->> 'deals')
    FROM public.client_delete_preview(t.id('c_dup')) j), 'true 1 2 1 1 8 1 1');
SELECT t.eq('con factura (aunque sea borrador) no se puede', (SELECT (j ->> 'can_delete') || ' ' || (j -> 'blockers' ->> 'invoices') FROM public.client_delete_preview(t.id('c_fac')) j), 'false 1');
SELECT t.eq('con horas no se puede', (SELECT (j ->> 'can_delete') || ' ' || (j -> 'blockers' ->> 'time_entries') FROM public.client_delete_preview(t.id('c_hs')) j), 'false 1');
SELECT t.eq('con gastos no se puede', (SELECT (j ->> 'can_delete') || ' ' || (j -> 'blockers' ->> 'expenses') FROM public.client_delete_preview(t.id('c_gas')) j), 'false 1');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_fac') || $$', 'Con Factura')$$, 'tiene 1 factura\. Archivalo', 'con factura: no se elimina, se archiva');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_hs') || $$', 'Con Horas')$$, 'tiene 1 carga de horas\. Archivalo', 'con horas: no se elimina');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_gas') || $$', 'Con Gasto')$$, 'tiene 1 gasto\. Archivalo', 'con gastos: no se elimina');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('internal_A') || $$', 'x')$$, 'interno de la agencia no se puede eliminar', 'el cliente interno no se elimina');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_dup') || $$', 'Global')$$, 'escribí el nombre del cliente tal cual', 'sin el nombre completo no se elimina');
SELECT t.fails($$SELECT public.delete_client('$$ || t.id('c_dup') || $$', NULL)$$, 'escribí el nombre del cliente tal cual', 'sin confirmación no se elimina');
SELECT t.eq('nada se borró todavía', t.cnt($$SELECT 1 FROM public.client WHERE name IN ('Global Solutions', 'Con Factura', 'Con Horas', 'Con Gasto')$$), 4);

-- ================================================================= borrar en serio
SELECT t.ok((public.delete_client(t.id('c_dup'), '  global solutions ') ->> 'deleted')::boolean, 'la dueña elimina escribiendo el nombre (sin distinguir mayúsculas ni espacios)');
SELECT t.as_postgres();
SELECT t.eq('se fue el cliente con sus proyectos, tareas, contenidos, contactos, onboarding, KPIs y entregables',
    (SELECT count(*)::int FROM public.client WHERE id = t.id('c_dup')) + (SELECT count(*)::int FROM public.project WHERE id = t.id('p_dup'))
    + (SELECT count(*)::int FROM public.task WHERE title IN ('Tarea del proyecto', 'Tarea suelta del cliente')) + (SELECT count(*)::int FROM public.content_item WHERE title = 'Pieza')
    + (SELECT count(*)::int FROM public.contact WHERE client_id = t.id('c_dup')) + (SELECT count(*)::int FROM public.onboarding_item WHERE client_id = t.id('c_dup'))
    + (SELECT count(*)::int FROM public.kpi_snapshot WHERE client_id = t.id('c_dup')) + (SELECT count(*)::int FROM public.project_deliverable WHERE project_id = t.id('p_dup')), 0);
SELECT t.eq('la oportunidad queda, sin cliente', (SELECT (client_id IS NULL)::text FROM public.deal WHERE id = t.id('d_dup')), 'true');
SELECT t.eq('el resto de la agencia no se tocó', (SELECT count(*)::int FROM public.client WHERE tenant_id = t.id('A') AND NOT is_internal), 4);
SELECT t.eq('ni la otra agencia', (SELECT count(*)::int FROM public.client WHERE tenant_id = t.id('B') AND NOT is_internal), 1);

-- sin la factura en borrador, el cliente ya se puede eliminar
DELETE FROM public.invoice WHERE client_id = t.id('c_fac');
SELECT t.as_m('a1');
SELECT t.ok((public.delete_client(t.id('c_fac'), 'Con Factura') ->> 'deleted')::boolean, 'borrado el borrador de factura, se elimina');

-- ================================================================= el MCP no archiva ni borra clientes
SELECT t.as_postgres();
SELECT t.eq('el MCP no tiene herramientas para borrar ni archivar clientes', (SELECT count(*)::int FROM jsonb_array_elements(assistant.catalog_read() || assistant.catalog_write()) x
    WHERE x ->> 'name' ~ '(delete|archive|remove).*client'), 0);

ROLLBACK;
