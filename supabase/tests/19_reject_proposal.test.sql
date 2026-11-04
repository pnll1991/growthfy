-- reject_proposal(p_proposal_id, p_reason, p_reason_code, p_deal_action): código + detalle, nueva columna reject_reason_code y qué pasa con la oportunidad
-- (Negociación o Perdida; sin tocarla si hay otra propuesta vigente o ya no está abierta); desde el portal, motivo libre y opcional → Negociación.
BEGIN;
\ir _setup.sql

CREATE FUNCTION t.deal_with_proposal(p_k text, p_stage text, p_n int DEFAULT 1) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_deal uuid := t.set_id('d_' || p_k, gen_random_uuid()); i int;
BEGIN
    INSERT INTO public.deal (id, title, company_name, stage, value_cents, currency) VALUES (v_deal, 'Deal ' || p_k, 'Empresa ' || p_k, p_stage, 1000, 'USD');
    FOR i IN 1..p_n LOOP
        INSERT INTO public.proposal (id, deal_id, title, currency) VALUES (t.set_id('pr_' || p_k || i, gen_random_uuid()), v_deal, 'Propuesta ' || p_k || i, 'USD');
        INSERT INTO public.proposal_item (proposal_id, kind, title, unit_cents) VALUES (t.id('pr_' || p_k || i), 'one_off', 'Algo', 100);
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION t.deal_with_proposal(text, text, int) TO authenticated;
SELECT t.as_m('a2');   -- account: crm:*

-- A: rechazo con código y sin detalle → Negociación (por defecto)
SELECT t.deal_with_proposal('A', 'qualified');
SELECT public.send_proposal(t.id('pr_A1'));
SELECT t.eq('al enviarla la oportunidad pasa a proposal', t.val($$SELECT stage FROM public.deal WHERE id = '$$ || t.id('d_A') || $$'$$), 'proposal');
SELECT public.reject_proposal(t.id('pr_A1'), NULL, 'precio');
SELECT t.eq('rechazada con código; sin detalle', t.val($$SELECT concat_ws('/', status, reject_reason_code, coalesce(reject_reason, '-'), rejected_at IS NOT NULL) FROM public.proposal WHERE id = '$$ || t.id('pr_A1') || $$'$$), 'rejected/precio/-/t');
SELECT t.eq('la oportunidad pasa a Negociación y sigue abierta (probabilidad de la etapa)',
    t.val($$SELECT concat_ws('/', stage, probability, lost_at IS NULL, coalesce(lost_reason, '-')) FROM public.deal WHERE id = '$$ || t.id('d_A') || $$'$$), 'negotiation/75/t/-');

-- B: otra propuesta vigente → la oportunidad no se toca
SELECT t.deal_with_proposal('B', 'qualified', 2);
SELECT public.send_proposal(t.id('pr_B1'));
SELECT public.reject_proposal(t.id('pr_B1'), 'No les cerró el alcance', 'alcance', 'lost');
SELECT t.eq('con otra propuesta en borrador, la oportunidad queda como estaba (proposal)', t.val($$SELECT stage FROM public.deal WHERE id = '$$ || t.id('d_B') || $$'$$), 'proposal');
SELECT public.send_proposal(t.id('pr_B2'));
SELECT public.reject_proposal(t.id('pr_B2'), NULL, 'timing');
SELECT t.eq('rechazada la última vigente → Negociación', t.val($$SELECT stage FROM public.deal WHERE id = '$$ || t.id('d_B') || $$'$$), 'negotiation');

-- C: Perdida con código + detalle
SELECT t.deal_with_proposal('C', 'negotiation');
SELECT public.send_proposal(t.id('pr_C1'));
SELECT public.reject_proposal(t.id('pr_C1'), 'Se fueron con otra agencia', 'otro', 'lost');
SELECT t.eq('perdida: lost_reason = «código: detalle», lost_at y probabilidad 0',
    t.val($$SELECT concat_ws('/', stage, lost_reason, lost_at IS NOT NULL, probability) FROM public.deal WHERE id = '$$ || t.id('d_C') || $$'$$), 'lost/otro: Se fueron con otra agencia/t/0');
SELECT t.eq('la propuesta guarda código y detalle', t.val($$SELECT reject_reason_code || '/' || reject_reason FROM public.proposal WHERE id = '$$ || t.id('pr_C1') || $$'$$), 'otro/Se fueron con otra agencia');

-- D: perdida solo con detalle libre (sin código) y solo con código
SELECT t.deal_with_proposal('D', 'negotiation');
SELECT public.send_proposal(t.id('pr_D1'));
SELECT public.reject_proposal(t.id('pr_D1'), 'Cerraron con un freelancer', NULL, 'lost');
SELECT t.eq('sin código: lost_reason = el detalle', t.val($$SELECT lost_reason || '/' || coalesce((SELECT reject_reason_code FROM public.proposal WHERE id = '$$ || t.id('pr_D1') || $$'), '-') FROM public.deal WHERE id = '$$ || t.id('d_D') || $$'$$), 'Cerraron con un freelancer/-');
SELECT t.deal_with_proposal('E', 'negotiation');
SELECT public.send_proposal(t.id('pr_E1'));
SELECT public.reject_proposal(t.id('pr_E1'), NULL, 'competencia', 'lost');
SELECT t.eq('solo código: lost_reason = el código', t.val($$SELECT lost_reason FROM public.deal WHERE id = '$$ || t.id('d_E') || $$'$$), 'competencia');

-- validaciones
SELECT t.deal_with_proposal('F', 'qualified');
SELECT public.send_proposal(t.id('pr_F1'));
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_F1') || $$', NULL)$$, 'al menos 3 caracteres', 'sin código ni detalle');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_F1') || $$', 'no')$$, 'al menos 3 caracteres', 'detalle de 2 caracteres');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_F1') || $$', NULL, 'otro')$$, 'al menos 3 caracteres', 'con «otro» el detalle es obligatorio');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_F1') || $$', 'x', 'otro')$$, 'al menos 3 caracteres', '«otro» con detalle corto');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_F1') || $$', 'Mucho', 'caro')$$, 'Elegí un motivo de la lista', 'código inválido');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_F1') || $$', 'Mucho', 'precio', 'archivar')$$, 'negociación o perdida', 'acción inválida');
SELECT t.eq('nada cambió con los errores', t.val($$SELECT p.status || '/' || d.stage FROM public.proposal p JOIN public.deal d ON d.id = p.deal_id WHERE p.id = '$$ || t.id('pr_F1') || $$'$$), 'sent/proposal');
SELECT public.reject_proposal(t.id('pr_F1'), 'Sin plata', NULL);
SELECT t.eq('un detalle de 3 o más caracteres alcanza (sin código)', t.val($$SELECT status || '/' || coalesce(reject_reason_code, '-') FROM public.proposal WHERE id = '$$ || t.id('pr_F1') || $$'$$), 'rejected/-');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_F1') || $$', 'Otra vez', 'precio')$$, 'ya está marcada como rechazada', 'no se rechaza dos veces');
UPDATE public.proposal SET reject_reason_code = 'alcance' WHERE id = t.id('pr_A1');
SELECT t.eq('el código no se cambia desde el navegador', t.val($$SELECT reject_reason_code FROM public.proposal WHERE id = '$$ || t.id('pr_A1') || $$'$$), 'precio');
INSERT INTO public.proposal (id, title, currency) VALUES (t.set_id('pr_draft', gen_random_uuid()), 'Borrador', 'USD');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_draft') || $$', 'Sin plata', 'precio')$$, 'Primero enviá la propuesta', 'un borrador no se rechaza');

-- una oportunidad ganada o archivada no se toca
SELECT t.deal_with_proposal('G', 'proposal');
SELECT public.send_proposal(t.id('pr_G1'));
UPDATE public.deal SET archived_at = now() WHERE id = t.id('d_G');
SELECT public.reject_proposal(t.id('pr_G1'), 'Sin plata', 'precio', 'lost');
SELECT t.eq('archivada: queda como estaba', t.val($$SELECT stage FROM public.deal WHERE id = '$$ || t.id('d_G') || $$'$$), 'proposal');
SELECT t.deal_with_proposal('H', 'won');
UPDATE public.proposal SET deal_id = t.id('d_H') WHERE id = t.id('pr_draft');
INSERT INTO public.proposal_item (proposal_id, kind, title, unit_cents) VALUES (t.id('pr_draft'), 'one_off', 'Algo', 100);
SELECT public.send_proposal(t.id('pr_draft'));
SELECT public.reject_proposal(t.id('pr_draft'), 'Sin plata', 'precio', 'lost');
SELECT t.eq('ganada: queda ganada', t.val($$SELECT stage FROM public.deal WHERE id = '$$ || t.id('d_H') || $$'$$), 'won');

-- permisos
SELECT t.as_m('a5');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr_B2') || $$', 'Sin plata', 'precio')$$, 'No tenés permiso para rechazar', 'solo lectura no rechaza');

-- ---------------------------------------------------------------- portal: motivo libre y opcional → la oportunidad pasa a Negociación
SELECT t.as_m('a2');
SELECT t.deal_with_proposal('P', 'qualified');
SELECT public.send_proposal(t.id('pr_P1'));
SELECT t.deal_with_proposal('Q', 'qualified');
SELECT public.send_proposal(t.id('pr_Q1'));
SELECT t.as_postgres();
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT SELECT ON t.tok TO anon;
CREATE FUNCTION t.tk(p_k text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT token FROM t.tok WHERE k = p_k $$;
GRANT EXECUTE ON FUNCTION t.tk(text) TO anon;
INSERT INTO public.share_link (id, tenant_id, kind, proposal_id) VALUES (t.set_id('lP', gen_random_uuid()), t.id('A'), 'proposal', t.id('pr_P1')), (t.set_id('lQ', gen_random_uuid()), t.id('A'), 'proposal', t.id('pr_Q1'));
INSERT INTO t.tok SELECT 'P', token FROM public.share_link WHERE id = t.id('lP');
INSERT INTO t.tok SELECT 'Q', token FROM public.share_link WHERE id = t.id('lQ');
SELECT t.as_anon();
SELECT t.eq('rechazo desde el link sin motivo', (public.portal_act(t.tk('P'), 'proposal_reject', '{}') #>> '{proposal,status}'), 'rejected');
SELECT t.eq('con motivo libre (sin código)', (public.portal_act(t.tk('Q'), 'proposal_reject', '{"reason": "Lo vamos a pensar para el año que viene"}') #>> '{proposal,status}'), 'rejected');
SELECT t.as_postgres();
SELECT t.eq('portal: la oportunidad pasa a Negociación, sin código; el motivo queda como detalle',
    t.val($$SELECT string_agg(d.stage || '/' || coalesce(p.reject_reason_code, '-') || '/' || coalesce(p.reject_reason, '-'), ',' ORDER BY d.title)
              FROM public.proposal p JOIN public.deal d ON d.id = p.deal_id WHERE p.id IN ('$$ || t.id('pr_P1') || $$', '$$ || t.id('pr_Q1') || $$')$$),
    'negotiation/-/-,negotiation/-/Lo vamos a pensar para el año que viene');

ROLLBACK;
