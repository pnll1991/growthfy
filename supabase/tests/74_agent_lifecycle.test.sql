-- Equipo y Tareas, de punta a punta con la ruta MCP real y las políticas de dos agencias.
BEGIN;
\ir _setup.sql

SELECT t.set_id('role_sur', (SELECT id FROM public.role WHERE tenant_id = t.id('B') AND preset = 'SPECIALIST'));
CREATE TABLE t.tokens (agency text PRIMARY KEY, token text NOT NULL);
GRANT INSERT ON t.tokens TO authenticated;
GRANT SELECT ON t.tokens TO anon;
CREATE FUNCTION t.agent_call(p_agency text, tool text, args jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
    SELECT public.assistant_call((SELECT token FROM t.tokens WHERE agency = p_agency), tool,
        args || jsonb_build_object('task_id', t.id('work')))
$$;
GRANT EXECUTE ON FUNCTION t.agent_call(text, text, jsonb) TO anon;

-- Cada agente usa su token propio. Los dos empiezan con rol especialista.
SELECT t.as_m('a1');
SELECT t.set_id('north', (public.create_ai_agent('Redactor Norte', t.id('a2'), t.id('role_SPECIALIST')) ->> 'id')::uuid);
INSERT INTO t.tokens VALUES ('A', public.create_ai_agent_token(t.id('north')) ->> 'token');
SELECT t.as_m('b1');
SELECT t.set_id('south', (public.create_ai_agent('Redactor Sur', t.id('b1'), t.id('role_sur')) ->> 'id')::uuid);
INSERT INTO t.tokens VALUES ('B', public.create_ai_agent_token(t.id('south')) ->> 'token');

SELECT t.as_m('a2');
INSERT INTO public.task (id, project_id, title, description)
VALUES (t.set_id('work', gen_random_uuid()), t.id('p1'), 'Texto de portada', 'Describir el servicio en una línea.');
SELECT t.eq('antes de asignar no hay ejecuciones', (SELECT count(*) FROM public.task_ai_run WHERE task_id = t.id('work')), 0);
UPDATE public.task SET assigned_to = t.id('north') WHERE id = t.id('work');
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
SELECT t.set_id('first', (SELECT id FROM public.task_ai_run WHERE task_id = t.id('work')));
SELECT t.ok((SELECT tenant_id = t.id('A') AND agent_id = t.id('north') AND requested_by = t.id('a2')
    AND status = 'queued' AND started_at IS NULL AND finished_at IS NULL FROM public.task_ai_run WHERE id = t.id('first')),
    'asignar crea un único registro en cola con agente y solicitante');
SELECT t.as_postgres();
SELECT t.eq('la solicitud se encola para el agente asignado', (SELECT count(*) FROM private.webhook_event
    WHERE tenant_id = t.id('A') AND agent_id = t.id('north') AND event_type = 'task.ai_requested'
      AND payload->>'entity_id' = t.id('work')::text), 1);

SELECT t.as_anon();
SELECT t.eq('el agente recibe el brief por assistant_call', t.agent_call('A', 'get_task') #>> '{data,task,description_text}',
    'Describir el servicio en una línea.');
SELECT t.eq('al iniciar retoma el registro de la asignación', t.agent_call('A', 'update_task', '{"status":"in_progress"}') #>> '{data,ai,id}', t.id('first')::text);
SELECT t.as_m('a2');
SELECT t.ok((SELECT status = 'working' AND started_at IS NOT NULL AND finished_at IS NULL
    FROM public.task_ai_run WHERE id = t.id('first')), 'la primera ejecución está persistida y en curso');
SELECT t.as_anon();
SELECT t.eq('el agente entrega para revisión', t.agent_call('A', 'update_task', '{"status":"review","note":"Primera entrega"}') #>> '{data,task,status}', 'review');
SELECT t.eq('el agente no puede aprobar su propio trabajo', t.agent_call('A', 'update_task', '{"status":"done"}') #>> '{error,code}', 'forbidden');
SELECT t.as_m('a2');
SELECT t.ok((SELECT status = 'done' AND note = 'Primera entrega' AND finished_at >= started_at
    FROM public.task_ai_run WHERE id = t.id('first')), 'pasar a revisión finaliza el tramo de trabajo');
CREATE TEMP TABLE first_review AS SELECT review_version FROM public.task WHERE id = t.id('work') AND status = 'review';
SELECT t.eq('el responsable recibe la revisión', (SELECT count(*) FROM public.current_alerts() a
    WHERE a ->> 'rule' = 'task_ai_review' AND a ->> 'detail' = 'Primera entrega'), 1);

-- Otra agencia con gestión de equipo y un agente propio, incluso si conoce los ids y la versión actual.
SELECT t.as_m('b1');
SELECT t.eq('la otra agencia solo ve su propio agente', (SELECT array_agg((a->>'id')::uuid) FROM jsonb_array_elements(public.list_ai_agents()) a), ARRAY[t.id('south')]);
SELECT t.eq('la otra agencia no ve la tarea', (SELECT count(*) FROM public.task WHERE id = t.id('work')), 0);
SELECT t.eq('la otra agencia no ve la ejecución', (SELECT count(*) FROM public.task_ai_run WHERE id = t.id('first')), 0);
WITH changed AS (UPDATE public.task SET status = 'done' WHERE id = t.id('work') RETURNING id)
SELECT t.eq('la otra agencia no puede aprobarla', (SELECT count(*) FROM changed), 0);
SELECT t.fails($$SELECT public.request_task_changes(t.id('work'), (SELECT review_version FROM first_review), 'Ajeno', 8)$$,
    'revisión cambió', 'la otra agencia no puede devolverla');
SELECT t.fails($$SELECT public.revoke_ai_agent_tokens(t.id('north'))$$, 'No existe ese agente', 'la otra agencia no puede revocar el acceso');
SELECT t.as_anon();
SELECT t.eq('el agente de Sur no puede leer la tarea', t.agent_call('B', 'get_task') #>> '{error,code}', 'not_found');
SELECT t.eq('el agente de Sur no puede modificar la tarea', t.agent_call('B', 'update_task', '{"status":"pending"}') #>> '{error,code}', 'not_found');

SELECT t.as_m('a2');
SELECT t.eq('pedir cambios al agente vuelve a pendiente', (public.request_task_changes(t.id('work'),
    (SELECT review_version FROM first_review), 'Agregar los horarios', 8)).status, 'pending');
SELECT t.ok((SELECT review_version > (SELECT review_version FROM first_review) AND position = 8 AND assigned_to = t.id('north')
    FROM public.task WHERE id = t.id('work')), 'avanza la versión y se conserva la asignación');
SELECT t.eq('el pedido incluye autor, texto y mención', (SELECT count(*) FROM public.task_comment WHERE task_id = t.id('work')
    AND body = '@Redactor Norte Agregar los horarios' AND mentions = ARRAY[t.id('north')] AND author_id = t.id('a2')), 1);
SELECT t.eq('sin trabajo inventado mientras se espera al agente', (SELECT count(*) FROM public.task_ai_run WHERE task_id = t.id('work')), 1);
SELECT t.as_postgres();
SELECT t.eq('el agente recibe un único aviso con el mensaje', (SELECT count(*) FROM private.webhook_event
    WHERE event_type = 'task.ai_message' AND agent_id = t.id('north') AND tenant_id = t.id('A')
      AND payload #>> '{detail,message}' = '@Redactor Norte Agregar los horarios'), 1);
SELECT t.as_m('b1');
SELECT t.eq('la otra agencia tampoco ve las instrucciones', (SELECT count(*) FROM public.task_comment WHERE task_id = t.id('work')), 0);

SELECT t.as_anon();
SELECT t.eq('el agente puede leer el pedido', t.agent_call('A', 'get_task') #>> '{data,comments,0,body_text}', '@Redactor Norte Agregar los horarios');
SELECT t.eq('segunda ejecución real al retomar', t.agent_call('A', 'update_task', '{"status":"in_progress"}') #>> '{data,ai,status}', 'working');
SELECT t.eq('segunda entrega', t.agent_call('A', 'update_task', '{"status":"review","note":"Con horarios"}') #>> '{data,task,status}', 'review');
SELECT t.as_m('a1');
SELECT public.update_ai_agent(t.id('north'), p_role => t.id('role_ACCOUNT'));
SELECT t.as_anon();
SELECT t.eq('el contrato de update_task rechaza approved incluso con gestión de tareas',
    t.agent_call('A', 'update_task', '{"status":"approved"}') #>> '{error,code}', 'invalid_args');
SELECT t.eq('incluso con gestión de tareas el agente no puede cerrar la revisión',
    t.agent_call('A', 'update_task', '{"status":"done"}') #>> '{error,code}', 'forbidden');
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.request_task_changes(t.id('work'), (SELECT review_version FROM first_review), 'Repetido', 9)$$,
    'revisión cambió', 'un pedido atrasado no afecta la revisión siguiente');
SELECT t.eq('no se duplica el comentario', (SELECT count(*) FROM public.task_comment WHERE task_id = t.id('work')), 1);
SELECT t.eq('dos ejecuciones cerradas con sus propias notas', (SELECT string_agg(note, '/' ORDER BY requested_at) FROM public.task_ai_run
    WHERE task_id = t.id('work') AND agent_id = t.id('north') AND status = 'done' AND finished_at >= started_at), 'Primera entrega/Con horarios');
-- La acción Aprobar de Revisión lleva a Terminada, igual que approveTask en la aplicación.
UPDATE public.task SET status = 'done', done_at = now() WHERE id = t.id('work') AND status = 'review';
SELECT t.ok((SELECT status = 'done' AND done_at IS NOT NULL FROM public.task WHERE id = t.id('work')), 'aprobada por el responsable');
SELECT t.eq('desaparece la alerta de revisión', (SELECT count(*) FROM public.current_alerts() a WHERE a ->> 'rule' = 'task_ai_review'), 0);
SELECT t.eq('el dueño revoca el acceso', public.revoke_ai_agent_tokens(t.id('north')), 1);
SELECT t.eq('revocar otra vez no cambia nada', public.revoke_ai_agent_tokens(t.id('north')), 0);
SELECT t.as_anon();
SELECT t.eq('tras revocar no hay lectura', t.agent_call('A', 'get_task') #>> '{error,code}', 'invalid_token');
SELECT t.eq('tras revocar no hay escritura', t.agent_call('A', 'update_task', '{"status":"in_progress"}') #>> '{error,code}', 'invalid_token');
SELECT t.as_m('a2');
SELECT t.eq('el historial queda en dos ejecuciones', (SELECT count(*) FROM public.task_ai_run WHERE task_id = t.id('work')), 2);
SELECT t.eq('la tarea sigue terminada', (SELECT status FROM public.task WHERE id = t.id('work')), 'done');
ROLLBACK;
