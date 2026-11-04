-- Contenidos: RLS (contenidos:view / manage y la regla de la persona asignada), aislamiento, transiciones de set_content_status (TRANSITIONS de
-- js/modules/content.js), fechas y nombre de aprobación, comentarios, y el disparador que vuelve a revisión interna una pieza aprobada si se
-- edita su texto o su link.
BEGIN;
\ir _setup.sql

SELECT t.as_m('b1');
INSERT INTO public.content_item (id, client_id, title) VALUES (t.set_id('cib', gen_random_uuid()), t.id('cb1'), 'Pieza de B');

SELECT t.as_m('a3');   -- especialista: contenidos:*
INSERT INTO public.content_item (id, client_id, project_id, title, channel, format, publish_on, publish_time, copy, asset_url, assigned_to) VALUES
    (t.set_id('ci1', gen_random_uuid()), t.id('c1'), t.id('p1'), 'Pan dulce', 'instagram', 'post', '2026-11-20', '18:00', 'Reservá tu pan dulce', 'https://drive.example.com/1', t.id('a3')),
    (t.set_id('ci2', gen_random_uuid()), t.id('c1'), NULL, 'Para finanzas', 'tiktok', 'video', NULL, NULL, NULL, NULL, t.id('a4'));
SELECT t.eq('una pieza nueva arranca en idea', t.val($$SELECT status FROM public.content_item WHERE id = '$$ || t.id('ci1') || $$'$$), 'idea');
SELECT t.fails($$INSERT INTO public.content_item (client_id, title, status) VALUES ('$$ || t.id('c1') || $$', 'x', 'approved')$$, 'arranca como idea', 'no se crea aprobada');
SELECT t.fails($$INSERT INTO public.content_item (client_id, title, asset_url) VALUES ('$$ || t.id('c1') || $$', 'x', 'http://inseguro')$$, 'content_asset_https', 'asset solo https');
SELECT t.fails($$INSERT INTO public.content_item (client_id, project_id, title) VALUES ('$$ || t.id('c1') || $$', '$$ || t.id('p_internal_A') || $$', 'x')$$, 'El proyecto es de otro cliente', 'proyecto de otro cliente');
SELECT t.fails($$INSERT INTO public.content_item (client_id, title) VALUES ('$$ || t.id('internal_A') || $$', 'x')$$, 'cliente interno no tiene calendario', 'el cliente interno no tiene contenidos');
SELECT t.fails($$INSERT INTO public.content_item (client_id, title) VALUES ('$$ || t.id('cb1') || $$', 'x')$$, 'El cliente no existe en esta agencia', 'pieza de A con cliente de B');
SELECT t.fails($$INSERT INTO public.content_item (client_id, title, assigned_to) VALUES ('$$ || t.id('c1') || $$', 'x', '$$ || t.id('b1') || $$')$$, 'La persona no existe en esta agencia', 'asignada a persona de B');
SELECT t.eq('A no ve piezas de B', t.cnt('SELECT 1 FROM public.content_item'), 2);
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('cib') || $$', 'in_progress')$$, 'No existe o no tenés acceso', 'set_content_status con pieza de B');

-- transiciones
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci1') || $$', 'approved')$$, 'No se puede pasar de «Idea» a «Aprobado»', 'idea → approved no');
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci1') || $$', 'listo')$$, 'Estado de contenido inválido', 'estado inválido');
SELECT t.fails($$UPDATE public.content_item SET status = 'in_progress' WHERE id = '$$ || t.id('ci1') || $$'$$, 'cambia con set_content_status', 'el estado no se cambia a mano');
SELECT t.eq('idea → in_progress → internal_review', (SELECT (public.set_content_status(t.id('ci1'), 'in_progress'))).status || '/' || (public.set_content_status(t.id('ci1'), 'internal_review')).status,
    'in_progress/internal_review');
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci1') || $$', 'approved')$$, 'No se puede pasar de «Revisión interna» a «Aprobado»', 'internal_review → approved no (pasa por el cliente)');
SELECT t.eq('internal_review → client_review fija sent_to_client_at', (SELECT (c.sent_to_client_at IS NOT NULL)::text FROM public.set_content_status(t.id('ci1'), 'client_review') c), 'true');
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci1') || $$', 'changes_requested')$$, 'Contá qué cambios', 'pedir cambios exige comentario');
SELECT public.set_content_status(t.id('ci1'), 'changes_requested', 'Cambiar la foto');
SELECT t.eq('el comentario queda como changes, con el nombre de quien llama', t.val($$SELECT kind || '/' || author_name || '/' || body || '/' || (member_id = '$$ || t.id('a3') || $$') FROM public.content_comment$$),
    'changes/Caro Especialista/Cambiar la foto/true');
SELECT public.set_content_status(t.id('ci1'), 'client_review');
SELECT t.eq('client_review → approved: approved_at y approved_by_name = nombre de quien llama',
    (SELECT c.status || '/' || c.approved_by_name || '/' || (c.approved_at IS NOT NULL) FROM public.set_content_status(t.id('ci1'), 'approved', 'Ok del cliente por WhatsApp') c), 'approved/Caro Especialista/true');
SELECT t.eq('con comentario de aprobación', t.cnt($$SELECT 1 FROM public.content_comment WHERE kind = 'approval'$$), 1);
SELECT t.eq('approved → scheduled conserva la aprobación', (SELECT c.status || '/' || c.approved_by_name FROM public.set_content_status(t.id('ci1'), 'scheduled') c), 'scheduled/Caro Especialista');
SELECT public.set_content_status(t.id('ci1'), 'approved');
SELECT t.fails($$UPDATE public.content_item SET approved_by_name = 'Otro' WHERE id = '$$ || t.id('ci1') || $$'$$, 'cambia con set_content_status', 'la aprobación no se escribe a mano');

-- editar texto o link de una aprobada → vuelve a revisión interna y se borra la aprobación; otros cambios no
UPDATE public.content_item SET publish_time = '19:00' WHERE id = t.id('ci1');
SELECT t.eq('cambiar la hora no toca la aprobación', t.val($$SELECT status || '/' || approved_by_name FROM public.content_item WHERE id = '$$ || t.id('ci1') || $$'$$), 'approved/Caro Especialista');
UPDATE public.content_item SET copy = 'Reservá tu pan dulce artesanal' WHERE id = t.id('ci1');
SELECT t.eq('cambiar el texto de una aprobada → internal_review sin aprobación',
    t.val($$SELECT status || '/' || coalesce(approved_by_name, '-') || '/' || coalesce(approved_at::text, '-') FROM public.content_item WHERE id = '$$ || t.id('ci1') || $$'$$), 'internal_review/-/-');
SELECT public.set_content_status(t.id('ci1'), 'client_review'), public.set_content_status(t.id('ci1'), 'approved');
UPDATE public.content_item SET asset_url = 'https://drive.example.com/2' WHERE id = t.id('ci1');
SELECT t.eq('cambiar el link de una aprobada también', t.val($$SELECT status FROM public.content_item WHERE id = '$$ || t.id('ci1') || $$'$$), 'internal_review');
SELECT public.set_content_status(t.id('ci1'), 'client_review'), public.set_content_status(t.id('ci1'), 'approved'), public.set_content_status(t.id('ci1'), 'published');
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci1') || $$', 'approved')$$, 'No se puede pasar de «Publicado»', 'published es final');

-- persona asignada sin contenidos (finanzas): ve la suya, la mueve a in_progress / internal_review y edita texto y link; nada más
SELECT t.as_m('a4');
SELECT t.eq('finanzas (sin contenidos) ve solo la pieza asignada', t.cnt('SELECT 1 FROM public.content_item'), 1);
SELECT t.eq('la asignada la pasa a in_progress y a internal_review',
    (public.set_content_status(t.id('ci2'), 'in_progress')).status || '/' || (public.set_content_status(t.id('ci2'), 'internal_review')).status, 'in_progress/internal_review');
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci2') || $$', 'client_review')$$, 'No tenés permiso para editar este contenido', 'la asignada no la manda al cliente');
UPDATE public.content_item SET copy = 'Texto de finanzas' WHERE id = t.id('ci2');
SELECT t.eq('la asignada edita el texto', t.val($$SELECT copy FROM public.content_item WHERE id = '$$ || t.id('ci2') || $$'$$), 'Texto de finanzas');
SELECT t.fails($$UPDATE public.content_item SET title = 'Otro' WHERE id = '$$ || t.id('ci2') || $$'$$, 'Solo podés editar el texto y el link', 'la asignada no edita el resto');
INSERT INTO public.content_comment (content_item_id, author_name, body) VALUES (t.id('ci2'), 'Me hago pasar por el cliente', 'Listo');
SELECT t.eq('el autor de un comentario de la app es quien llama (no se puede firmar como otro)',
    t.val($$SELECT author_name || '/' || (member_id IS NOT NULL) FROM public.content_comment WHERE body = 'Listo'$$), 'Dani Finanzas/true');
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci1') || $$', 'in_progress')$$, 'No existe o no tenés acceso', 'no toca piezas que no ve');
SELECT t.fails($$INSERT INTO public.content_item (client_id, title) VALUES ('$$ || t.id('c1') || $$', 'x')$$, 'row-level security', 'sin contenidos:manage no crea piezas');

-- solo lectura: ve todo, no escribe ni comenta
SELECT t.as_m('a5');
SELECT t.eq('solo lectura ve piezas y comentarios', t.cnt('SELECT 1 FROM public.content_item') || '/' || t.cnt('SELECT 1 FROM public.content_comment'), '2/3');
SELECT t.fails($$INSERT INTO public.content_comment (content_item_id, author_name, body) VALUES ('$$ || t.id('ci1') || $$', 'x', 'y')$$, 'row-level security', 'solo lectura no comenta');
SELECT t.fails($$SELECT public.set_content_status('$$ || t.id('ci2') || $$', 'in_progress')$$, 'No tenés permiso para editar este contenido', 'solo lectura no mueve');
UPDATE public.content_item SET copy = 'hackeado' WHERE id = t.id('ci2');
DELETE FROM public.content_item WHERE id = t.id('ci2');
SELECT t.eq('el UPDATE/DELETE de solo lectura no pasó', t.val($$SELECT copy FROM public.content_item WHERE id = '$$ || t.id('ci2') || $$'$$), 'Texto de finanzas');
SELECT t.fails($$INSERT INTO public.content_comment (content_item_id, author_name, kind) VALUES ('$$ || t.id('ci1') || $$', 'x', 'comment')$$, 'row-level security|body_required', 'un comentario sin texto no entra');

ROLLBACK;
