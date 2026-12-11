BEGIN;
\ir _setup.sql
ALTER TABLE public.task_comment ADD CONSTRAINT t_review_fail CHECK (body NOT LIKE '%FALLA%');
SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, assigned_to, status, position) VALUES
    (t.set_id('review', gen_random_uuid()), t.id('p1'), 'Revisar diseño', t.id('a3'), 'review', 8);
SELECT t.fails($$SELECT public.request_task_changes(t.id('review'),0,'FALLA',9)$$, 't_review_fail', 'error al insertar comentario');
SELECT t.eq('se conservan estado, versión y posición', (SELECT status || '/' || review_version || '/' || position FROM public.task WHERE id=t.id('review')), 'review/0/8');
SELECT t.eq('sin comentarios parciales', (SELECT count(*) FROM public.task_comment WHERE task_id=t.id('review')), 0);
SELECT t.as_m('a3');
SELECT t.fails($$SELECT public.request_task_changes(t.id('review'),0,'Otro texto',9)$$, 'No tenés permiso', 'asignada sin gestión');
SELECT t.as_m('b1');
SELECT t.fails($$SELECT public.request_task_changes(t.id('review'),0,'Otro texto',9)$$, 'revisión cambió', 'otra agencia');
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.request_task_changes(t.id('review'),0,'  ',9)$$, 'Escribí', 'sin instrucciones');
SELECT t.eq('vuelve a curso', (public.request_task_changes(t.id('review'),0,'Más contraste',9)).status, 'in_progress');
SELECT t.eq('un comentario, autor y mención correctos', (SELECT count(*) FROM public.task_comment WHERE task_id=t.id('review')
    AND body LIKE '@% Más contraste' AND mentions=ARRAY[t.id('a3')] AND author_id=t.id('a2')),1);
SELECT t.fails($$SELECT public.request_task_changes(t.id('review'),1,'Otra vez',9)$$, 'revisión cambió', 'ya no está en revisión');
UPDATE public.task SET status='review', review_version=0 WHERE id=t.id('review');
SELECT t.fails($$SELECT public.request_task_changes(t.id('review'),0,'Otra vez',9)$$, 'revisión cambió', 'una versión vieja no sirve al volver a revisión');
SELECT t.eq('sin duplicados', (SELECT count(*) FROM public.task_comment WHERE task_id=t.id('review')),1);
ROLLBACK;
