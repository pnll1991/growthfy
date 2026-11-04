-- Estrategia de cliente: permisos (ver con clientes:view o contenidos:view; editar con clientes:manage o contenidos:manage), aislamiento, validación
-- (los textos de strategyError de js/data/strategy.js + canales/formatos válidos), versión e historial (últimas 50), aprobada → borrador al cambiar
-- contenido, set_strategy_status, restore_strategy, y el portal: `strategy` en kind portal (sin updated_by / notes / historial), strategy_approve
-- y strategy_comment con el límite y los errores de siempre.
BEGIN;
\ir _setup.sql

CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT SELECT ON t.tok TO anon, authenticated;
CREATE FUNCTION t.tk(p_k text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT token FROM t.tok WHERE k = p_k $$;
GRANT EXECUTE ON FUNCTION t.tk(text) TO anon, authenticated;

SELECT t.as_m('b1');
SELECT public.save_strategy(t.id('cb1'), '{"summary": "Estrategia de B"}');

-- ---------------------------------------------------------------- guardar
SELECT t.as_m('a3');   -- especialista: contenidos:manage (sin clientes:manage)
CREATE TEMP TABLE s1 AS SELECT * FROM public.save_strategy(t.id('c1'), jsonb_build_object(
    'summary', '  Panadería de barrio con delivery  ', 'tone_of_voice', 'Cercano', 'notes', 'Interno: el dueño es difícil',
    'brand_colors', '[{"name": "Verde marca", "hex": "#15803D", "usage": "fondos"}]'::jsonb,
    'content_pillars', '[{"name": "Producto", "share_pct": 60}, {"name": "Detrás de escena", "share_pct": 40}]'::jsonb,
    'channels', '[{"channel": "instagram", "frequency_per_week": 4, "formats": ["reel", "carousel"]}]'::jsonb,
    'status', 'approved', 'version', 99, 'updated_by', t.id('a1'), 'ignorado', 1), 'Primera versión');
GRANT SELECT ON s1 TO authenticated;
SELECT t.eq('alta: versión 1, borrador, texto sin espacios, actualizada por quien llama (lo demás se ignora)',
    (SELECT concat_ws('/', version, status, summary, updated_by = t.id('a3'), share_in_portal, jsonb_array_length(assets)) FROM s1), '1/draft/Panadería de barrio con delivery/t/t/0');
SELECT t.eq('sin historial todavía', t.cnt('SELECT 1 FROM public.strategy_revision'), 0);
SELECT public.save_strategy(t.id('c1'), '{"objectives": "Duplicar pedidos"}', 'Objetivos de noviembre');
SELECT t.eq('cada cambio de contenido sube la versión y guarda la anterior (con la nota y la persona del cambio)',
    t.val($$SELECT s.version || '/' || r.version || '/' || r.note || '/' || (r.snapshot ->> 'summary') || '/' || coalesce(r.snapshot ->> 'objectives', '-') || '/' || (r.member_id = '$$ || t.id('a3') || $$')
              FROM public.client_strategy s JOIN public.strategy_revision r ON r.client_id = s.client_id WHERE s.client_id = '$$ || t.id('c1') || $$'$$),
    '2/1/Objetivos de noviembre/Panadería de barrio con delivery/-/true');
SELECT public.save_strategy(t.id('c1'), '{"objectives": "Duplicar pedidos", "share_in_portal": false}');
SELECT t.eq('sin cambio de contenido no hay versión nueva (share_in_portal no versiona)',
    t.val($$SELECT version || '/' || share_in_portal || '/' || (SELECT count(*) FROM public.strategy_revision) FROM public.client_strategy WHERE client_id = '$$ || t.id('c1') || $$'$$), '2/false/1');
SELECT public.save_strategy(t.id('c1'), '{"share_in_portal": true}');

-- validación (mismos textos que strategyError)
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"brand_colors": [{"name": "Rojo", "hex": "rojo"}]}')$$, 'El color «Rojo» tiene que ser un hex como #15803D', 'hex inválido');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"brand_colors": [{"name": "", "hex": "#FFFFFF"}]}')$$, 'Cada color necesita un nombre', 'color sin nombre');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"typography": [{"name": "Montserrat", "url": "http://fonts.example.com"}]}')$$, 'El link de «Montserrat» tiene que empezar con https://', 'tipografía con http');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"assets": [{"label": "Logo", "url": "javascript:alert(1)"}]}')$$, 'Cada archivo de marca necesita un nombre y un link https://', 'asset sin https');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"competitors": [{"name": "X", "url": "ftp://x"}]}')$$, 'El link de «X» tiene que empezar con https://', 'referente sin https');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"content_pillars": [{"name": "A", "share_pct": 70}, {"name": "B", "share_pct": 40}]}')$$, 'Los pilares suman 110 %: no pueden pasar de 100 %', 'pilares > 100 %');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"content_pillars": [{"share_pct": 10}]}')$$, 'Cada pilar necesita un nombre', 'pilar sin nombre');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"channels": [{"frequency_per_week": 2}]}')$$, 'Elegí el canal de cada fila', 'canal vacío');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"channels": [{"channel": "myspace"}]}')$$, 'El canal «myspace» no es válido', 'canal desconocido');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"channels": [{"channel": "instagram", "formats": ["reel", "hologram"]}]}')$$, 'El formato «hologram» no es válido', 'formato desconocido');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', jsonb_build_object('audience', repeat('a', 8001)))$$, 'El texto de «audience» es demasiado largo \(máximo 8000', 'texto de más de 8000');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', jsonb_build_object('typography', (SELECT jsonb_agg(jsonb_build_object('name', 'T' || i)) FROM generate_series(1, 7) i)))$$,
    'Hay demasiados elementos en «typography» \(máximo 6\)', 'más de 6 tipografías');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"assets": "no es lista"}')$$, 'Hay demasiados elementos en «assets»', 'lista que no es lista');
SELECT t.fails($$UPDATE public.client_strategy SET brand_colors = '[{"name": "X", "hex": "#12345"}]' WHERE client_id = '$$ || t.id('c1') || $$'$$, 'tiene que ser un hex', 'la validación vale también para UPDATE directo');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('internal_A') || $$', '{}')$$, 'El cliente no existe o no tenés acceso', 'el cliente interno no tiene estrategia');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('cb1') || $$', '{"summary": "x"}')$$, 'El cliente no existe o no tenés acceso', 'save_strategy con cliente de B');
SELECT t.fails($$INSERT INTO public.client_strategy (client_id) VALUES ('$$ || t.id('cb1') || $$')$$, 'El cliente no existe en esta agencia', 'INSERT directo con cliente de B');
SELECT t.eq('A no ve la estrategia de B', t.cnt('SELECT 1 FROM public.client_strategy') || '/' || t.cnt('SELECT 1 FROM public.strategy_revision'), '1/1');

-- estado: solo por RPC; aprobada vuelve a borrador si cambia el contenido
SELECT t.fails($$UPDATE public.client_strategy SET status = 'approved' WHERE client_id = '$$ || t.id('c1') || $$'$$, 'cambia con set_strategy_status', 'el estado no se cambia a mano');
SELECT t.fails($$SELECT public.set_strategy_status('$$ || t.id('c1') || $$', 'final')$$, 'Estado de estrategia inválido', 'estado inválido');
SELECT t.eq('aprobada desde la app: con fecha y el nombre de quien llama, sin versión nueva',
    (SELECT concat_ws('/', s.status, s.approved_by_name, s.approved_at IS NOT NULL, s.version) FROM public.set_strategy_status(t.id('c1'), 'approved') s), 'approved/Caro Especialista/t/2');
UPDATE public.client_strategy SET hashtags = '#pan' WHERE client_id = t.id('c1');
SELECT t.eq('cambiar contenido de una aprobada → borrador, sin aprobación, versión 3',
    t.val($$SELECT concat_ws('/', status, coalesce(approved_by_name, '-'), coalesce(approved_at::text, '-'), version) FROM public.client_strategy WHERE client_id = '$$ || t.id('c1') || $$'$$), 'draft/-/-/3');
SELECT public.set_strategy_status(t.id('c1'), 'approved');
SELECT public.save_strategy(t.id('c1'), '{"notes": "Otra nota interna"}');
SELECT t.eq('también con save_strategy', t.val($$SELECT status || '/' || version FROM public.client_strategy WHERE client_id = '$$ || t.id('c1') || $$'$$), 'draft/4');

-- restaurar: crea una versión nueva con el contenido viejo
CREATE TEMP TABLE rs AS SELECT * FROM public.restore_strategy(t.id('c1'), 1);
GRANT SELECT ON rs TO authenticated;
SELECT t.eq('restore v1: versión 5 con el contenido de la 1', (SELECT concat_ws('/', version, coalesce(objectives, '-'), coalesce(hashtags, '-'), notes, summary) FROM rs),
    '5/-/-/Interno: el dueño es difícil/Panadería de barrio con delivery');
SELECT t.eq('y queda en el historial con su nota', t.val($$SELECT note FROM public.strategy_revision WHERE client_id = '$$ || t.id('c1') || $$' AND version = 4$$), 'Restaurada la versión 1');
SELECT t.fails($$SELECT public.restore_strategy('$$ || t.id('c1') || $$', 42)$$, 'Esa versión no está en el historial', 'versión inexistente');
-- se conservan las últimas 50
DO $$ BEGIN FOR i IN 1..55 LOOP PERFORM public.save_strategy(t.id('c1'), jsonb_build_object('hashtags', '#v' || i)); END LOOP; END $$;
SELECT t.eq('historial: las últimas 50 versiones', t.val($$SELECT count(*) || '/' || min(version) || '/' || max(version) FROM public.strategy_revision WHERE client_id = '$$ || t.id('c1') || $$'$$), '50/10/59');

-- ---------------------------------------------------------------- permisos
SELECT t.as_m('a5');   -- solo lectura: clientes:view + contenidos:view
SELECT t.eq('solo lectura ve la estrategia y el historial', t.cnt('SELECT 1 FROM public.client_strategy') || '/' || t.cnt('SELECT 1 FROM public.strategy_revision'), '1/50');
SELECT t.fails($$SELECT public.save_strategy('$$ || t.id('c1') || $$', '{"summary": "x"}')$$, 'No tenés permiso para editar la estrategia', 'solo lectura no guarda');
SELECT t.fails($$SELECT public.set_strategy_status('$$ || t.id('c1') || $$', 'approved')$$, 'No tenés permiso para editar la estrategia', 'ni aprueba');
SELECT t.fails($$SELECT public.restore_strategy('$$ || t.id('c1') || $$', 10)$$, 'No tenés permiso para editar la estrategia', 'ni restaura');
UPDATE public.client_strategy SET summary = 'hackeado';
SELECT t.fails('INSERT INTO public.strategy_revision (client_id, version, snapshot) VALUES (t.id(''c1''), 999, ''{}'')', 'permission denied', 'el historial no se escribe a mano');
SELECT t.as_m('a2');   -- account: clientes:manage
SELECT t.eq('el UPDATE de solo lectura no pasó; account edita', (public.save_strategy(t.id('c1'), '{"audience": "Familias del barrio"}')).summary, 'Panadería de barrio con delivery');
SELECT t.as_postgres();
UPDATE public.member SET denies = ARRAY['clientes:view', 'contenidos:view'] WHERE id = t.id('a4');
SELECT t.as_m('a4');
SELECT t.eq('sin clientes:view ni contenidos:view no la ve', t.cnt('SELECT 1 FROM public.client_strategy'), 0);

-- ---------------------------------------------------------------- portal
SELECT t.as_postgres();
INSERT INTO public.client (id, tenant_id, name, status) VALUES (t.set_id('c7', gen_random_uuid()), t.id('A'), 'Sin estrategia', 'active');
INSERT INTO public.share_link (id, tenant_id, kind, client_id) VALUES (t.set_id('l_portal', gen_random_uuid()), t.id('A'), 'portal', t.id('c1')),
    (t.set_id('l_content', gen_random_uuid()), t.id('A'), 'content', t.id('c1')), (t.set_id('l_c7', gen_random_uuid()), t.id('A'), 'portal', t.id('c7'));
INSERT INTO t.tok SELECT replace(k, 'l_', ''), l.token FROM t.ids JOIN public.share_link l ON l.id = t.ids.id WHERE k LIKE 'l\_%';
SELECT t.as_anon();
CREATE TEMP TABLE gp AS SELECT public.portal_get(t.tk('portal')) AS j;
SELECT t.eq('portal: strategy con contenido + status, approved_at, version y updated_at (sin updated_by, notes, share_in_portal ni historial)',
    (SELECT string_agg(k, ',' ORDER BY k COLLATE "C") FROM gp, jsonb_object_keys(j -> 'strategy') k),
    'approved_at,assets,audience,brand_colors,channels,competitors,content_pillars,donts,dos,hashtags,objectives,status,summary,tone_of_voice,typography,updated_at,value_proposition,version,visual_style');
SELECT t.ok((SELECT j::text !~ 'Interno: el dueño|Otra nota interna' FROM gp), 'las notas internas no viajan');
SELECT t.eq('el link de contenidos no trae estrategia', (SELECT public.portal_get(t.tk('content')) ? 'strategy'), false);
SELECT t.eq('cliente sin estrategia: strategy null', (public.portal_get(t.tk('c7')) -> 'strategy'), 'null'::jsonb);
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('portal') || $$', 'strategy_approve', '{"name": "Ana"}')$$, 'La estrategia no está esperando tu aprobación', 'solo se aprueba en revisión');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('content') || $$', 'strategy_approve', '{"name": "Ana"}')$$, 'no está disponible en este link', 'solo desde un link de portal');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('c7') || $$', 'strategy_comment', '{"name": "Ana", "comment": "x"}')$$, 'No encontramos la estrategia', 'sin estrategia');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('portal') || $$', 'strategy_comment', '{"name": "Ana"}')$$, 'Escribí tu comentario', 'comentario vacío');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('portal') || $$', 'strategy_comment', '{"comment": "hola"}')$$, 'Escribí tu nombre', 'sin nombre');
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('portal') || $$', 'strategy_comment', jsonb_build_object('name', 'Ana', 'comment', repeat('x', 2001)))$$, 'hasta 2000 caracteres', 'comentario largo');
SELECT t.fails($$SELECT public.portal_act('$$ || rpad('z', 43, 'z') || $$', 'strategy_approve', '{"name": "Ana"}')$$, '^Este link no existe o ya no está disponible\.$', 'token desconocido: error genérico');
SELECT t.eq('comentar: devuelve el portal', (public.portal_act(t.tk('portal'), 'strategy_comment', '{"name": " Ana López ", "comment": "Sumemos más recetas"}') ->> 'kind'), 'portal');
SELECT t.as_postgres();
SELECT t.eq('el comentario es una actividad del cliente (nota, sin autor)',
    t.val($$SELECT kind || '/' || coalesce(author_id::text, 'null') || '/' || body FROM public.activity WHERE client_id = '$$ || t.id('c1') || $$'$$),
    'note/null/Comentario de Ana López sobre la estrategia: Sumemos más recetas');
SELECT t.as_m('a2');
SELECT public.set_strategy_status(t.id('c1'), 'in_review');
SELECT t.as_anon();
CREATE TEMP TABLE ga AS SELECT public.portal_act(t.tk('portal'), 'strategy_approve', '{"name": "Ana López"}') AS j;
SELECT t.eq('aprobada desde el portal', (SELECT (j #>> '{strategy,status}') || '/' || (j #> '{strategy,approved_at}' <> 'null') FROM ga), 'approved/true');
SELECT t.as_postgres();
SELECT t.eq('con el nombre del cliente y sin versión nueva', t.val($$SELECT approved_by_name || '/' || version FROM public.client_strategy WHERE client_id = '$$ || t.id('c1') || $$'$$), 'Ana López/61');
UPDATE public.client_strategy SET share_in_portal = false WHERE client_id = t.id('c1');
SELECT t.as_anon();
SELECT t.eq('share_in_portal = false: strategy null', (public.portal_get(t.tk('portal')) -> 'strategy'), 'null'::jsonb);
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('portal') || $$', 'strategy_comment', '{"name": "Ana", "comment": "x"}')$$, 'No encontramos la estrategia', 'ni acciones si no se comparte');
SELECT t.fails('SELECT * FROM public.client_strategy', 'permission denied', 'anon no lee la tabla');
-- límite compartido con las demás acciones del link (30/h): ya hubo 2 acciones que pasaron; 28 más y la siguiente falla
SELECT t.as_postgres();
UPDATE public.client_strategy SET share_in_portal = true WHERE client_id = t.id('c1');
SELECT t.as_anon();
DO $$ BEGIN FOR i IN 1..28 LOOP PERFORM public.portal_act(t.tk('portal'), 'strategy_comment', jsonb_build_object('name', 'Ana', 'comment', 'n' || i)); END LOOP; END $$;
SELECT t.fails($$SELECT public.portal_act('$$ || t.tk('portal') || $$', 'strategy_comment', '{"name": "Ana", "comment": "31"}')$$, 'Hiciste muchas acciones seguidas', 'límite de 30 por hora');

ROLLBACK;
