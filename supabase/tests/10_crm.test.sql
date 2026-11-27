-- Comercial: oportunidades (deal), actividades de oportunidad, propuestas (numeración, totales, estado solo por RPC), send/accept/reject/duplicate,
-- win_deal y la conversión de accept_proposal (cliente nuevo con la regla «Cliente nuevo desde una oportunidad», proyectos con start_on/end_on,
-- rollover, ajuste; deal ganado; no dos veces; ni vencida ni rechazada). Aislamiento entre agencias y permisos crm:*. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

-- ---------------------------------------------------------------- B tiene lo suyo
SELECT t.as_m('b1');
INSERT INTO public.deal (id, title, company_name, value_cents, currency) VALUES (t.set_id('db1', gen_random_uuid()), 'Deal de B', 'Empresa B', 1000, 'ARS');
INSERT INTO public.proposal (id, title, currency) VALUES (t.set_id('prb1', gen_random_uuid()), 'Propuesta de B', 'ARS');
SELECT t.eq('B: su primera propuesta es la N° 1', t.val($$SELECT number FROM public.proposal WHERE id = '$$ || t.id('prb1') || $$'$$), '1');

-- ---------------------------------------------------------------- oportunidades
SELECT t.as_m('a2');   -- account: crm:*
INSERT INTO public.deal (id, title, company_name, contact_name, contact_email, contact_phone, value_cents, currency, owner_id, notes)
VALUES (t.set_id('d1', gen_random_uuid()), '  Retainer de performance ', 'Andes Outdoor', 'Lucía Bravo', 'lucia@andes.test', '+54 9 11 5555-0000', 180000, 'USD', t.id('a2'),
        'Quieren arrancar en diciembre.');
SELECT t.eq('título sin espacios, etapa lead y probabilidad por defecto 10',
    t.val($$SELECT title || '/' || stage || '/' || probability FROM public.deal WHERE id = '$$ || t.id('d1') || $$'$$), 'Retainer de performance/lead/10');
SELECT t.fails($$INSERT INTO public.deal (title) VALUES ('Sin empresa')$$, 'Elegí un cliente existente o escribí el nombre de la empresa', 'sin cliente ni empresa');
SELECT t.fails($$INSERT INTO public.deal (title, company_name) VALUES ('x', 'Y')$$, 'al menos 2 caracteres', 'título corto');
SELECT t.eq('move_deal → qualified: probabilidad de la etapa (no se había tocado)', (public.move_deal(t.id('d1'), 'qualified', 2.5)).probability, 25);
SELECT t.eq('move_deal guarda la posición', t.val($$SELECT position FROM public.deal WHERE id = '$$ || t.id('d1') || $$'$$), '2.5');
UPDATE public.deal SET probability = 40 WHERE id = t.id('d1');
SELECT t.eq('probabilidad tocada a mano: se respeta al cambiar de etapa', (public.move_deal(t.id('d1'), 'negotiation', 1)).probability, 40);
SELECT t.fails($$SELECT public.move_deal('$$ || t.id('d1') || $$', 'lost', 1)$$, 'Para marcarla como perdida indicá el motivo', 'perder exige motivo');
SELECT t.fails($$SELECT public.move_deal('$$ || t.id('d1') || $$', 'cerrado', 1)$$, 'Elegí una etapa válida', 'etapa inválida');
SELECT t.eq('perdida: motivo, lost_at y probabilidad 0',
    (SELECT d.lost_reason || '/' || (d.lost_at IS NOT NULL) || '/' || d.probability FROM public.move_deal(t.id('d1'), 'lost', 1, 'precio: eligieron otro') d), 'precio: eligieron otro/true/0');
SELECT t.eq('reabierta: sin lost_at ni motivo', (SELECT (d.lost_at IS NULL AND d.lost_reason IS NULL)::text FROM public.move_deal(t.id('d1'), 'proposal', 1) d), 'true');
UPDATE public.deal SET last_activity_at = '2020-01-01' WHERE id = t.id('d1');
SELECT t.eq('last_activity_at no se escribe desde el navegador', t.val($$SELECT coalesce(last_activity_at::text, 'null') FROM public.deal WHERE id = '$$ || t.id('d1') || $$'$$), 'null');

-- actividades de oportunidad: al menos un dueño; last_activity_at = la última
INSERT INTO public.activity (deal_id, kind, body, happened_at) VALUES (t.id('d1'), 'call', 'Primera llamada', '2026-11-05 15:00+00'), (t.id('d1'), 'email', 'Mandé info', '2026-11-08 15:00+00');
SELECT t.eq('last_activity_at = la actividad más reciente', t.val($$SELECT last_activity_at FROM public.deal WHERE id = '$$ || t.id('d1') || $$'$$)::timestamptz, '2026-11-08 15:00+00'::timestamptz);
SELECT t.fails($$INSERT INTO public.activity (kind, body) VALUES ('note', 'huérfana')$$, 'activity_one_parent|row-level security', 'una actividad necesita cliente u oportunidad');
INSERT INTO public.activity (client_id, deal_id, kind, body) VALUES (t.id('c1'), t.id('d1'), 'note', 'De los dos');
SELECT t.eq('una actividad puede ser del cliente y de la oportunidad a la vez', t.cnt($$SELECT 1 FROM public.activity WHERE deal_id = '$$ || t.id('d1') || $$'$$), 3);

-- permisos: especialista sin crm no ve ni carga; solo lectura ve y no escribe; finanzas ve
SELECT t.as_m('a3');
SELECT t.eq('especialista (sin crm) no ve oportunidades', t.cnt('SELECT 1 FROM public.deal'), 0);
SELECT t.eq('ni sus actividades (sí las del cliente)', t.cnt($$SELECT 1 FROM public.activity WHERE deal_id IS NOT NULL AND client_id IS NULL$$), 0);
SELECT t.eq('la actividad que también es del cliente la ve por clientes:view', t.cnt($$SELECT 1 FROM public.activity WHERE body = 'De los dos'$$), 1);
SELECT t.fails($$INSERT INTO public.deal (title, company_name) VALUES ('Intento', 'Z')$$, 'row-level security', 'especialista no crea oportunidades');
SELECT t.fails($$SELECT public.move_deal('$$ || t.id('d1') || $$', 'won', 1)$$, 'No tenés permiso para mover oportunidades', 'especialista no mueve');
SELECT t.as_m('a5');
SELECT t.eq('solo lectura ve oportunidades y sus actividades', t.cnt('SELECT 1 FROM public.deal') || '/' || t.cnt('SELECT 1 FROM public.activity WHERE deal_id IS NOT NULL'), '1/3');
SELECT t.fails($$INSERT INTO public.activity (deal_id, body) VALUES ('$$ || t.id('d1') || $$', 'x')$$, 'row-level security', 'solo lectura no carga actividades de oportunidad');
UPDATE public.deal SET title = 'hackeado' WHERE id = t.id('d1');
SELECT t.as_m('a4');
SELECT t.eq('finanzas ve (crm:view) y el UPDATE de solo lectura no pasó', t.val($$SELECT title FROM public.deal WHERE id = '$$ || t.id('d1') || $$'$$), 'Retainer de performance');

-- aislamiento
SELECT t.as_m('a1');
SELECT t.eq('A no ve oportunidades ni propuestas de B', t.cnt('SELECT 1 FROM public.deal WHERE tenant_id <> private.current_tenant()') || '/' || t.cnt('SELECT 1 FROM public.proposal'), '0/0');
SELECT t.fails($$INSERT INTO public.deal (title, client_id) VALUES ('Upsell', '$$ || t.id('cb1') || $$')$$, 'El cliente no existe en esta agencia', 'deal de A con cliente de B');
SELECT t.fails($$INSERT INTO public.activity (deal_id, body) VALUES ('$$ || t.id('db1') || $$', 'x')$$, 'no existe en esta agencia', 'actividad de A en deal de B');
SELECT t.fails($$INSERT INTO public.proposal (deal_id, title) VALUES ('$$ || t.id('db1') || $$', 'x')$$, 'no existe en esta agencia', 'propuesta de A con deal de B');
SELECT t.fails($$SELECT public.move_deal('$$ || t.id('db1') || $$', 'won', 1)$$, 'No existe o no tenés acceso', 'move_deal con deal de B');
SELECT t.fails($$SELECT public.send_proposal('$$ || t.id('prb1') || $$')$$, 'no existe o no tenés acceso', 'send_proposal con propuesta de B');
SELECT t.fails($$SELECT public.accept_proposal('$$ || t.id('prb1') || $$', 'Ana', NULL)$$, 'No existe o no tenés acceso', 'accept_proposal con propuesta de B');

-- ---------------------------------------------------------------- propuestas: número, totales, estado
SELECT t.as_m('a2');
INSERT INTO public.proposal (id, deal_id, title, currency, number, status) VALUES (t.set_id('pr1', gen_random_uuid()), t.id('d1'), 'Performance para Andes', 'USD', 99, 'accepted');
INSERT INTO public.proposal (id, title, currency, client_id) VALUES (t.set_id('pr2', gen_random_uuid()), 'Upsell de Cliente Uno', 'ARS', t.id('c1'));
SELECT t.eq('numeración por agencia (lo que manda el navegador se ignora) y siempre en borrador',
    t.val($$SELECT string_agg(number || ':' || status, ',' ORDER BY number) FROM public.proposal$$), '1:draft,2:draft');
INSERT INTO public.proposal_item (proposal_id, position, kind, title, quantity, unit_cents, amount_cents, hours_minutes, rollover, adjust_index, duration_months) VALUES
    (t.id('pr1'), 0, 'retainer', 'Performance Google + Meta', 1, 150000, 1, 2400, 'capped', 'usd', 6),
    (t.id('pr1'), 1, 'one_off', 'Setup inicial', 1.5, 60000, 1, 960, 'next_month', 'ipc', 3),
    (t.id('pr1'), 2, 'retainer', 'Reporte extra', 2, 10000, 1, NULL, 'none', 'none', NULL);
SELECT t.eq('totales desde los ítems (amount = round(cantidad × unitario)); los puntuales sin rollover ni ajuste',
    t.val($$SELECT p.monthly_cents || '/' || p.one_off_cents || '/' || (SELECT string_agg(i.amount_cents || i.rollover || i.adjust_index || coalesce(i.duration_months::text, '-'), ',' ORDER BY i.position)
            FROM public.proposal_item i WHERE i.proposal_id = p.id) FROM public.proposal p WHERE p.id = '$$ || t.id('pr1') || $$'$$),
    '170000/90000/150000cappedusd6,90000nonenone-,20000nonenone-');
DELETE FROM public.proposal_item WHERE proposal_id = t.id('pr1') AND position = 2;
SELECT t.eq('borrar un ítem recalcula', t.val($$SELECT monthly_cents FROM public.proposal WHERE id = '$$ || t.id('pr1') || $$'$$), '150000');
SELECT t.eq('client_id del deal (prospecto: sin cliente)', t.val($$SELECT coalesce(client_id::text, 'null') FROM public.proposal WHERE id = '$$ || t.id('pr1') || $$'$$), 'null');
SELECT t.fails($$UPDATE public.proposal SET status = 'sent' WHERE id = '$$ || t.id('pr1') || $$'$$, 'cambian solo al enviarla', 'el estado no se cambia a mano');
SELECT t.fails($$UPDATE public.proposal SET number = 7 WHERE id = '$$ || t.id('pr1') || $$'$$, 'cambian solo al enviarla', 'el número no se cambia a mano');
SELECT t.fails($$SELECT public.send_proposal('$$ || t.id('pr2') || $$')$$, 'no tiene ítems', 'no se envía sin ítems');
SELECT t.fails($$SELECT public.accept_proposal('$$ || t.id('pr1') || $$', 'Lucía', NULL)$$, 'Primero enviá la propuesta', 'un borrador no se acepta');

-- enviar: sent, valid_until hoy + 15, link proposal que vence con la propuesta; deal a proposal si estaba antes; reenviar = mismo link
UPDATE public.deal SET stage = 'qualified' WHERE id = t.id('d1');
SELECT t.set_id('link1', (public.send_proposal(t.id('pr1'))).id);
SELECT t.eq('enviada, con sent_at y valid_until = hoy + 15',
    t.val($$SELECT status || '/' || (sent_at IS NOT NULL) || '/' || valid_until FROM public.proposal WHERE id = '$$ || t.id('pr1') || $$'$$), 'sent/true/2026-11-27');
SELECT t.eq('el link: proposal, token base64url de 43, vence al final del 27/11 (hora de la agencia)',
    t.val($$SELECT kind || '/' || length(token) || '/' || (token ~ '^[A-Za-z0-9_-]+$') || '/' || (expires_at = '2026-11-27 23:59:59-03'::timestamptz) FROM public.share_link WHERE id = '$$ || t.id('link1') || $$'$$),
    'proposal/43/true/true');
SELECT t.eq('la oportunidad pasó a proposal (perderla la volvió a 0 = por defecto, así que toma la de la etapa)',
    t.val($$SELECT stage || '/' || probability FROM public.deal WHERE id = '$$ || t.id('d1') || $$'$$), 'proposal/50');
SELECT t.eq('reenviar devuelve el mismo link', (public.send_proposal(t.id('pr1'))).id, t.id('link1'));
SELECT t.fails($$UPDATE public.proposal_item SET unit_cents = 1 WHERE proposal_id = '$$ || t.id('pr1') || $$'$$, 'ya se envió: sus ítems no se pueden cambiar', 'ítems congelados al enviar');
SELECT t.fails($$UPDATE public.proposal SET title = 'Otra' WHERE id = '$$ || t.id('pr1') || $$'$$, 'duplicala', 'texto congelado al enviar');
UPDATE public.proposal SET valid_until = '2026-11-30' WHERE id = t.id('pr1');
SELECT t.eq('la validez sí se puede extender', t.val($$SELECT valid_until FROM public.proposal WHERE id = '$$ || t.id('pr1') || $$'$$), '2026-11-30');
SELECT t.fails($$DELETE FROM public.proposal WHERE id = '$$ || t.id('pr1') || $$'$$, 'se eliminan desde su ficha', 'no se borra con un DELETE directo (20261223000200: solo delete_proposal)');

-- permisos de las RPC
SELECT t.as_m('a5');
SELECT t.fails($$SELECT public.send_proposal('$$ || t.id('pr1') || $$')$$, 'No tenés permiso para enviar', 'solo lectura no envía');
SELECT t.fails($$SELECT public.accept_proposal('$$ || t.id('pr1') || $$', 'X', NULL)$$, 'No tenés permiso para aceptar', 'solo lectura no acepta');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr1') || $$', 'caro')$$, 'No tenés permiso para rechazar', 'solo lectura no rechaza');
SELECT t.fails($$SELECT public.duplicate_proposal('$$ || t.id('pr1') || $$')$$, 'No tenés permiso para crear', 'solo lectura no duplica');
SELECT t.fails($$SELECT public.win_deal('$$ || t.id('d1') || $$', 1, true)$$, 'No tenés permiso para mover', 'solo lectura no gana');

-- ---------------------------------------------------------------- conversión (hoy 12/11 ≥ día 10 → retainers desde el 01/12)
SELECT t.as_m('a2');
CREATE TEMP TABLE conv AS SELECT public.accept_proposal(t.id('pr1'), '  Lucía   Bravo ', 'Lucia@Andes.test') AS j;
GRANT SELECT ON conv TO authenticated;
SELECT t.set_id('newc', (SELECT (j ->> 'client_id')::uuid FROM conv));
SELECT t.eq('devuelve el cliente y un proyecto por ítem', (SELECT jsonb_array_length(j -> 'project_ids') FROM conv), 2);
SELECT t.eq('cliente nuevo: nombre de la empresa, onboarding, salud buena, CF, AR, moneda de la propuesta, responsable del deal, notas + aviso fiscal',
    t.val($$SELECT concat_ws('/', name, status, health, tax_condition, country, currency, owner_id = '$$ || t.id('a2') || $$', started_on, replace(notes, E'\n', ' | '))
              FROM public.client WHERE id = '$$ || t.id('newc') || $$'$$),
    'Andes Outdoor/onboarding/good/CF/AR/USD/t/2026-11-12/Quieren arrancar en diciembre. | Completar los datos fiscales (CUIT y condición frente al IVA).');
SELECT t.eq('el contacto del deal es el contacto principal', t.val($$SELECT name || '/' || email || '/' || phone || '/' || whatsapp || '/' || is_primary FROM public.contact WHERE client_id = '$$ || t.id('newc') || $$'$$),
    'Lucía Bravo/lucia@andes.test/+54 9 11 5555-0000/true/true');
SELECT t.eq('el cliente nuevo tiene su onboarding de fábrica', t.cnt($$SELECT 1 FROM public.onboarding_item WHERE client_id = '$$ || t.id('newc') || $$'$$), 8);
SELECT t.eq('retainer: fee, horas, rollover capped con tope = horas del mes, ajuste usd cada 3 meses (sin frecuencia), 01/12 → 31/05 (6 meses)',
    t.val($$SELECT concat_ws('/', name, kind, status, currency, (SELECT m.fee_cents FROM public.project_money(ARRAY[p.id]) m), pricing, hours_budget_minutes, rollover, rollover_cap_minutes, adjust_index, adjust_every_months,
                             next_adjust_on, start_on, end_on, owner_id = '$$ || t.id('a2') || $$')
              FROM public.project p WHERE client_id = '$$ || t.id('newc') || $$' AND kind = 'retainer'$$),
    'Performance Google + Meta/retainer/active/USD/150000/fixed/2400/capped/2400/usd/3/2027-03-01/2026-12-01/2027-05-31/t');
SELECT t.eq('retainer: primera fila de project_fee el 01/12', t.val($$SELECT f.effective_on || '=' || f.fee_cents FROM public.project_fee f JOIN public.project p ON p.id = f.project_id
                                                                  WHERE p.client_id = '$$ || t.id('newc') || $$'$$), '2026-12-01=150000');
SELECT t.eq('puntual: fijo, precio = importe, presupuesto de horas, arranca hoy, sin rollover ni fin',
    t.val($$SELECT concat_ws('/', name, kind, pricing, (SELECT m.fee_cents FROM public.project_money(ARRAY[p.id]) m), hours_budget_minutes, rollover, start_on, coalesce(end_on::text, '-'))
              FROM public.project p WHERE client_id = '$$ || t.id('newc') || $$' AND kind = 'one_off'$$), 'Setup inicial/one_off/fixed/90000/960/none/2026-11-12/-');
SELECT t.eq('deal ganado con el cliente, won_at y probabilidad 100',
    t.val($$SELECT stage || '/' || (client_id = '$$ || t.id('newc') || $$') || '/' || (won_at IS NOT NULL) || '/' || probability FROM public.deal WHERE id = '$$ || t.id('d1') || $$'$$), 'won/true/true/100');
SELECT t.eq('propuesta aceptada: quién, email, converted_at y cliente',
    t.val($$SELECT concat_ws('/', status, accepted_by_name, accepted_by_email, converted_at IS NOT NULL, client_id = '$$ || t.id('newc') || $$') FROM public.proposal WHERE id = '$$ || t.id('pr1') || $$'$$),
    'accepted/Lucía Bravo/lucia@andes.test/t/t');
SELECT t.eq('las actividades del deal sin cliente completan client_id (quedan con los dos); la que ya era de Cliente Uno no cambia',
    t.val($$SELECT string_agg(body || '=' || CASE client_id WHEN '$$ || t.id('newc') || $$' THEN 'nuevo' WHEN '$$ || t.id('c1') || $$' THEN 'c1' ELSE 'null' END, ',' ORDER BY body)
              FROM public.activity WHERE deal_id = '$$ || t.id('d1') || $$'$$), 'De los dos=c1,Mandé info=nuevo,Primera llamada=nuevo');
SELECT t.fails($$SELECT public.accept_proposal('$$ || t.id('pr1') || $$', 'Otra vez', NULL)$$, 'Esta propuesta ya fue aceptada', 'no se acepta dos veces');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr1') || $$', 'caro')$$, 'Esta propuesta ya fue aceptada', 'ni se rechaza una aceptada');
SELECT t.fails($$SELECT public.send_proposal('$$ || t.id('pr1') || $$')$$, 'ya fue aceptada', 'ni se reenvía');

-- duplicar: borrador nuevo con número siguiente y los mismos ítems
SELECT t.set_id('pr3', public.duplicate_proposal(t.id('pr1')));
SELECT t.eq('duplicada: N° 3, borrador, mismos totales e ítems, sin validez',
    t.val($$SELECT number || '/' || status || '/' || monthly_cents || '/' || one_off_cents || '/' || coalesce(valid_until::text, '-') || '/' || (SELECT count(*) FROM public.proposal_item i WHERE i.proposal_id = p.id)
              FROM public.proposal p WHERE id = '$$ || t.id('pr3') || $$'$$), '3/draft/150000/90000/-/2');

-- antes del día 10: los retainers arrancan este mes; upsell (cliente existente): no se crea cliente
INSERT INTO public.proposal_item (proposal_id, kind, title, unit_cents, hours_minutes, duration_months) VALUES (t.id('pr2'), 'retainer', 'TikTok', 3000000, 600, 3);
SELECT public.send_proposal(t.id('pr2'));
SELECT set_config('growthfy.today', '2026-11-05', true);
SELECT t.as_m('a2');
CREATE TEMP TABLE conv2 AS SELECT public.accept_proposal(t.id('pr2'), 'Ana López', NULL) AS j;
GRANT SELECT ON conv2 TO authenticated;
SELECT t.eq('upsell: el cliente existente, sin crear otro', (SELECT j ->> 'client_id' FROM conv2), t.id('c1')::text);
SELECT t.eq('aceptada el 05/11 (antes del 10): 01/11 → 31/01', t.val($$SELECT start_on || '→' || end_on FROM public.project WHERE id = '$$ || (SELECT j -> 'project_ids' ->> 0 FROM conv2) || $$'$$), '2026-11-01→2027-01-31');
SELECT set_config('growthfy.today', '2026-11-12', true);

-- vencida y rechazada
INSERT INTO public.proposal (id, title, currency, client_id) VALUES (t.set_id('pr4', gen_random_uuid()), 'Vieja', 'ARS', t.id('c1')), (t.set_id('pr5', gen_random_uuid()), 'Rechazable', 'ARS', t.id('c1'));
INSERT INTO public.proposal_item (proposal_id, kind, title, unit_cents) VALUES (t.id('pr4'), 'one_off', 'Algo', 100), (t.id('pr5'), 'one_off', 'Algo', 100);
UPDATE public.proposal SET valid_until = '2026-11-13' WHERE id = t.id('pr4');
SELECT public.send_proposal(t.id('pr4')), public.send_proposal(t.id('pr5'));
SELECT set_config('growthfy.today', '2026-11-20', true);
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.accept_proposal('$$ || t.id('pr4') || $$', 'Ana', NULL)$$, 'La propuesta está vencida', 'no se acepta una vencida');
SELECT t.fails($$SELECT public.send_proposal('$$ || t.id('pr4') || $$')$$, 'venció', 'ni se reenvía una vencida');
SELECT set_config('growthfy.today', '2026-11-12', true);
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.reject_proposal('$$ || t.id('pr5') || $$', 'no')$$, 'al menos 3 caracteres', 'rechazar exige motivo desde la app');
SELECT public.reject_proposal(t.id('pr5'), 'Les pareció caro');
SELECT t.eq('rechazada con motivo y fecha', t.val($$SELECT status || '/' || reject_reason || '/' || (rejected_at IS NOT NULL) FROM public.proposal WHERE id = '$$ || t.id('pr5') || $$'$$), 'rejected/Les pareció caro/true');
SELECT t.fails($$SELECT public.accept_proposal('$$ || t.id('pr5') || $$', 'Ana', NULL)$$, 'fue rechazada', 'no se acepta una rechazada');
SELECT t.fails($$SELECT public.accept_proposal('$$ || t.id('pr3') || $$', 'Ana', 'no-es-email')$$, 'Revisá el email', 'email inválido');

-- ---------------------------------------------------------------- win_deal
INSERT INTO public.deal (id, title, company_name, contact_name, value_cents, currency, owner_id, stage) VALUES
    (t.set_id('d2', gen_random_uuid()), 'SEO', 'Inmobiliaria Norte', NULL, 70000000, 'ARS', t.id('a2'), 'negotiation'),
    (t.set_id('d3', gen_random_uuid()), 'Sin cliente', 'Café Sur', NULL, 1000, 'ARS', NULL, 'lead');
INSERT INTO public.activity (deal_id, body) VALUES (t.id('d2'), 'Reunión');
CREATE TEMP TABLE w AS SELECT public.win_deal(t.id('d2'), 3, true) AS j;
GRANT SELECT ON w TO authenticated;
SELECT t.eq('win_deal: deal ganado (100, won_at, posición) con cliente nuevo CF en la moneda del deal, sin contacto',
    (SELECT concat_ws('/', j #>> '{deal,stage}', j #>> '{deal,probability}', j #> '{deal,won_at}' <> 'null', j #>> '{deal,position}', j #>> '{client,name}', j #>> '{client,tax_condition}',
                      j #>> '{client,currency}', (j #>> '{deal,client_id}') = (j #>> '{client,id}')) FROM w),
    'won/100/t/3/Inmobiliaria Norte/CF/ARS/t');
SELECT t.eq('sin contacto en el deal no se crea contacto', t.cnt($$SELECT 1 FROM public.contact WHERE client_id = '$$ || (SELECT j #>> '{client,id}' FROM w) || $$'$$), 0);
SELECT t.eq('y sus actividades pasan al historial del cliente', t.val($$SELECT count(*) FROM public.activity WHERE deal_id = '$$ || t.id('d2') || $$' AND client_id IS NOT NULL$$), '1');
SELECT t.eq('win_deal sin crear cliente: ganado sin cliente', (SELECT (j -> 'client') = 'null'::jsonb AND j #>> '{deal,stage}' = 'won' FROM (SELECT public.win_deal(t.id('d3'), NULL, false) AS j) x), true);
-- crm:manage sin clientes:manage no crea el cliente
SELECT t.as_postgres();
UPDATE public.member SET denies = ARRAY['clientes:manage'] WHERE id = t.id('a2');
UPDATE public.deal SET stage = 'lead', client_id = NULL WHERE id = t.id('d3');
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.win_deal('$$ || t.id('d3') || $$', 1, true)$$, 'No tenés permiso para crear clientes', 'win_deal con cliente nuevo exige clientes:manage');
SELECT t.eq('sin crear cliente sí puede ganarla', (public.win_deal(t.id('d3'), 1, false) -> 'deal' ->> 'stage'), 'won');

-- borrar una oportunidad: se van sus actividades sin cliente, las del cliente quedan (deal_id → null)
SELECT t.as_postgres();
INSERT INTO public.activity (tenant_id, deal_id, body) VALUES (t.id('A'), t.id('d3'), 'Solo del deal');
DELETE FROM public.deal WHERE id = t.id('d2');
SELECT t.eq('las actividades con cliente quedan en el historial del cliente', t.cnt($$SELECT 1 FROM public.activity WHERE body = 'Reunión' AND deal_id IS NULL AND client_id IS NOT NULL$$), 1);
DELETE FROM public.deal WHERE id = t.id('d3');
SELECT t.eq('las que eran solo de la oportunidad se borran con ella', t.cnt($$SELECT 1 FROM public.activity WHERE body = 'Solo del deal'$$), 0);

ROLLBACK;
