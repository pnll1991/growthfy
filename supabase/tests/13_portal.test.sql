-- Portal del cliente: portal_get / portal_act son lo único que puede llamar anon; error genérico para tokens desconocidos, revocados,
-- vencidos o de clientes archivados; visitas; forma exacta de cada tipo de link; nada de costos ni de otros clientes; acciones validadas y
-- limitadas a las entidades del link; 30 acciones por hora por link. Datos: _fixture_metrics + _fixture_phase2 (hoy = 2026-11-12).
BEGIN;
\ir _setup.sql
\ir _fixture_metrics.sql
\ir _fixture_phase2.sql

-- tokens de prueba (los genera la base; se guardan para usarlos como anon)
CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT SELECT ON t.tok TO anon, authenticated;
CREATE FUNCTION t.tk(p_k text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT token FROM t.tok WHERE k = p_k $$;
GRANT EXECUTE ON FUNCTION t.tk(text) TO anon, authenticated;
CREATE FUNCTION t.keys(j jsonb) RETURNS SETOF text LANGUAGE sql IMMUTABLE AS $$
    WITH RECURSIVE w(v) AS (SELECT j UNION ALL
        SELECT x.value FROM w, LATERAL (SELECT e.value FROM jsonb_each(CASE WHEN jsonb_typeof(w.v) = 'object' THEN w.v ELSE '{}' END) e
                                        UNION ALL SELECT a.value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.v) = 'array' THEN w.v ELSE '[]' END) a) x)
    SELECT DISTINCT k FROM w, LATERAL jsonb_object_keys(CASE WHEN jsonb_typeof(w.v) = 'object' THEN w.v ELSE '{}' END) k
$$;
GRANT EXECUTE ON FUNCTION t.keys(jsonb) TO anon, authenticated;

SELECT t.as_postgres();
INSERT INTO public.share_link (id, tenant_id, kind, client_id) VALUES
    (t.set_id('l_content', gen_random_uuid()), t.id('A'), 'content', t.id('c1')),
    (t.set_id('l_portal', gen_random_uuid()), t.id('A'), 'portal', t.id('c1')),
    (t.set_id('l_rate', gen_random_uuid()), t.id('A'), 'content', t.id('c1')),
    (t.set_id('l_revoked', gen_random_uuid()), t.id('A'), 'portal', t.id('c1')),
    (t.set_id('l_expired', gen_random_uuid()), t.id('A'), 'portal', t.id('c1')),
    (t.set_id('l_c6', gen_random_uuid()), t.id('A'), 'portal', t.id('c6')),
    (t.set_id('l_b', gen_random_uuid()), t.id('B'), 'content', t.id('cb1'));
INSERT INTO public.share_link (id, tenant_id, kind, proposal_id, expires_at) VALUES
    (t.set_id('l_pr1', gen_random_uuid()), t.id('A'), 'proposal', t.id('pr1'), '2026-12-31'),
    (t.set_id('l_pr2', gen_random_uuid()), t.id('A'), 'proposal', t.id('pr2'), '2026-12-31');
UPDATE public.share_link SET revoked_at = now() WHERE id = t.id('l_revoked');
UPDATE public.share_link SET expires_at = now() - interval '1 minute' WHERE id = t.id('l_expired');
UPDATE public.client SET archived_at = now() WHERE id = t.id('c6');
INSERT INTO t.tok SELECT replace(k, 'l_', ''), l.token FROM t.ids JOIN public.share_link l ON l.id = t.ids.id WHERE k LIKE 'l\_%';

-- más piezas: de otro cliente, vieja, en producción; un comentario de la agencia; KPIs
INSERT INTO public.content_item (id, tenant_id, client_id, title, status, publish_on, created_at) VALUES
    (t.set_id('ci_c2', gen_random_uuid()), t.id('A'), t.id('c2'), 'De Cliente Dos', 'client_review', '2026-11-15', now()),
    (t.set_id('ci_old', gen_random_uuid()), t.id('A'), t.id('c1'), 'Vieja', 'published', '2026-09-01', now()),
    (t.set_id('ci_wip', gen_random_uuid()), t.id('A'), t.id('c1'), 'En producción', 'in_progress', '2026-11-25', now()),
    (t.set_id('ci5', gen_random_uuid()), t.id('A'), t.id('c1'), 'Para pedir cambios', 'client_review', '2026-11-26', now()),
    (t.set_id('cib', gen_random_uuid()), t.id('B'), t.id('cb1'), 'Pieza de B', 'client_review', '2026-11-26', now());
INSERT INTO public.content_comment (tenant_id, content_item_id, member_id, author_name, kind, body, created_at) VALUES
    (t.id('A'), t.id('ci1'), t.id('a3'), 'x', 'comment', '¿Va con precio?', '2026-11-06 12:00+00');
INSERT INTO public.kpi_snapshot (tenant_id, client_id, period, channel, spend_cents, currency, impressions, clicks, leads, conversions, revenue_cents, notes) VALUES
    (t.id('A'), t.id('c1'), '2026-04-01', 'meta', 1, 'ARS', 1, 1, 1, 1, 1, NULL),
    (t.id('A'), t.id('c1'), '2026-05-01', 'meta', 100000, 'ARS', 5000, 100, 10, 2, 900000, 'nota interna'),
    (t.id('A'), t.id('c1'), '2026-10-01', 'meta', 200000, 'ARS', 9000, 180, NULL, 4, 1800000, NULL),
    (t.id('A'), t.id('c1'), '2026-11-01', 'meta', 50000, 'ARS', 1, 1, 1, 1, 1, NULL),
    (t.id('A'), t.id('c2'), '2026-10-01', 'google', 7, 'USD', 7, 7, 7, 7, 7, NULL);

-- ---------------------------------------------------------------- anon: solo las dos funciones del portal
SELECT t.as_anon();
SELECT t.fails('SELECT * FROM public.share_link', 'permission denied', 'anon no lee links');
SELECT t.fails('SELECT * FROM public.content_item', 'permission denied', 'anon no lee contenidos');
SELECT t.fails('SELECT * FROM public.proposal', 'permission denied', 'anon no lee propuestas');
SELECT t.fails($$SELECT public.create_share_link('portal', '$$ || t.id('c1') || $$', NULL, NULL, NULL)$$, 'permission denied', 'anon no crea links');
SELECT t.fails($$SELECT public.accept_proposal('$$ || t.id('pr1') || $$', 'X', NULL)$$, 'permission denied', 'anon no llama accept_proposal');
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci1') || $$', 'approved')$$, 'permission denied', 'anon no llama set_content_status');
SELECT t.fails($$SELECT private.portal_payload(l) FROM t.ids, LATERAL (SELECT NULL::public.share_link) x(l) LIMIT 1$$, 'permission denied', 'anon no llama ayudantes del portal');

-- error genérico (el mismo texto exacto para todo lo que no sirve)
SELECT t.fails($$SELECT public.portal_get('$$ || rpad('x', 43, 'A') || $$')$$, '^Este link no existe o ya no está disponible\.$', 'token desconocido');
SELECT t.fails($$SELECT public.portal_get('corto')$$, '^Este link no existe o ya no está disponible\.$', 'token corto');
SELECT t.fails($$SELECT public.portal_get(NULL)$$, '^Este link no existe o ya no está disponible\.$', 'token nulo');
SELECT t.fails($$SELECT public.portal_get('$$ || t.tk('content') || $$'' OR ''1''=''1')$$, '^Este link no existe o ya no está disponible\.$', 'token con inyección');
SELECT t.fails($$SELECT public.portal_get('$$ || t.tk('revoked') || $$')$$, '^Este link no existe o ya no está disponible\.$', 'link revocado');
SELECT t.fails($$SELECT public.portal_get('$$ || t.tk('expired') || $$')$$, '^Este link no existe o ya no está disponible\.$', 'link vencido');
SELECT t.fails($$SELECT public.portal_get('$$ || t.tk('c6') || $$')$$, '^Este link no existe o ya no está disponible\.$', 'cliente archivado');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('revoked') || $$', 'content_comment', '{}')$$, '^Este link no existe o ya no está disponible\.$', 'portal_act con link revocado');
SELECT t.fails($$SELECT public.portal_act('$$ || upper(t.tk('content')) || $$', 'content_comment', '{}')$$, '^Este link no existe o ya no está disponible\.$', 'comparación exacta (no ignora mayúsculas)');

-- ---------------------------------------------------------------- portal_get: content
CREATE TEMP TABLE g AS SELECT public.portal_get(t.tk('content')) AS j;
SELECT t.eq('content: claves de primer nivel', (SELECT string_agg(k, ',' ORDER BY k) FROM g, jsonb_object_keys(j) k), 'agency,client,content,kind');
SELECT t.eq('agencia y cliente del link', (SELECT concat_ws('/', j ->> 'kind', j #>> '{agency,name}', j #>> '{client,name}', (j #>> '{client,id}') = t.id('c1')::text) FROM g), 'content/Agencia Norte/Cliente Uno/t');
SELECT t.eq('piezas: esperando, con cambios y aprobadas de −30/+60 días, en orden de publicación (ni la vieja, ni la en producción, ni la de otro cliente)',
    (SELECT string_agg(x ->> 'title' || '=' || (x ->> 'status'), ',' ORDER BY o) FROM g, jsonb_array_elements(j -> 'content') WITH ORDINALITY z(x, o)),
    'Promo medialunas=approved,Pan dulce: preventa=client_review,Video receta: budín=changes_requested,Para pedir cambios=client_review');
SELECT t.eq('campos de una pieza (hora HH:MI)', (SELECT string_agg(k, ',' ORDER BY k) FROM g, jsonb_object_keys(j -> 'content' -> 1) k),
    'approved_at,approved_by_name,asset_url,asset_urls,channel,comments,copy,format,id,publish_on,publish_time,status,title');
SELECT t.eq('hora y comentario de la agencia (from_agency, autor = la persona)',
    (SELECT (j -> 'content' -> 1 ->> 'publish_time') || '/' || (j -> 'content' -> 1 -> 'comments' -> 0 ->> 'author') || '/' || (j -> 'content' -> 1 -> 'comments' -> 0 ->> 'from_agency') FROM g),
    '18:00/Caro Especialista/true');
SELECT public.portal_get(t.tk('content'));
SELECT t.as_postgres();
SELECT t.eq('cada portal_get suma una visita y fija last_viewed_at', t.val($$SELECT view_count || '/' || (last_viewed_at IS NOT NULL) FROM public.share_link WHERE id = '$$ || t.id('l_content') || $$'$$), '2/true');

-- ---------------------------------------------------------------- portal_get: portal
SELECT t.as_anon();
CREATE TEMP TABLE gp AS SELECT public.portal_get(t.tk('portal')) AS j;
SELECT t.eq('portal: claves de primer nivel', (SELECT string_agg(k, ',' ORDER BY k) FROM gp, jsonb_object_keys(j) k), 'agency,client,content,invoices,kind,kpis,projects,strategy');
SELECT t.eq('proyectos: horas del mes (sin costos ni personas)', (SELECT string_agg(concat_ws('/', x ->> 'name', x ->> 'kind', x ->> 'period', x ->> 'included', x ->> 'used', x ->> 'available', x ->> 'status'), ',')
       FROM gp, jsonb_array_elements(j -> 'projects') x), 'Retainer Uno/retainer/2026-11-01/1200/660/1500/active');
SELECT t.eq('facturas emitidas de los últimos 6 meses con saldo y estado (vencida)',
    (SELECT string_agg(concat_ws('/', x ->> 'number', x ->> 'fiscal_type', x ->> 'currency', x ->> 'total_cents', x ->> 'balance_cents', x ->> 'status'), ',') FROM gp, jsonb_array_elements(j -> 'invoices') x),
    '1/A/ARS/12100000/7100000/overdue');
SELECT t.eq('KPIs de los 6 meses anteriores (sin el mes en curso ni notas), del cliente del link',
    (SELECT string_agg((x ->> 'period') || ':' || (x ->> 'spend_cents') || ':' || coalesce(x ->> 'leads', 'null'), ',' ORDER BY x ->> 'period') FROM gp, jsonb_array_elements(j -> 'kpis') x),
    '2026-05-01:100000:10,2026-10-01:200000:null');
SELECT t.eq('campos de facturas, proyectos y KPIs: los del contrato',
    (SELECT string_agg(k, ',' ORDER BY k) FROM (SELECT DISTINCT k FROM gp, jsonb_array_elements((j -> 'invoices') || (j -> 'projects') || (j -> 'kpis')) x, jsonb_object_keys(x) k) z),
    'available,balance_cents,channel,clicks,conversions,currency,deliverables,due_date,fiscal_number,fiscal_type,id,impressions,included,issue_date,kind,leads,lines,name,number,paid_at,period,revenue_cents,sessions,spend_cents,status,subtotal_cents,tax_cents,tax_pct,total_cents,used');

-- ---------------------------------------------------------------- portal_get: proposal
CREATE TEMP TABLE gq AS SELECT public.portal_get(t.tk('pr1')) AS j;
SELECT t.eq('proposal: claves', (SELECT string_agg(k, ',' ORDER BY k) FROM gq, jsonb_object_keys(j) k), 'agency,client,kind,proposal');
SELECT t.eq('sin cliente todavía: id null y el nombre de la empresa del deal', (SELECT (j -> 'client' -> 'id') = 'null'::jsonb AND j #>> '{client,name}' = 'Andes Outdoor' FROM gq), true);
SELECT t.eq('propuesta: campos y totales', (SELECT concat_ws('/', x ->> 'number', x ->> 'status', x ->> 'currency', x ->> 'valid_until', x ->> 'monthly_cents', x ->> 'one_off_cents', jsonb_array_length(x -> 'items'))
       FROM gq, LATERAL (SELECT j -> 'proposal' AS x) y), '1/viewed/USD/2026-11-14/150000/90000/2');
SELECT t.eq('ítems: solo los campos del contrato', (SELECT string_agg(k, ',' ORDER BY k) FROM gq, jsonb_object_keys(j #> '{proposal,items,0}') k),
    'adjust_every_months,adjust_index,amount_cents,description,duration_months,hours_minutes,kind,quantity,rollover,title,unit_cents');
CREATE TEMP TABLE gq2 AS SELECT public.portal_get(t.tk('pr2')) AS j;
SELECT t.eq('una enviada con valid_until pasado se muestra y se marca vencida', (SELECT j #>> '{proposal,status}' FROM gq2), 'expired');
SELECT t.as_postgres();
SELECT t.eq('(la base la marcó vencida)', t.val($$SELECT status FROM public.proposal WHERE id = '$$ || t.id('pr2') || $$'$$), 'expired');
-- abrir una enviada la pasa a vista
INSERT INTO public.proposal (id, tenant_id, client_id, title, status, currency, valid_until, sent_at) VALUES
    (t.set_id('pr3', gen_random_uuid()), t.id('A'), t.id('c1'), 'Upsell', 'sent', 'ARS', '2026-11-30', now());
INSERT INTO public.proposal_item (tenant_id, proposal_id, kind, title, unit_cents) VALUES (t.id('A'), t.id('pr3'), 'one_off', 'Fotos', 100000);
INSERT INTO public.share_link (id, tenant_id, kind, proposal_id) VALUES (t.set_id('l_pr3', gen_random_uuid()), t.id('A'), 'proposal', t.id('pr3'));
INSERT INTO t.tok SELECT 'pr3', token FROM public.share_link WHERE id = t.id('l_pr3');
SELECT t.as_anon();
SELECT t.eq('abrir una enviada → vista', (public.portal_get(t.tk('pr3')) #>> '{proposal,status}'), 'viewed');
SELECT t.as_postgres();
SELECT t.eq('(con viewed_at)', t.val($$SELECT status || '/' || (viewed_at IS NOT NULL) FROM public.proposal WHERE id = '$$ || t.id('pr3') || $$'$$), 'viewed/true');

-- nada interno en ninguna respuesta
SELECT t.eq('ninguna clave de costos, tarifas, márgenes, personas o notas en content / portal / proposal',
    (SELECT string_agg(DISTINCT k, ',') FROM (SELECT j FROM g UNION ALL SELECT j FROM gp UNION ALL SELECT j FROM gq UNION ALL SELECT j FROM gq2) a, t.keys(a.j) k
      WHERE k ~ '(cost|margin|(^|_)rate|labor|member|assigned|note|fee|owner|email|hourly|budget|profit|tenant|token|deal|minutes_by|billable)'
        AND k NOT IN ('contact_email', 'accepted_by_email')), NULL);   -- (el contacto de la agencia y el email de quien aceptó son del contrato)
SELECT t.ok((SELECT bool_and(j::text !~ '(Cliente Dos|Cliente Sur|Cliente Tres|De Cliente Dos|600000|1200000)') FROM (SELECT j FROM g UNION ALL SELECT j FROM gp UNION ALL SELECT j FROM gq) a),
    'ni datos de otros clientes ni costos por hora en el texto de las respuestas');

-- ---------------------------------------------------------------- portal_act: contenidos
SELECT t.as_anon();
CREATE TEMP TABLE ga AS SELECT public.portal_act(t.tk('content'), 'content_approve', jsonb_build_object('item_id', t.id('ci1'), 'name', '  Ana López  ')) AS j;
SELECT t.eq('aprobar: la pieza queda aprobada por el nombre que escribió el cliente, con su comentario de aprobación',
    (SELECT concat_ws('/', x ->> 'status', x ->> 'approved_by_name', x -> 'approved_at' <> 'null', k ->> 'kind', k ->> 'author', k ->> 'from_agency', jsonb_array_length(x -> 'comments'))
       FROM ga, jsonb_array_elements(j -> 'content') x, jsonb_array_elements(x -> 'comments') k WHERE x ->> 'id' = t.id('ci1')::text AND k ->> 'kind' = 'approval'),
    'approved/Ana López/t/approval/Ana López/false/2');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_approve', '{"item_id":"$$ || t.id('ci1') || $$","name":"Ana"}')$$, 'ya no está esperando tu revisión', 'no se aprueba dos veces');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_approve', '{"item_id":"$$ || t.id('ci_c2') || $$","name":"Ana"}')$$, 'No encontramos esa pieza', 'un link de contenidos no aprueba piezas de otro cliente');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_approve', '{"item_id":"$$ || t.id('cib') || $$","name":"Ana"}')$$, 'No encontramos esa pieza', 'ni de otra agencia');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_approve', '{"item_id":"$$ || t.id('ci_wip') || $$","name":"Ana"}')$$, 'No encontramos esa pieza', 'ni piezas que no se le muestran');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_approve', '{"item_id":"x'' OR 1=1","name":"Ana"}')$$, 'No encontramos esa pieza', 'item_id que no es uuid');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_approve', '{"name":"Ana"}')$$, 'Falta la pieza', 'sin item_id');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_changes', '{"item_id":"$$ || t.id('ci5') || $$","name":"Ana"}')$$, 'Contanos qué cambiarías', 'pedir cambios exige comentario');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_changes', '{"item_id":"$$ || t.id('ci5') || $$","name":""}')$$, 'Escribí tu nombre', 'sin nombre');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_comment', '{"item_id":"$$ || t.id('ci5') || $$","name":"$$ || repeat('a', 121) || $$","comment":"x"}')$$, 'hasta 120 caracteres', 'nombre de más de 120');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_comment', '{"item_id":"$$ || t.id('ci5') || $$","name":"Ana","comment":"$$ || repeat('a', 2001) || $$"}')$$, 'hasta 2000 caracteres', 'comentario de más de 2000');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'content_comment', '[1, 2]')$$, 'Escribí tu nombre', 'payload que no es objeto');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'drop_table', '{}')$$, 'Esa acción no existe', 'acción desconocida');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'proposal_accept', '{"name":"Ana","email":"a@b.co"}')$$, 'no está disponible en este link', 'un link de contenidos no acepta propuestas');
SELECT t.eq('pedir cambios: changes_requested con el comentario del cliente',
    (SELECT concat_ws('/', x ->> 'status', x -> 'comments' -> 0 ->> 'kind', x -> 'comments' -> 0 ->> 'body')
       FROM jsonb_array_elements(public.portal_act(t.tk('content'), 'content_changes', jsonb_build_object('item_id', t.id('ci5'), 'name', 'Ana', 'comment', 'Otra foto')) -> 'content') x
      WHERE x ->> 'id' = t.id('ci5')::text), 'changes_requested/changes/Otra foto');
SELECT t.eq('comentar una pieza con cambios pedidos', (SELECT jsonb_array_length(x -> 'comments')
       FROM jsonb_array_elements(public.portal_act(t.tk('content'), 'content_comment', jsonb_build_object('item_id', t.id('ci2'), 'name', 'Ana', 'comment', '¿Para cuándo?')) -> 'content') x
      WHERE x ->> 'id' = t.id('ci2')::text), 1);
SELECT t.as_postgres();
SELECT t.eq('el comentario del cliente no tiene persona de la agencia', t.val($$SELECT (member_id IS NULL) || '/' || author_name FROM public.content_comment WHERE body = '¿Para cuándo?'$$), 'true/Ana');
SELECT t.eq('las acciones no suman visitas', t.val($$SELECT view_count FROM public.share_link WHERE id = '$$ || t.id('l_content') || $$'$$), '2');

-- ---------------------------------------------------------------- portal_act: propuestas
SELECT t.as_anon();
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('pr1') || $$', 'proposal_accept', '{"name":"Lucía"}')$$, 'Revisá el email', 'aceptar exige email');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('pr1') || $$', 'content_comment', '{"name":"Lucía","item_id":"$$ || t.id('ci5') || $$","comment":"x"}')$$, 'no está disponible en este link', 'un link de propuesta no toca contenidos');
CREATE TEMP TABLE gacc AS SELECT public.portal_act(t.tk('pr1'), 'proposal_accept', '{"name":"Lucía Bravo","email":"Lucia@Andes.test"}') AS j;
SELECT t.eq('aceptada desde el link', (SELECT (j #>> '{proposal,status}') || '/' || (j #>> '{proposal,accepted_by_name}') || '/' || (j #> '{proposal,accepted_at}' <> 'null') FROM gacc), 'accepted/Lucía Bravo/true');
SELECT t.as_postgres();
SELECT t.eq('la conversión corrió (cliente nuevo con un retainer y un puntual; deal ganado)',
    t.val($$SELECT c.name || '/' || (SELECT count(*) FROM public.project p WHERE p.client_id = c.id) || '/' || (SELECT stage FROM public.deal WHERE id = '$$ || t.id('d1') || $$')
              FROM public.client c WHERE c.id = (SELECT client_id FROM public.proposal WHERE id = '$$ || t.id('pr1') || $$')$$), 'Andes Outdoor/2/won');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('pr1') || $$', 'proposal_accept', '{"name":"Lucía","email":"l@a.co"}')$$, 'Esta propuesta ya fue aceptada', 'no se acepta dos veces');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('pr2') || $$', 'proposal_accept', '{"name":"Ana","email":"a@b.co"}')$$, 'Esta propuesta venció', 'no se acepta una vencida');
SELECT t.eq('rechazar sin motivo desde el link', (public.portal_act(t.tk('pr3'), 'proposal_reject', '{}') #>> '{proposal,status}'), 'rejected');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('pr3') || $$', 'proposal_accept', '{"name":"Ana","email":"a@b.co"}')$$, 'Esta propuesta ya fue respondida', 'ni se acepta una rechazada');

-- ---------------------------------------------------------------- límite: 30 acciones por hora por link
DO $$ BEGIN
    FOR i IN 1..30 LOOP
        PERFORM public.portal_act(t.tk('rate'), 'content_comment', jsonb_build_object('item_id', t.id('ci5'), 'name', 'Ana', 'comment', 'Comentario ' || i));
    END LOOP;
END $$;
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('rate') || $$', 'content_comment', '{"item_id":"$$ || t.id('ci5') || $$","name":"Ana","comment":"31"}')$$,
    'Hiciste muchas acciones seguidas', 'la acción 31 de la hora se rechaza');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('rate') || $$', 'content_approve', '{"item_id":"$$ || t.id('ci5') || $$","name":"Ana"}')$$,
    'Hiciste muchas acciones seguidas', 'cualquier acción del mismo link');
SELECT t.eq('el límite es por link: otro link sigue andando', (SELECT jsonb_typeof(public.portal_act(t.tk('content'), 'content_comment', jsonb_build_object('item_id', t.id('ci5'), 'name', 'Ana', 'comment', 'ok')))), 'object');
SELECT t.eq('portal_get no cuenta para el límite', (public.portal_get(t.tk('rate')) ->> 'kind'), 'content');
SELECT t.as_postgres();
UPDATE private.portal_action SET at = at - interval '61 minutes' WHERE link_id = t.id('l_rate');
SELECT t.as_anon();
SELECT t.eq('pasada la hora vuelve a andar', (SELECT jsonb_typeof(public.portal_act(t.tk('rate'), 'content_comment', jsonb_build_object('item_id', t.id('ci5'), 'name', 'Ana', 'comment', 'de nuevo')))), 'object');

-- authenticated también puede abrir un link (alguien de la agencia mirando lo que ve el cliente)
SELECT t.as_m('a5');
SELECT t.eq('authenticated llama portal_get', (public.portal_get(t.tk('portal')) ->> 'kind'), 'portal');

ROLLBACK;
