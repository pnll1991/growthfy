-- Eliminar oportunidades y propuestas (20261223000200_deal_proposal_delete): solo por delete_deal / delete_proposal, con vista previa.
-- Oportunidades: dueño o dirección (crm:manage + agencia:manage), archivadas o no; una ganada no se borra. Propuestas: un borrador con crm:manage,
-- lo demás dueño o dirección; una aceptada no se borra. Hay que escribir el título si se borra algo más que la fila. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.n(p_sql text) RETURNS int LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE r int; BEGIN EXECUTE 'SELECT count(*)::int FROM ' || p_sql INTO r; RETURN r; END $$;
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon, authenticated, service_role;

-- d_full: prospecto con actividad (sin cliente y con cliente), un borrador con ítem, una enviada (con link) y una versión de la enviada.
-- d_bare: sin nada colgando. d_arch: archivada. d_won: se ganará aceptando su propuesta. d_reopen: tiene una aceptada pero se reabrió.
SELECT t.as_m('a2');
INSERT INTO public.deal (id, title, company_name, value_cents, currency, stage) VALUES
    (t.set_id('d_full', gen_random_uuid()), 'Web Bodegon', 'El Viejo Bodegón', 12000, 'USD', 'proposal'),
    (t.set_id('d_bare', gen_random_uuid()), 'Sin nada', 'Prospecto', 0, 'USD', 'lead'),
    (t.set_id('d_arch', gen_random_uuid()), 'Archivada vieja', 'Otro', 0, 'USD', 'lead'),
    (t.set_id('d_won', gen_random_uuid()), 'Se gana', 'Ganadora SA', 0, 'USD', 'proposal');
INSERT INTO public.deal (id, title, client_id, value_cents, currency, stage) VALUES (t.set_id('d_reopen', gen_random_uuid()), 'Reabierta', t.id('c1'), 0, 'ARS', 'proposal');
INSERT INTO public.activity (tenant_id, deal_id, body, kind) VALUES (t.id('A'), t.id('d_full'), 'Llamada', 'call');
INSERT INTO public.activity (tenant_id, deal_id, client_id, body, kind) VALUES (t.id('A'), t.id('d_full'), t.id('c1'), 'También del cliente', 'note');
INSERT INTO public.proposal (id, deal_id, title, currency) VALUES
    (t.set_id('pr_draft', gen_random_uuid()), t.id('d_full'), 'Borrador web', 'USD'),
    (t.set_id('pr_sent', gen_random_uuid()), t.id('d_full'), 'Web completa', 'USD'),
    (t.set_id('pr_won', gen_random_uuid()), t.id('d_won'), 'La que se acepta', 'USD'),
    (t.set_id('pr_reopen', gen_random_uuid()), t.id('d_reopen'), 'Aceptada y reabierta', 'ARS'),
    (t.set_id('pr_solo', gen_random_uuid()), NULL, 'Borrador suelto', 'ARS');
UPDATE public.proposal SET client_id = t.id('c1') WHERE id = t.id('pr_solo');
INSERT INTO public.proposal_item (proposal_id, position, kind, title, quantity, unit_cents) VALUES
    (t.id('pr_draft'), 0, 'one_off', 'Diseño', 1, 12000), (t.id('pr_sent'), 0, 'one_off', 'Diseño', 1, 12000), (t.id('pr_sent'), 1, 'one_off', 'Hosting', 1, 2000),
    (t.id('pr_won'), 0, 'one_off', 'Setup', 1, 5000), (t.id('pr_reopen'), 0, 'one_off', 'Setup', 1, 5000), (t.id('pr_solo'), 0, 'one_off', 'Extra', 1, 100);
SELECT public.send_proposal(t.id('pr_sent'));
SELECT t.set_id('pr_v2', public.duplicate_proposal(t.id('pr_sent')));
SELECT public.send_proposal(t.id('pr_won'));
SELECT public.send_proposal(t.id('pr_reopen'));
SELECT public.accept_proposal(t.id('pr_won'), 'Lucía', NULL);
SELECT public.accept_proposal(t.id('pr_reopen'), 'Lucía', NULL);
SELECT public.move_deal(t.id('d_reopen'), 'negotiation', 1);
UPDATE public.deal SET archived_at = now() WHERE id = t.id('d_arch');
SELECT t.eq('preparación: d_won ganada, d_reopen reabierta con su propuesta aceptada',
    t.val($$SELECT string_agg(d.stage, ',' ORDER BY d.title) FROM public.deal d WHERE d.id IN ('$$ || t.id('d_won') || $$', '$$ || t.id('d_reopen') || $$')$$), 'negotiation,won');

-- ================================================================= nunca DELETE directo
SELECT t.as_m('a1');
SELECT t.fails($$DELETE FROM public.deal WHERE id = '$$ || t.id('d_bare') || $$'$$, 'se eliminan desde su ficha', 'ni la dueña borra una oportunidad con un DELETE directo');
SELECT t.fails($$DELETE FROM public.proposal WHERE id = '$$ || t.id('pr_draft') || $$'$$, 'se eliminan desde su ficha', 'ni la dueña borra una propuesta con un DELETE directo');
SELECT t.as_m('a2');
SELECT t.fails($$DELETE FROM public.deal WHERE id = '$$ || t.id('d_bare') || $$'$$, 'se eliminan desde su ficha', 'account manager: DELETE directo de oportunidad falla');
SELECT t.fails($$DELETE FROM public.proposal WHERE id = '$$ || t.id('pr_solo') || $$'$$, 'se eliminan desde su ficha', 'account manager: DELETE directo de un borrador falla');

-- ================================================================= oportunidades: permisos
SELECT t.fails($$SELECT public.delete_deal('$$ || t.id('d_bare') || $$')$$, 'Solo la dirección de la agencia puede eliminar oportunidades', 'account manager no elimina oportunidades');
SELECT t.fails($$SELECT public.deal_delete_preview('$$ || t.id('d_bare') || $$')$$, 'Solo la dirección de la agencia puede eliminar oportunidades', 'ni ve la vista previa');
SELECT t.as_m('a5');
SELECT t.fails($$SELECT public.delete_deal('$$ || t.id('d_bare') || $$')$$, 'Solo la dirección', 'solo lectura no elimina');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.delete_deal('$$ || t.id('d_bare') || $$')$$, 'permission denied|iniciar sesión', 'anónimo no elimina');
SELECT t.as_m('b1');
SELECT t.fails($$SELECT public.delete_deal('$$ || t.id('d_bare') || $$')$$, 'no existe o no tenés acceso', 'el dueño de otra agencia no la encuentra');
SELECT t.fails($$SELECT public.deal_delete_preview('$$ || t.id('d_bare') || $$')$$, 'no existe o no tenés acceso', 'ni en la vista previa');
-- agencia:manage sin crm:manage tampoco (hacen falta los dos)
SELECT t.as_postgres();
UPDATE public.member SET grants = ARRAY['agencia:manage'] WHERE id = t.id('a3');
SELECT t.as_m('a3');
SELECT t.fails($$SELECT public.delete_deal('$$ || t.id('d_bare') || $$')$$, 'Solo la dirección', 'agencia:manage sin crm:manage no elimina');
SELECT t.as_postgres();
UPDATE public.member SET grants = '{}' WHERE id = t.id('a3');

-- ================================================================= oportunidades: vista previa y reglas
SELECT t.as_m('a1');
SELECT t.eq('vista previa de d_full: qué se borra y qué queda',
    (SELECT (j ->> 'can_delete') || ' act=' || (j -> 'deletes' ->> 'activities') || ' prop=' || (j -> 'deletes' ->> 'proposals') || ' items=' || (j -> 'deletes' ->> 'proposal_items')
         || ' links=' || (j -> 'deletes' ->> 'share_links') || ' queda_act=' || (j -> 'unlinks' ->> 'client_activities') || ' queda_acep=' || (j -> 'unlinks' ->> 'accepted_proposals')
         || ' confirmar=' || (j ->> 'confirm_required') FROM public.deal_delete_preview(t.id('d_full')) j),
    'true act=1 prop=3 items=5 links=1 queda_act=1 queda_acep=0 confirmar=true');
SELECT t.eq('sin nada colgando no pide escribir el nombre', (SELECT (j ->> 'can_delete') || ' ' || (j ->> 'confirm_required') FROM public.deal_delete_preview(t.id('d_bare')) j), 'true false');
SELECT t.eq('ganada: no se puede', (SELECT (j ->> 'can_delete') || ' ' || (j -> 'blockers' ->> 'won') FROM public.deal_delete_preview(t.id('d_won')) j), 'false 1');
SELECT t.fails($$SELECT public.delete_deal('$$ || t.id('d_won') || $$', 'Se gana')$$, 'ya se ganó.*Archivala', 'ganada: no se elimina, se archiva');
SELECT t.fails($$SELECT public.delete_deal('$$ || t.id('d_full') || $$')$$, 'escribí el nombre de la oportunidad tal cual: «Web Bodegon»', 'con cosas colgando pide el nombre');
SELECT t.fails($$SELECT public.delete_deal('$$ || t.id('d_full') || $$', 'Web')$$, 'escribí el nombre', 'el nombre tiene que coincidir');
SELECT t.eq('nada se borró al fallar', t.n($$public.deal WHERE id = '$$ || t.id('d_full') || $$'$$), 1);

SELECT t.eq('borra d_full (sin distinguir mayúsculas)', (public.delete_deal(t.id('d_full'), '  web bodegon ') ->> 'deleted'), 'true');
SELECT t.eq('la oportunidad no está', t.n($$public.deal WHERE id = '$$ || t.id('d_full') || $$'$$), 0);
SELECT t.eq('sus propuestas (borrador, enviada y versión) se fueron', t.n($$public.proposal WHERE id IN ('$$ || t.id('pr_draft') || $$', '$$ || t.id('pr_sent') || $$', '$$ || t.id('pr_v2') || $$')$$), 0);
SELECT t.eq('con sus ítems y su link', t.n($$public.share_link WHERE label LIKE '%Web completa%'$$) + t.n($$public.proposal_item WHERE title = 'Hosting'$$), 0);
SELECT t.eq('la actividad solo del deal se fue', t.n($$public.activity WHERE body = 'Llamada'$$), 0);
SELECT t.eq('la del cliente queda, sin oportunidad', t.n($$public.activity WHERE body = 'También del cliente' AND deal_id IS NULL AND client_id IS NOT NULL$$), 1);

SELECT t.eq('d_bare sin confirmación', (public.delete_deal(t.id('d_bare')) ->> 'deleted'), 'true');
SELECT t.eq('archivada también se elimina', (public.delete_deal(t.id('d_arch')) ->> 'deleted'), 'true');
SELECT t.eq('reabierta con una aceptada: se puede, la aceptada queda',
    (SELECT (j ->> 'can_delete') || ' ' || (j -> 'unlinks' ->> 'accepted_proposals') || ' ' || (j -> 'deletes' ->> 'proposals') FROM public.deal_delete_preview(t.id('d_reopen')) j), 'true 1 0');
SELECT public.delete_deal(t.id('d_reopen'));
SELECT t.eq('la aceptada sigue, sin oportunidad y con su cliente',
    t.val($$SELECT status || ' ' || (deal_id IS NULL) || ' ' || (client_id IS NOT NULL) FROM public.proposal WHERE id = '$$ || t.id('pr_reopen') || $$'$$), 'accepted true true');

-- ================================================================= propuestas
INSERT INTO public.proposal (id, title, currency, client_id) VALUES
    (t.set_id('p_s', gen_random_uuid()), 'Enviada suelta', 'ARS', t.id('c1')),
    (t.set_id('p_d', gen_random_uuid()), 'Borrador de a1', 'ARS', t.id('c1'));
INSERT INTO public.proposal_item (proposal_id, position, kind, title, quantity, unit_cents) VALUES (t.id('p_s'), 0, 'one_off', 'Algo', 1, 100);
SELECT public.send_proposal(t.id('p_s'));
SELECT t.set_id('p_sv', public.duplicate_proposal(t.id('p_s')));

SELECT t.as_m('a2');   -- account manager: borra borradores, no enviadas
SELECT t.eq('vista previa de un borrador: sin confirmación ni dirección',
    (SELECT (j ->> 'can_delete') || ' ' || (j ->> 'needs_admin') || ' ' || (j ->> 'confirm_required') || ' ' || (j -> 'deletes' ->> 'items') FROM public.proposal_delete_preview(t.id('pr_solo')) j), 'true false false 1');
SELECT t.eq('account manager borra un borrador', (public.delete_proposal(t.id('pr_solo')) ->> 'deleted'), 'true');
SELECT t.eq('se fue con su ítem', t.n($$public.proposal_item WHERE title = 'Extra'$$), 0);
SELECT t.fails($$SELECT public.proposal_delete_preview('$$ || t.id('p_s') || $$')$$, 'Solo la dirección de la agencia puede eliminar una propuesta que ya se envió', 'una enviada: account manager no');
SELECT t.fails($$SELECT public.delete_proposal('$$ || t.id('p_s') || $$', 'Enviada suelta')$$, 'Solo la dirección', 'ni la elimina');
SELECT t.as_m('a5');
SELECT t.fails($$SELECT public.delete_proposal('$$ || t.id('p_d') || $$')$$, 'No tenés permiso para eliminar propuestas', 'solo lectura no borra ni un borrador');
SELECT t.as_m('b1');
SELECT t.fails($$SELECT public.delete_proposal('$$ || t.id('p_d') || $$')$$, 'no existe o no tenés acceso', 'otra agencia no la encuentra');

SELECT t.as_m('a1');
SELECT t.eq('vista previa de la enviada: link, versión y confirmación',
    (SELECT (j ->> 'can_delete') || ' ' || (j ->> 'needs_admin') || ' ' || (j ->> 'confirm_required') || ' links=' || (j -> 'deletes' ->> 'share_links') || ' versiones=' || (j -> 'unlinks' ->> 'versions')
       FROM public.proposal_delete_preview(t.id('p_s')) j), 'true true true links=1 versiones=1');
SELECT t.fails($$SELECT public.delete_proposal('$$ || t.id('p_s') || $$')$$, 'escribí el título de la propuesta tal cual: «Enviada suelta»', 'enviada: pide el título');
SELECT t.eq('la dueña la elimina con el título', (public.delete_proposal(t.id('p_s'), 'ENVIADA SUELTA') ->> 'deleted'), 'true');
SELECT t.eq('el link del cliente se fue con ella', t.n($$public.share_link WHERE label LIKE '%Enviada suelta%'$$), 0);
SELECT t.eq('la versión queda, suelta', t.val($$SELECT (duplicated_from IS NULL)::text FROM public.proposal WHERE id = '$$ || t.id('p_sv') || $$'$$), 'true');
SELECT t.eq('aceptada: no se puede', (SELECT (j ->> 'can_delete') || ' ' || (j -> 'blockers' ->> 'accepted') FROM public.proposal_delete_preview(t.id('pr_won')) j), 'false 1');
SELECT t.fails($$SELECT public.delete_proposal('$$ || t.id('pr_won') || $$', 'La que se acepta')$$, 'el cliente la aceptó', 'aceptada: no se elimina');
SELECT t.eq('la aceptada sigue', t.n($$public.proposal WHERE id = '$$ || t.id('pr_won') || $$'$$), 1);

-- ================================================================= MCP: sin herramientas de borrado, y lo borrado no lo rompe
SELECT t.eq('el MCP no tiene herramienta para borrar oportunidades ni propuestas',
    t.cnt($$SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'assistant' AND p.proname ~ '^t_(delete|archive|remove)_(deal|proposal)'$$), 0);
INSERT INTO t.tok VALUES ('a1r', public.create_assistant_token('a1 lee', 90, false) ->> 'token');
SELECT t.eq('get_pipeline_summary responde después de borrar',
    (public.assistant_call((SELECT token FROM t.tok WHERE k = 'a1r'), 'get_pipeline_summary', '{}'::jsonb) ->> 'ok'), 'true');
SELECT t.eq('get_client_overview responde (actividad y propuestas del cliente)',
    (public.assistant_call((SELECT token FROM t.tok WHERE k = 'a1r'), 'get_client_overview', '{"client":"Cliente Uno"}'::jsonb) ->> 'ok'), 'true');

ROLLBACK;
