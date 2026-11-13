-- Portal y documentos del cliente (tanda 3): contacto, cobros y pie de la agencia (CHECK de formato y largo), alertas proposal_accepted / proposal_changes
-- (mismos textos y audiencia que computeAlerts), portal_get con agencia completa, facturas con líneas e IVA (solo emitidas o cobradas) y la propuesta con
-- quién aceptó, y portal_act proposal_changes (valida, no rechaza, deja nota en la oportunidad y no toca otras propuestas). Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql
\ir _fixture_phase2.sql

CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT SELECT ON t.tok TO anon, authenticated;
CREATE FUNCTION t.tk(p_k text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT token FROM t.tok WHERE k = p_k $$;
GRANT EXECUTE ON FUNCTION t.tk(text) TO anon, authenticated;

-- ---------------------------------------------------------------- contacto, cobros y pie
SELECT t.as_m('a1');   -- agencia:manage
UPDATE public.tenant_settings SET contact_email = '  Hola@Impulso.Digital ', contact_phone = '+54 11 5555-0100', contact_whatsapp = '+54 9 11 5555-0100',
    website = 'https://impulso.digital', payment_instructions = E'Transferencia a Impulso Digital S.R.L.\nAlias: IMPULSO.DIGITAL', payment_link = 'https://pagos.example.com/impulso',
    document_footer = E'Impulso Digital S.R.L. ·\n Av. Corrientes 1234, CABA   · CUIT 30-71654987-5';
SELECT t.eq('se guardan limpios: email en minúsculas, WhatsApp solo dígitos y +, pie en una línea',
    t.val('SELECT concat_ws(''|'', contact_email, contact_whatsapp, document_footer, contact_phone) FROM public.tenant_settings'),
    'hola@impulso.digital|+5491155550100|Impulso Digital S.R.L. · Av. Corrientes 1234, CABA · CUIT 30-71654987-5|+54 11 5555-0100');
SELECT t.fails($$UPDATE public.tenant_settings SET contact_email = 'sin-arroba'$$, 'settings_contact_email_check', 'email inválido');
SELECT t.fails($$UPDATE public.tenant_settings SET contact_whatsapp = 'hola'$$, 'settings_contact_whatsapp_check', 'WhatsApp con letras');
SELECT t.fails($$UPDATE public.tenant_settings SET contact_whatsapp = '1234567'$$, 'settings_contact_whatsapp_check', 'WhatsApp de menos de 8');
SELECT t.fails($$UPDATE public.tenant_settings SET contact_whatsapp = '+12345678901234567'$$, 'settings_contact_whatsapp_check', 'WhatsApp de más de 16');
SELECT t.fails($$UPDATE public.tenant_settings SET website = 'http://impulso.digital'$$, 'settings_website_check', 'sitio sin https');
SELECT t.fails($$UPDATE public.tenant_settings SET payment_link = 'javascript:alert(1)'$$, 'settings_payment_link_check', 'link de pago sin https');
SELECT t.fails($$UPDATE public.tenant_settings SET payment_instructions = repeat('x', 1001)$$, 'settings_payment_instructions_check', 'instrucciones de más de 1000');
SELECT t.fails($$UPDATE public.tenant_settings SET document_footer = repeat('x', 201)$$, 'settings_document_footer_check', 'pie de más de 200');
SELECT t.fails($$UPDATE public.tenant_settings SET contact_phone = repeat('1', 41)$$, 'settings_contact_phone_check', 'teléfono de más de 40');
UPDATE public.tenant_settings SET payment_link = '   ', document_footer = '', contact_phone = NULL;
SELECT t.eq('vacío → null', t.val('SELECT (payment_link IS NULL AND document_footer IS NULL AND contact_phone IS NULL)::text FROM public.tenant_settings'), 'true');
SELECT t.as_m('a2');
UPDATE public.tenant_settings SET contact_email = 'otro@x.com';
SELECT t.eq('sin agencia:manage no cambia el contacto (UPDATE sin efecto)', t.val('SELECT contact_email FROM public.tenant_settings'), 'hola@impulso.digital');
SELECT t.eq('current_context trae los campos nuevos en settings', (public.current_context() #>> '{settings,contact_whatsapp}'), '+5491155550100');
SELECT t.as_postgres();
UPDATE public.tenant SET logo_url = 'https://impulso.digital/logo.png' WHERE id = t.id('A');
UPDATE public.tenant_settings SET payment_link = 'https://pagos.example.com/impulso' WHERE tenant_id = t.id('A');

-- ---------------------------------------------------------------- alertas: proposal_accepted y proposal_changes
INSERT INTO public.deal (id, tenant_id, title, company_name, stage, value_cents, currency, owner_id, created_at, won_at) VALUES
    (t.set_id('dA', gen_random_uuid()), t.id('A'), 'Acme deal', 'Acme', 'won', 1, 'USD', t.id('a4'), '2026-11-10 13:00+00', '2026-11-10 13:00+00');
UPDATE public.deal SET created_at = '2026-11-10 13:00+00', last_activity_at = '2026-11-10 13:00+00' WHERE id = t.id('d1');
INSERT INTO public.proposal (id, tenant_id, deal_id, client_id, title, status, currency, accepted_by_name, accepted_at, converted_at, created_at) VALUES
    (t.set_id('prA', gen_random_uuid()), t.id('A'), t.id('dA'), NULL, 'P3', 'accepted', 'USD', 'Lucía', '2026-11-08 15:00+00', '2026-11-08 15:00+00', '2026-11-01 10:00+00'),
    (t.set_id('prB', gen_random_uuid()), t.id('A'), NULL, t.id('c1'), 'P4', 'accepted', 'USD', NULL, '2026-11-05 12:00+00', NULL, '2026-11-01 11:00+00'),
    (t.set_id('prC', gen_random_uuid()), t.id('A'), NULL, t.id('c1'), 'P5', 'accepted', 'USD', 'Tarde', '2026-11-04 12:00+00', '2026-11-04 12:00+00', '2026-11-01 12:00+00'),
    (t.set_id('prD', gen_random_uuid()), t.id('A'), t.id('d1'), NULL, 'P6', 'rejected', 'USD', NULL, NULL, NULL, '2026-11-01 13:00+00');
UPDATE public.proposal SET changes_requested_at = '2026-11-09 15:00+00' WHERE id IN (t.id('pr1'), t.id('prD'));
UPDATE public.proposal SET changes_requested_at = '2026-11-11 15:00+00' WHERE id = t.id('pr2');
CREATE FUNCTION t.pa() RETURNS text LANGUAGE sql AS $$
    SELECT coalesce(string_agg(concat_ws(' | ', a ->> 'severity', a ->> 'event_key', a ->> 'title', a ->> 'detail'), E'\n' ORDER BY ord), '-')
      FROM public.current_alerts() WITH ORDINALITY AS z(a, ord) WHERE a ->> 'rule' IN ('proposal_accepted', 'proposal_changes')
$$;
CREATE FUNCTION t.k(p text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE r record; v text := p;
BEGIN FOR r IN SELECT k, id FROM t.ids ORDER BY length(k) DESC LOOP v := replace(v, '{' || r.k || '}', r.id::text); END LOOP; RETURN v; END $$;
GRANT EXECUTE ON FUNCTION t.pa(), t.k(text) TO authenticated;
-- (más graves primero; dentro de cada gravedad, en orden de creación de la propuesta, como el orden de la tabla en computeAlerts)
SELECT t.as_m('a1');
SELECT t.eq('dueña: cambios pedidos (enviada / vista) y aceptadas en los últimos 7 días (la rechazada y la de hace 8 días no)', t.pa(), t.k(concat_ws(E'\n',
    'warning | proposal_changes:{pr2} | Cliente Dos pidió cambios en la propuesta #2 | Leé el comentario en la oportunidad y mandale una versión nueva',
    'warning | proposal_changes:{pr1} | Andes Outdoor pidió cambios en la propuesta #1 | Leé el comentario en la oportunidad y mandale una versión nueva',
    'info | proposal_accepted:{prA} | Acme aceptó la propuesta #3 | Aceptada por Lucía · ya se crearon el cliente y los proyectos',
    'info | proposal_accepted:{prB} | Cliente Uno aceptó la propuesta #4 | Aceptada por el cliente')));
SELECT t.eq('entidad y severidad', (SELECT string_agg(DISTINCT (a ->> 'rule') || '=' || (a ->> 'entity_type') || '/' || (a ->> 'severity'), ',') FROM public.current_alerts() a
                                     WHERE a ->> 'rule' IN ('proposal_accepted', 'proposal_changes')), 'proposal_accepted=proposal/info,proposal_changes=proposal/warning');
SELECT t.as_m('a2');
SELECT t.eq('account (crm:manage): lo mismo', t.pa(), t.k(concat_ws(E'\n',
    'warning | proposal_changes:{pr2} | Cliente Dos pidió cambios en la propuesta #2 | Leé el comentario en la oportunidad y mandale una versión nueva',
    'warning | proposal_changes:{pr1} | Andes Outdoor pidió cambios en la propuesta #1 | Leé el comentario en la oportunidad y mandale una versión nueva',
    'info | proposal_accepted:{prA} | Acme aceptó la propuesta #3 | Aceptada por Lucía · ya se crearon el cliente y los proyectos',
    'info | proposal_accepted:{prB} | Cliente Uno aceptó la propuesta #4 | Aceptada por el cliente')));
SELECT t.as_m('a4');
SELECT t.eq('finanzas (crm:view, dueña de la oportunidad de Acme): solo la suya', t.pa(), t.k('info | proposal_accepted:{prA} | Acme aceptó la propuesta #3 | Aceptada por Lucía · ya se crearon el cliente y los proyectos'));
SELECT t.as_m('a3');
SELECT t.eq('especialista (sin crm): ninguna', t.pa(), '-');
SELECT t.as_m('a5');
SELECT t.eq('solo lectura (crm:view, no dueña ni crm:manage): ninguna', t.pa(), '-');
SELECT t.as_m('a2');
SELECT public.set_alert_state(t.k('proposal_accepted:{prA}'), true, NULL);
SELECT t.eq('se marcan como leídas como cualquier alerta', (SELECT (a ->> 'read_at' IS NOT NULL)::text FROM public.current_alerts() a WHERE a ->> 'event_key' = 'proposal_accepted:' || t.id('prA')), 'true');

-- ---------------------------------------------------------------- portal_get: agencia, facturas, propuesta
SELECT t.as_m('a4');
SELECT t.set_id('i_draft', public.invoice_from_period(t.id('p1'), '2026-11-01'));
SELECT t.as_postgres();
INSERT INTO public.invoice (id, tenant_id, client_id, currency, tax_pct, issue_date, due_date) VALUES (t.set_id('i_void', gen_random_uuid()), t.id('A'), t.id('c1'), 'ARS', 0, '2026-11-02', '2026-11-20');
INSERT INTO public.invoice_line (tenant_id, invoice_id, description, unit_cents) VALUES (t.id('A'), t.id('i_void'), 'Servicio anulado', 5000);
SELECT t.as_m('a4');
SELECT public.issue_invoice(t.id('i_void'));
SELECT public.void_invoice(t.id('i_void'), 'prueba de anulación');
SELECT t.as_postgres();
INSERT INTO public.share_link (id, tenant_id, kind, client_id) VALUES (t.set_id('l_portal', gen_random_uuid()), t.id('A'), 'portal', t.id('c1')), (t.set_id('l_content', gen_random_uuid()), t.id('A'), 'content', t.id('c1'));
INSERT INTO public.share_link (id, tenant_id, kind, proposal_id, expires_at) VALUES
    (t.set_id('l_pr1', gen_random_uuid()), t.id('A'), 'proposal', t.id('pr1'), '2026-12-31'), (t.set_id('l_prA', gen_random_uuid()), t.id('A'), 'proposal', t.id('prA'), '2026-12-31');
INSERT INTO t.tok SELECT replace(k, 'l_', ''), l.token FROM t.ids JOIN public.share_link l ON l.id = t.ids.id WHERE k LIKE 'l\_%';
SELECT t.as_anon();
CREATE TEMP TABLE gp AS SELECT public.portal_get(t.tk('portal')) AS j;
SELECT t.eq('agencia: nombre, logo, datos fiscales, contacto, cobros y pie', (SELECT string_agg(k || '=' || coalesce(j #>> ARRAY['agency', k], 'null'), E'\n' ORDER BY k) FROM gp, jsonb_object_keys(j -> 'agency') k),
    concat_ws(E'\n', 'contact_email=hola@impulso.digital', 'contact_phone=null', 'contact_whatsapp=+5491155550100', 'cuit=null', 'document_footer=null', 'hours_enabled=true', 'legal_name=null',
              'logo_url=https://impulso.digital/logo.png', 'name=Agencia Norte', 'payment_instructions=Transferencia a Impulso Digital S.R.L.' || E'\n' || 'Alias: IMPULSO.DIGITAL',
              'payment_link=https://pagos.example.com/impulso', 'website=https://impulso.digital'));
SELECT t.eq('facturas: solo emitidas o cobradas (ni el borrador ni la anulada)', (SELECT jsonb_array_length(j -> 'invoices') FROM gp), 1);
SELECT t.eq('la factura: líneas, subtotal, IVA, total, saldo y cobro',
    (SELECT concat_ws('/', x ->> 'number', x ->> 'subtotal_cents', x ->> 'tax_pct', x ->> 'tax_cents', x ->> 'total_cents', x ->> 'balance_cents', x ->> 'status', x -> 'paid_at',
                      jsonb_array_length(x -> 'lines'), x #>> '{lines,0,description}', x #>> '{lines,0,quantity}', x #>> '{lines,0,unit_cents}', x #>> '{lines,0,amount_cents}')
       FROM gp, LATERAL (SELECT j -> 'invoices' -> 0 AS x) y),
    '1/10000000/21.00/2100000/12100000/7100000/overdue/null/1/Fee de octubre 2026 · Retainer Uno/1.00/10000000/10000000');
SELECT t.eq('campos de cada línea', (SELECT string_agg(k, ',' ORDER BY k) FROM gp, jsonb_object_keys(j #> '{invoices,0,lines,0}') k), 'amount_cents,description,quantity,unit_cents');
SELECT t.ok((SELECT j::text !~ '(project_id|expense_id|invoice_id|cost_rate|created_by)' FROM gp), 'las líneas no traen proyectos, gastos ni ids internos');
CREATE TEMP TABLE gq AS SELECT public.portal_get(t.tk('prA')) AS j;
SELECT t.eq('propuesta aceptada: quién aceptó, cuándo y los mismos ítems', (SELECT concat_ws('/', x ->> 'status', x ->> 'accepted_by_name', x -> 'accepted_by_email', x -> 'changes_requested_at', x -> 'accepted_at' <> 'null')
       FROM gq, LATERAL (SELECT j -> 'proposal' AS x) y), 'accepted/Lucía/null/null/t');
SELECT t.eq('propuesta: claves', (SELECT string_agg(k, ',' ORDER BY k) FROM gq, jsonb_object_keys(j -> 'proposal') k),
    'accepted_at,accepted_by_email,accepted_by_name,changes_requested_at,currency,id,intro,items,monthly_cents,number,one_off_cents,status,superseded,tax_pct,terms,title,valid_until');
SELECT t.eq('portal: la clave de agencia también viaja en el link de propuesta', (SELECT public.portal_get(t.tk('pr1')) #>> '{agency,payment_link}'), 'https://pagos.example.com/impulso');
SELECT t.ok((SELECT j::text !~ '"[a-z_]*(cost|margin|labor|hourly|budget|profit|tenant|token|owner|member)[a-z_]*"' FROM gp), 'ninguna clave de costos, márgenes, personas ni tokens en el portal');

-- ---------------------------------------------------------------- portal_act: proposal_changes
SELECT t.as_postgres();
INSERT INTO public.proposal (id, tenant_id, deal_id, client_id, title, status, currency, valid_until, sent_at) VALUES
    (t.set_id('prE', gen_random_uuid()), t.id('A'), NULL, t.id('c1'), 'Enviada sin oportunidad', 'sent', 'ARS', '2026-11-30', now()),
    (t.set_id('prF', gen_random_uuid()), t.id('A'), t.id('d1'), NULL, 'Otra del mismo deal', 'sent', 'ARS', '2026-11-30', now());
INSERT INTO public.proposal_item (tenant_id, proposal_id, kind, title, unit_cents) VALUES (t.id('A'), t.id('prE'), 'one_off', 'Algo', 100000);
INSERT INTO public.share_link (id, tenant_id, kind, proposal_id) VALUES (t.set_id('l_prE', gen_random_uuid()), t.id('A'), 'proposal', t.id('prE')),
    (t.set_id('l_prF', gen_random_uuid()), t.id('A'), 'proposal', t.id('prF')), (t.set_id('l_pr2', gen_random_uuid()), t.id('A'), 'proposal', t.id('pr2'));
INSERT INTO t.tok SELECT replace(k, 'l_', ''), l.token FROM t.ids JOIN public.share_link l ON l.id = t.ids.id WHERE k IN ('l_prE', 'l_prF', 'l_pr2');
UPDATE public.proposal SET changes_requested_at = NULL WHERE id = t.id('pr1');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('prE') || $$', 'proposal_changes', '{"comment": "  "}')$$, 'al menos 3 letras', 'comentario vacío');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('prE') || $$', 'proposal_changes', '{"comment": "ab"}')$$, 'al menos 3 letras', 'comentario de 2 letras');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('prE') || $$', 'proposal_changes', jsonb_build_object('comment', repeat('x', 2001)))$$, 'hasta 2000 caracteres', 'comentario de más de 2000');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('prE') || $$', 'proposal_changes', jsonb_build_object('comment', 'ok ok', 'name', repeat('a', 121)))$$, 'hasta 120 caracteres', 'nombre de más de 120');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'proposal_changes', '{"comment": "hola"}')$$, 'no está disponible en este link', 'un link de contenidos no pide cambios de propuestas');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('portal') || $$', 'proposal_changes', '{"comment": "hola"}')$$, 'no está disponible en este link', 'ni uno de portal');
SELECT t.fails($$SELECT public.portal_act('$$ || rpad('q', 43, 'q') || $$', 'proposal_changes', '{"comment": "hola"}')$$, '^Este link no existe o ya no está disponible\.$', 'token desconocido: error genérico');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('prA') || $$', 'proposal_changes', '{"comment": "hola"}')$$, 'ya fue aceptada', 'una aceptada no admite cambios');
SELECT t.as_postgres();
SELECT t.eq('nada cambió con los errores', t.val($$SELECT count(*) FROM public.proposal WHERE changes_requested_at IS NOT NULL AND id IN ('$$ || t.id('pr1') || $$', '$$ || t.id('prE') || $$', '$$ || t.id('prF') || $$', '$$ || t.id('prA') || $$')$$), '0');
SELECT t.as_anon();
CREATE TEMP TABLE gc AS SELECT public.portal_act(t.tk('pr1'), 'proposal_changes', '{"comment": "  Pasemos a 3 meses y bajemos el setup  "}') AS j;
SELECT t.eq('pide cambios sin nombre: no rechaza, queda vista y con la marca',
    (SELECT (j #>> '{proposal,status}') || '/' || (j #> '{proposal,changes_requested_at}' <> 'null')::text FROM gc), 'viewed/true');
SELECT t.as_postgres();
SELECT t.eq('nota en la oportunidad (autor null)', t.val($$SELECT kind || '/' || coalesce(author_id::text, 'null') || '/' || coalesce(client_id::text, 'null') || '/' || body
                                                           FROM public.activity WHERE deal_id = '$$ || t.id('d1') || $$' AND body LIKE 'Pidió cambios%'$$),
    'note/null/null/Pidió cambios en la propuesta #1: Pasemos a 3 meses y bajemos el setup');
SELECT t.eq('la oportunidad no cambia de etapa y last_activity_at se actualiza', t.val($$SELECT stage || '/' || (last_activity_at > now() - interval '1 minute') FROM public.deal WHERE id = '$$ || t.id('d1') || $$'$$), 'proposal/true');
SELECT t.eq('las otras propuestas del mismo deal y del cliente no se tocan', t.val($$SELECT count(*) FROM public.proposal WHERE changes_requested_at IS NOT NULL AND id IN ('$$ || t.id('prF') || $$', '$$ || t.id('prE') || $$', '$$ || t.id('prD') || $$')$$), '1');
SELECT t.as_anon();
SELECT public.portal_act(t.tk('prE'), 'proposal_changes', '{"comment": "Sumen soporte", "name": "Ana"}');
SELECT t.as_postgres();
SELECT t.eq('enviada sin oportunidad: pasa a vista (con viewed_at), sin actividad',
    t.val($$SELECT status || '/' || (viewed_at IS NOT NULL) || '/' || (changes_requested_at IS NOT NULL) || '/' || (SELECT count(*) FROM public.activity WHERE body LIKE '%Sumen soporte%') FROM public.proposal WHERE id = '$$ || t.id('prE') || $$'$$), 'viewed/true/true/0');
SELECT t.eq('prF (otro link) sigue enviada y sin marca', t.val($$SELECT status || '/' || (changes_requested_at IS NULL) FROM public.proposal WHERE id = '$$ || t.id('prF') || $$'$$), 'sent/true');
SELECT t.as_anon();
SELECT t.eq('puede volver a pedir cambios (se actualiza la marca)', (public.portal_act(t.tk('prE'), 'proposal_changes', '{"comment": "Y también reportes"}') #>> '{proposal,status}'), 'viewed');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('pr2') || $$', 'proposal_changes', '{"comment": "Tarde"}')$$, 'venció', 'una vencida no admite cambios');
SELECT t.fails('SELECT * FROM public.proposal', 'permission denied', 'anon no lee propuestas');
SELECT t.eq('la propuesta sigue pudiéndose aceptar tras pedir cambios',
    (public.portal_act(t.tk('prE'), 'proposal_accept', '{"name": "Ana López", "email": "ana@cliente.com"}') #>> '{proposal,status}'), 'accepted');
-- duplicar limpia la marca
SELECT t.as_m('a2');
SELECT t.set_id('dup', public.duplicate_proposal(t.id('pr1')));
SELECT t.eq('duplicar: la nueva propuesta nace sin cambios pedidos', t.val($$SELECT (changes_requested_at IS NULL)::text FROM public.proposal WHERE id = '$$ || t.id('dup') || $$'$$), 'true');
UPDATE public.proposal SET changes_requested_at = now() WHERE id = t.id('dup');
SELECT t.eq('y el navegador no la escribe a mano', t.val($$SELECT (changes_requested_at IS NULL)::text FROM public.proposal WHERE id = '$$ || t.id('dup') || $$'$$), 'true');

ROLLBACK;
