-- Reserva antes del envío, reintentos y conciliación. No se habla con Meta.
BEGIN;
\ir _setup.sql

INSERT INTO public.connection(id, tenant_id, provider, name) VALUES (t.set_id('cn', gen_random_uuid()), t.id('A'), 'meta_ads', 'Meta');
INSERT INTO public.content_item(id, tenant_id, client_id, title, status) VALUES
    (t.set_id('post', gen_random_uuid()), t.id('A'), t.id('c1'), 'Anuncio', 'approved'),
    (t.set_id('story', gen_random_uuid()), t.id('A'), t.id('c1'), 'Historia', 'scheduled'),
    (t.set_id('draft', gen_random_uuid()), t.id('A'), t.id('c1'), 'Borrador', 'idea');
CREATE FUNCTION t.reserve(p_item uuid, p_payload jsonb DEFAULT '{"page_id":"10","caption":"Hola"}', p_target text DEFAULT 'facebook_post')
RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.reserve_meta_publish(t.id('A'),t.id('a1'),t.id('c1'),t.id('cn'),p_item,p_target,p_payload)
$$;
CREATE FUNCTION t.settle(p_job uuid, p_result text, p_external text DEFAULT NULL, p_url text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.resolve_meta_publish(t.id('A'),t.id('c1'),t.id('a1'),p_job,p_result,p_external,p_url)
$$;
SELECT t.set_id('job', (t.reserve(t.id('post')) #>> '{job,id}')::uuid);
SELECT t.eq('reserva persistida antes de enviar', (SELECT status FROM public.publish_job WHERE id = t.id('job')), 'sending');
SELECT t.eq('la segunda solicitud no envía', t.reserve(t.id('post')) ->> 'send', 'false');
SELECT t.fails($$SELECT t.reserve(t.id('post'), '{"caption":"distinto"}')$$, 'envío en curso', 'la pieza no se vuelve a enviar con otro texto');
SELECT t.fails($$SELECT t.reserve(t.id('draft'))$$, 'aprobadas', 'solo se publican piezas listas');
SELECT t.fails($$SELECT t.settle(t.id('job'), 'absent')$$, 'en curso', 'no se libera un envío en curso');
SELECT t.fails($$SELECT public.resolve_meta_publish(t.id('B'),t.id('cb1'),t.id('b1'),t.id('job'),'remote','10_20')$$,
    'no se encontró', 'ninguna confirmación cruza agencias');
SELECT t.fails($$SELECT public.reserve_meta_publish(t.id('A'),t.id('a5'),t.id('c1'),t.id('cn'),null,'facebook_post','{}')$$,
    'permiso', 'la reserva requiere permisos de contenidos');
SELECT t.eq('respuesta perdida marca la duda', t.settle(t.id('job'),'uncertain') #>> '{job,status}', 'uncertain');
SELECT t.eq('repetir una solicitud incierta no publica', t.reserve(t.id('post')) ->> 'send', 'false');
SELECT t.fails($$SELECT t.settle(t.id('job'), 'absent')$$, 'en curso', 'no se libera una respuesta ambigua que Meta aún puede procesar');
SELECT t.eq('la conciliación devuelve la pieza actualizada', t.settle(t.id('job'),'verified','10_20') #>> '{item,status}', 'published');
SELECT t.eq('quedó la URL en el calendario', (SELECT published_url FROM public.content_item WHERE id = t.id('post')), 'https://www.facebook.com/10_20');
SELECT t.eq('queda constancia de quién concilió', (SELECT reconciled_by FROM public.publish_job WHERE id = t.id('job')), t.id('a1'));
SELECT t.eq('volver a abrir devuelve el mismo comprobante', t.reserve(t.id('post')) #>> '{job,external_id}', '10_20');
SELECT t.eq('confirmación repetida no pisa el resultado', t.settle(t.id('job'),'uncertain') #>> '{item,status}', 'published');
SELECT t.eq('un solo registro', (SELECT count(*) FROM public.publish_job), 1);

-- El registro local falla después de que Meta dio su identificador.
CREATE FUNCTION t.break_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fallo local'; END $$;
CREATE TRIGGER test_fail BEFORE UPDATE ON public.content_item FOR EACH ROW EXECUTE FUNCTION t.break_update();
SELECT t.set_id('job2', (t.reserve(t.id('story'),'{}','instagram_story') #>> '{job,id}')::uuid);
SELECT t.eq('fallo local mantiene el comprobante', t.settle(t.id('job2'),'remote','123') #>> '{job,external_id}', '123');
SELECT t.eq('se vuelve a abrir el mismo intento', t.reserve(t.id('story'),'{}','instagram_story') #>> '{job,status}', 'uncertain');
SELECT t.fails($$SELECT t.settle(t.id('job2'),'absent')$$, 'ya tiene', 'con id real no se libera');
DROP TRIGGER test_fail ON public.content_item;
SELECT t.eq('el reintento local sincroniza el calendario', t.settle(t.id('job2'),'remote','123') #>> '{item,status}', 'published');

SELECT t.set_id('job3', (t.reserve(NULL,'{"initial_status":"PAUSED"}','meta_ad_campaign') #>> '{job,id}')::uuid);
SELECT t.eq('rechazo de Meta habilita un nuevo intento', t.settle(t.id('job3'),'rejected') #>> '{job,status}', 'error');
SELECT t.eq('es posible volver a crear la campaña', t.reserve(NULL,'{"initial_status":"PAUSED"}','meta_ad_campaign') ->> 'send', 'true');
SELECT t.set_id('job4', (t.reserve(NULL,'{"initial_status":"PAUSED"}','meta_ad_campaign') #>> '{job,id}')::uuid);
SELECT t.eq('la campaña queda en pausa', t.settle(t.id('job4'),'remote','144') #>> '{job,status}', 'paused');
SELECT t.eq('no se duplica una campaña confirmada', t.reserve(NULL,'{"initial_status":"PAUSED"}','meta_ad_campaign') ->> 'send', 'false');
SELECT t.set_id('job5', (t.reserve(NULL) #>> '{job,id}')::uuid);
UPDATE public.publish_job SET created_at = now() - interval '5 minutes' WHERE id = t.id('job5');
SELECT t.eq('ni el vencimiento reenvía solo', t.reserve(NULL) ->> 'send', 'false');
SELECT t.eq('la ausencia comprobada libera el envío', t.settle(t.id('job5'),'absent') #>> '{job,status}', 'error');
SELECT t.eq('la próxima solicitud sí puede enviar', t.reserve(NULL) ->> 'send', 'true');

-- Una edición durante la llamada no puede terminar publicada como si hubiera sido aprobada.
UPDATE public.content_item SET status = 'approved' WHERE id = t.id('draft');
SELECT t.set_id('job6', (t.reserve(t.id('draft')) #>> '{job,id}')::uuid);
UPDATE public.content_item SET copy = 'Cambio posterior' WHERE id = t.id('draft');
SELECT t.eq('se conserva el comprobante de la versión anterior', t.settle(t.id('job6'),'remote','234') #>> '{job,status}', 'uncertain');
SELECT t.eq('se concilia sin reemplazar la corrección', t.settle(t.id('job6'),'verified','234') #>> '{item,copy}', 'Cambio posterior');
SELECT t.eq('la nueva versión sigue en revisión', (SELECT status FROM public.content_item WHERE id = t.id('draft')), 'internal_review');

SELECT t.as_m('a1');
SELECT t.fails($$DELETE FROM public.publish_job$$, 'permission denied', 'ni la dueña borra la evidencia de envío');
SELECT t.fails($$UPDATE public.publish_job SET status = 'error'$$, 'permission denied', 'no se habilita reenvío desde el navegador');
SELECT t.fails($$SELECT public.resolve_meta_publish(t.id('A'),t.id('c1'),t.id('a1'),t.id('job'),'remote','123')$$,
    'permission denied', 'solo service_role registra respuestas de Meta');
SELECT t.as_m('b1');
SELECT t.eq('la otra agencia no ve los envíos', (SELECT count(*) FROM public.publish_job), 0);
ROLLBACK;
