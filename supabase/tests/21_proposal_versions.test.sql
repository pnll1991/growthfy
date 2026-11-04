-- Versiones de propuesta: duplicated_from / superseded_at los fija la base; duplicate_proposal vincula la copia y limpia la marca de cambios;
-- send_proposal(id, true) reemplaza la original (enviada o vista) y revoca sus links sin cambiar su estado; una reemplazada no se reenvía ni se comparte,
-- el portal la marca como reemplazada y no admite respuestas; y no avisa vencimiento, vista ni cambios. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT SELECT ON t.tok TO anon, authenticated;
CREATE FUNCTION t.tk(p_k text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT token FROM t.tok WHERE k = p_k $$;
GRANT EXECUTE ON FUNCTION t.tk(text) TO anon, authenticated;
CREATE FUNCTION t.prop(p_k text, p_deal uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO public.proposal (id, deal_id, title, currency) VALUES (t.set_id(p_k, gen_random_uuid()), p_deal, 'Propuesta ' || p_k, 'USD');
    INSERT INTO public.proposal_item (proposal_id, kind, title, unit_cents) VALUES (t.id(p_k), 'one_off', 'Algo', 100);
END $$;
GRANT EXECUTE ON FUNCTION t.prop(text, uuid) TO authenticated;

SELECT t.as_m('b1');
INSERT INTO public.proposal (id, title, currency) VALUES (t.set_id('prb', gen_random_uuid()), 'De B', 'USD');

SELECT t.as_m('a2');   -- crm:*
INSERT INTO public.deal (id, title, company_name, stage, owner_id) VALUES (t.set_id('d1', gen_random_uuid()), 'Deal uno', 'Empresa Uno', 'qualified', t.id('a2'));
SELECT t.prop('v1', t.id('d1'));
SELECT t.eq('una propuesta nueva no es versión de nada', t.val($$SELECT (duplicated_from IS NULL AND superseded_at IS NULL)::text FROM public.proposal WHERE id = '$$ || t.id('v1') || $$'$$), 'true');
SELECT public.send_proposal(t.id('v1'));
SELECT t.as_postgres();
UPDATE public.proposal SET changes_requested_at = '2026-11-10 12:00+00' WHERE id = t.id('v1');
SELECT t.as_m('a2');

-- duplicar vincula con la original y limpia lo que no se hereda
SELECT t.set_id('v2', public.duplicate_proposal(t.id('v1')));
SELECT t.eq('la copia: borrador, vinculada a la original, sin reemplazo ni cambios pedidos',
    t.val($$SELECT concat_ws('/', status, duplicated_from = '$$ || t.id('v1') || $$', superseded_at IS NULL, changes_requested_at IS NULL, number) FROM public.proposal WHERE id = '$$ || t.id('v2') || $$'$$), 'draft/t/t/t/2');
SELECT t.eq('la original no cambia', t.val($$SELECT status || '/' || (superseded_at IS NULL) || '/' || (changes_requested_at IS NOT NULL) FROM public.proposal WHERE id = '$$ || t.id('v1') || $$'$$), 'sent/true/true');
-- desde el navegador no se escribe
UPDATE public.proposal SET duplicated_from = NULL, superseded_at = now() WHERE id = t.id('v2');
SELECT t.eq('duplicated_from / superseded_at no se tocan a mano', t.val($$SELECT (duplicated_from = '$$ || t.id('v1') || $$')::text || '/' || (superseded_at IS NULL) FROM public.proposal WHERE id = '$$ || t.id('v2') || $$'$$), 'true/true');
INSERT INTO public.proposal (id, title, currency, duplicated_from, superseded_at) VALUES (t.set_id('v_x', gen_random_uuid()), 'Directa', 'USD', t.id('v1'), now());
SELECT t.eq('ni al crear', t.val($$SELECT (duplicated_from IS NULL AND superseded_at IS NULL)::text FROM public.proposal WHERE id = '$$ || t.id('v_x') || $$'$$), 'true');
SELECT t.fails($$SELECT public.duplicate_proposal('$$ || t.id('prb') || $$')$$, 'no existe o no tenés acceso', 'no duplica propuestas de B');
-- la copia de otra agencia no se cuelga
SELECT t.as_postgres();
SELECT t.fails($$UPDATE public.proposal SET duplicated_from = '$$ || t.id('prb') || $$' WHERE id = '$$ || t.id('v2') || $$'$$, 'no existe en esta agencia', 'duplicated_from de otra agencia (el guardián vale también sin RLS)');
SELECT t.as_m('a2');

-- enviar la versión nueva SIN reemplazar: la original sigue vigente
SELECT t.set_id('l_v1', (SELECT id FROM public.share_link WHERE proposal_id = t.id('v1') AND revoked_at IS NULL));
SELECT public.send_proposal(t.id('v2'), false);
SELECT t.eq('sin reemplazar, la original sigue con su link vigente', t.val($$SELECT (superseded_at IS NULL)::text || '/' || (SELECT count(*) FROM public.share_link WHERE proposal_id = '$$ || t.id('v1') || $$' AND revoked_at IS NULL) FROM public.proposal WHERE id = '$$ || t.id('v1') || $$'$$), 'true/1');

-- v3 reemplaza a v2 (enviada, con link): con p_supersede_original = true
SELECT t.set_id('v3', public.duplicate_proposal(t.id('v2')));
SELECT public.send_proposal(t.id('v3'), true);
SELECT t.eq('la original (v2, enviada) queda reemplazada: estado igual, superseded_at y sin links vigentes',
    t.val($$SELECT status || '/' || (superseded_at IS NOT NULL) || '/' || (SELECT count(*) FROM public.share_link WHERE proposal_id = '$$ || t.id('v2') || $$' AND revoked_at IS NULL) FROM public.proposal WHERE id = '$$ || t.id('v2') || $$'$$), 'sent/true/0');
SELECT t.eq('la v3 tiene su propio link vigente', t.val($$SELECT count(*) FROM public.share_link WHERE proposal_id = '$$ || t.id('v3') || $$' AND revoked_at IS NULL$$), '1');
SELECT t.eq('la v1 (original de v2) no se toca', t.val($$SELECT (superseded_at IS NULL)::text FROM public.proposal WHERE id = '$$ || t.id('v1') || $$'$$), 'true');
SELECT t.fails($$SELECT public.send_proposal('$$ || t.id('v2') || $$')$$, 'fue reemplazada por una versión nueva', 'una reemplazada no se reenvía');
SELECT t.fails($$SELECT public.create_share_link('proposal', NULL, '$$ || t.id('v2') || $$', NULL, NULL)$$, 'fue reemplazada por una versión nueva', 'ni se le crea un link');

-- si la original ya no está enviada o vista no se marca: aceptada / rechazada / borrador
SELECT t.set_id('r1', public.duplicate_proposal(t.id('v3')));
SELECT t.as_postgres();
UPDATE public.proposal SET status = 'rejected', rejected_at = now() WHERE id = t.id('v3');
SELECT t.as_m('a2');
SELECT public.send_proposal(t.id('r1'), true);
SELECT t.eq('rechazada: no se marca como reemplazada', t.val($$SELECT (superseded_at IS NULL)::text FROM public.proposal WHERE id = '$$ || t.id('v3') || $$'$$), 'true');
SELECT t.prop('solo', NULL);
SELECT public.send_proposal(t.id('solo'), true);
SELECT t.eq('p_supersede_original sin duplicated_from no hace nada', t.val($$SELECT (superseded_at IS NULL)::text FROM public.proposal WHERE id = '$$ || t.id('solo') || $$'$$), 'true');
SELECT t.as_m('a5');
SELECT t.fails($$SELECT public.send_proposal('$$ || t.id('v2') || $$', true)$$, 'No tenés permiso para enviar', 'solo lectura no envía');

-- ---------------------------------------------------------------- portal
SELECT t.as_postgres();
-- v2 está reemplazada con sus links revocados: link nuevo hecho a mano (como si la agencia no lo hubiera revocado) para ver el estado
INSERT INTO public.share_link (id, tenant_id, kind, proposal_id) VALUES (t.set_id('l_v2', gen_random_uuid()), t.id('A'), 'proposal', t.id('v2')),
    (t.set_id('l_v3b', gen_random_uuid()), t.id('A'), 'proposal', t.id('r1'));
INSERT INTO t.tok SELECT replace(k, 'l_', ''), l.token FROM t.ids JOIN public.share_link l ON l.id = t.ids.id WHERE k IN ('l_v1', 'l_v2');
SELECT t.as_anon();
SELECT t.eq('portal_get de una reemplazada: superseded = true', (public.portal_get(t.tk('v2')) #>> '{proposal,superseded}'), 'true');
SELECT t.eq('y de una vigente, false', (public.portal_get(t.tk('v1')) #>> '{proposal,superseded}'), 'false');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('v2') || $$', 'proposal_accept', '{"name": "Ana", "email": "a@b.co"}')$$, '^Esta propuesta fue reemplazada: pedile el link nuevo a la agencia\.$', 'no se acepta una reemplazada');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('v2') || $$', 'proposal_reject', '{}')$$, 'fue reemplazada', 'ni se rechaza');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('v2') || $$', 'proposal_changes', '{"comment": "Cambien algo"}')$$, 'fue reemplazada', 'ni se piden cambios');
SELECT t.as_postgres();
SELECT t.eq('nada cambió en la reemplazada', t.val($$SELECT status || '/' || (changes_requested_at IS NULL) FROM public.proposal WHERE id = '$$ || t.id('v2') || $$'$$), 'sent/true');
-- los links que revocó send_proposal dan el error genérico
SELECT t.eq('el link viejo de v2 (revocado al reemplazarla) ya no existe para el cliente',
    (SELECT count(*) FROM public.share_link WHERE proposal_id = t.id('v2') AND revoked_at IS NOT NULL), 1::bigint);
UPDATE public.share_link SET revoked_at = now() WHERE id = t.id('l_v2');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.portal_get('$$ || t.tk('v2') || $$')$$, '^Este link no existe o ya no está disponible\.$', 'revocado: error genérico');

-- ---------------------------------------------------------------- alertas: una reemplazada no avisa
SELECT t.as_postgres();
UPDATE public.proposal SET status = 'viewed', viewed_at = '2026-11-01 12:00+00', valid_until = '2026-11-13', superseded_at = NULL WHERE id = t.id('v2');
UPDATE public.proposal SET changes_requested_at = '2026-11-10 12:00+00' WHERE id = t.id('v2');
SELECT t.as_m('a2');
SELECT t.eq('vista y vigente: vence, la abrió hace días y pidió cambios (3 avisos)',
    (SELECT string_agg(a ->> 'rule', ',' ORDER BY a ->> 'rule') FROM public.current_alerts() a WHERE a ->> 'entity_id' = t.id('v2')::text), 'proposal_changes,proposal_expiring,proposal_viewed');
SELECT t.as_postgres();
SELECT set_config('role', 'postgres', true);
UPDATE public.proposal SET superseded_at = now() WHERE id = t.id('v2');
SELECT t.as_m('a2');
SELECT t.eq('reemplazada: ni vence, ni vista, ni cambios', (SELECT count(*)::int FROM public.current_alerts() a WHERE a ->> 'entity_id' = t.id('v2')::text), 0);

ROLLBACK;
