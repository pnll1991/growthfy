-- Growthfy · entregables en el asistente con IA (docs/DATA-MODEL.md → «Entregables»): tres herramientas nuevas del servidor MCP.
--   * list_deliverables     (lectura, proyectos:view)   avance de entregables por proyecto: pactado, entregado, ritmo y detalle.
--   * set_deliverable_done  (escritura, proyectos:view) marca lo entregado de un entregable en un mes (la base exige proyectos:manage o ser
--                                                       la persona responsable del proyecto, igual que en la app).
--   * create_deliverable    (escritura, proyectos:manage) suma un entregable pactado a un proyecto.
-- Los catálogos anteriores quedan como catalog_read_base / catalog_write_base; los nuevos les suman estas herramientas al final.
-- Vuelta atrás: rollback/20261129000100_assistant_deliverables_drop.sql.

BEGIN;

ALTER FUNCTION assistant.catalog_read() RENAME TO catalog_read_base;
ALTER FUNCTION assistant.catalog_write() RENAME TO catalog_write_base;

CREATE FUNCTION assistant.catalog_read() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
SELECT assistant.catalog_read_base() || $json$[
 {"name":"list_deliverables","title":"Entregables de los proyectos","description":"Usala para saber cómo viene cada proyecto con lo que se le prometió al cliente: cuánto se pactó, cuánto se entregó y si va atrasado (`pace`: behind = atrasado, ok = al día, done = completo). En un proyecto mensual cuenta lo entregado en el mes; en uno puntual, lo entregado hasta ese mes contra el total. Solo trae proyectos activos que tienen entregables; los atrasados van primero. Es la medida del proyecto cuando la agencia no carga horas.",
  "input_schema":{"type":"object","properties":{"client":{"type":"string","maxLength":120,"description":"Id o nombre del cliente (opcional)."},"project":{"type":"string","maxLength":120,"description":"Id o nombre del proyecto (opcional)."},"month":{"type":"string","pattern":"^\\d{4}-(0[1-9]|1[0-2])$","description":"Mes AAAA-MM; por defecto el actual."},"only_behind":{"type":"boolean","description":"Solo los atrasados."},"limit":{"type":"integer","minimum":1,"maximum":50}},"additionalProperties":false},
  "read_only":true,"requires":["proyectos:view"]}
]$json$::jsonb
$$;

CREATE FUNCTION assistant.catalog_write() RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
SELECT assistant.catalog_write_base() || $json$[
 {"name":"set_deliverable_done","title":"Marcar entregables entregados","description":"Usala para anotar cuántas unidades de un entregable se entregaron en un mes. `done` es el TOTAL del mes (reemplaza lo anterior, no suma): si había 3 y entregaron 2 más, mandá 5. Con 0 se borra lo marcado. Buscá antes el entregable con list_deliverables. Solo puede hacerlo quien gestiona proyectos o la persona responsable del proyecto.",
  "input_schema":{"type":"object","properties":{"project":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del proyecto."},"deliverable":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del entregable."},"done":{"type":"integer","minimum":0,"maximum":99999,"description":"Total entregado en el mes."},"month":{"type":"string","pattern":"^\\d{4}-(0[1-9]|1[0-2])$","description":"Mes AAAA-MM; por defecto el actual."}},"required":["project","deliverable","done"],"additionalProperties":false},
  "read_only":false,"requires":["proyectos:view"]},
 {"name":"create_deliverable","title":"Sumar un entregable","description":"Usala para agregar a un proyecto algo que se le pactó al cliente (por ejemplo «Posteos para redes», 12). En un proyecto mensual la cantidad es por mes; en uno puntual, el total del proyecto.",
  "input_schema":{"type":"object","properties":{"project":{"type":"string","minLength":1,"maxLength":120,"description":"Id o nombre del proyecto."},"name":{"type":"string","minLength":1,"maxLength":120,"description":"Qué se entrega."},"quantity":{"type":"integer","minimum":1,"maximum":9999,"description":"Cantidad pactada (por mes en un mensual, total en un puntual)."}},"required":["project","name","quantity"],"additionalProperties":false},
  "read_only":false,"requires":["proyectos:manage"]}
]$json$::jsonb
$$;

-- Corre como la persona (el RLS decide qué proyectos ve); el avance sale de la misma función que usan las alertas.
CREATE FUNCTION assistant.t_list_deliverables(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_month date := assistant.arg_month(a); v_today date := assistant.today(); v_cid uuid; v_pid uuid; v_rows jsonb;
BEGIN
    IF NOT private.has_perm('proyectos:view') THEN PERFORM assistant.forbid('ver los proyectos'); END IF;
    IF nullif(btrim(a ->> 'client'), '') IS NOT NULL THEN v_cid := assistant.resolve_client(a ->> 'client'); END IF;
    IF nullif(btrim(a ->> 'project'), '') IS NOT NULL THEN v_pid := assistant.resolve_project(a ->> 'project', v_cid); END IF;
    SELECT coalesce(jsonb_agg(z.j ORDER BY z.rk, z.pct, z.pname), '[]'::jsonb) INTO v_rows FROM (
        SELECT jsonb_build_object('project_id', p.id, 'project', assistant.clip(p.name), 'client', assistant.clip(c.name), 'kind', p.kind, 'month', v_month,
                   'planned', (x.d ->> 'planned')::bigint, 'done', (x.d ->> 'done')::bigint, 'pct', round((x.d ->> 'pct')::numeric, 1),
                   'elapsed_pct', round((x.d ->> 'elapsed_pct')::numeric, 1), 'pace', x.d ->> 'pace',
                   'items', (SELECT coalesce(jsonb_agg(jsonb_build_object('deliverable_id', pd.id, 'name', assistant.clip(pd.name), 'quantity', pd.quantity,
                                 'done', (SELECT coalesce(sum(l.done), 0) FROM public.deliverable_log l
                                           WHERE l.deliverable_id = pd.id AND CASE WHEN p.kind = 'retainer' THEN l.period = v_month ELSE l.period <= v_month END))
                                 ORDER BY pd.position, pd.name, pd.id), '[]'::jsonb)
                               FROM public.project_deliverable pd WHERE pd.project_id = p.id)) AS j,
               CASE x.d ->> 'pace' WHEN 'behind' THEN 0 WHEN 'ok' THEN 1 ELSE 2 END AS rk, (x.d ->> 'pct')::numeric AS pct, p.name AS pname
          FROM public.project p LEFT JOIN public.client c ON c.id = p.client_id
          CROSS JOIN LATERAL (SELECT private.deliverable_progress(p, v_month, v_today) AS d) x
         WHERE p.status = 'active' AND p.archived_at IS NULL AND NOT coalesce(c.is_internal, false)
           AND (v_pid IS NULL OR p.id = v_pid) AND (v_cid IS NULL OR p.client_id = v_cid)
           AND (p.kind <> 'retainer' OR private.runs_in(p.start_on, p.end_on, v_month))
           AND (x.d ->> 'planned')::bigint > 0
           AND (NOT coalesce((a ->> 'only_behind')::boolean, false) OR x.d ->> 'pace' = 'behind')) z;
    RETURN jsonb_build_object('month', v_month, 'projects', (SELECT coalesce(jsonb_agg(e ORDER BY o), '[]'::jsonb) FROM (SELECT e, o FROM jsonb_array_elements(v_rows) WITH ORDINALITY q(e, o) ORDER BY o LIMIT assistant.arg_limit(a)) s));
END $$;

-- Entregable de un proyecto por id o nombre (exacto; si no, parte del nombre); ambiguo → AF409, ninguno → P0002.
CREATE FUNCTION assistant.resolve_deliverable(p text, p_project uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_q text := btrim(coalesce(p, '')); v_n int; v_id uuid; v_like text;
BEGIN
    IF v_q = '' THEN RAISE EXCEPTION 'Falta el entregable.' USING ERRCODE = '22023'; END IF;
    IF v_q ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT id INTO v_id FROM public.project_deliverable WHERE id = v_q::uuid AND project_id = p_project;
    ELSE
        SELECT count(*) INTO v_n FROM public.project_deliverable WHERE project_id = p_project AND lower(name) = lower(v_q);
        IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios entregables con ese nombre: usá el id (list_deliverables).' USING ERRCODE = 'AF409'; END IF;
        IF v_n = 1 THEN SELECT id INTO v_id FROM public.project_deliverable WHERE project_id = p_project AND lower(name) = lower(v_q);
        ELSE
            v_like := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
            SELECT count(*) INTO v_n FROM public.project_deliverable WHERE project_id = p_project AND name ILIKE '%' || v_like || '%' ESCAPE '\';
            IF v_n > 1 THEN RAISE EXCEPTION 'Hay varios entregables que coinciden: usá el id (list_deliverables).' USING ERRCODE = 'AF409'; END IF;
            IF v_n = 1 THEN SELECT id INTO v_id FROM public.project_deliverable WHERE project_id = p_project AND name ILIKE '%' || v_like || '%' ESCAPE '\'; END IF;
        END IF;
    END IF;
    IF v_id IS NULL THEN RAISE EXCEPTION 'No encontramos ese entregable en el proyecto. Miralos con list_deliverables.' USING ERRCODE = 'P0002'; END IF;
    RETURN v_id;
END $$;

CREATE FUNCTION assistant.t_set_deliverable_done(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_pid uuid; v_did uuid; v_month date := assistant.arg_month(a); v_done int; v_d public.project_deliverable;
BEGIN
    IF NOT private.has_perm('proyectos:view') THEN PERFORM assistant.forbid('ver los proyectos'); END IF;
    IF v_month > private.period_of(assistant.today()) THEN RAISE EXCEPTION 'No se puede marcar lo entregado en un mes futuro.' USING ERRCODE = '22023'; END IF;
    v_pid := assistant.resolve_project(a ->> 'project');
    v_did := assistant.resolve_deliverable(a ->> 'deliverable', v_pid);
    v_done := public.set_deliverable_done(v_did, v_month, (a ->> 'done')::int);   -- valida proyectos:manage o ser responsable del proyecto
    SELECT * INTO v_d FROM public.project_deliverable WHERE id = v_did;
    RETURN jsonb_build_object('updated', true, 'project_id', v_pid, 'project', assistant.clip((SELECT name FROM public.project WHERE id = v_pid)),
        'deliverable', jsonb_build_object('id', v_d.id, 'name', assistant.clip(v_d.name), 'quantity', v_d.quantity, 'done', v_done, 'month', v_month));
END $$;

CREATE FUNCTION assistant.t_create_deliverable(a jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_pid uuid; v_d public.project_deliverable;
BEGIN
    IF NOT private.has_perm('proyectos:manage') THEN PERFORM assistant.forbid('cambiar los entregables de un proyecto'); END IF;
    v_pid := assistant.resolve_project(a ->> 'project');
    INSERT INTO public.project_deliverable (project_id, name, quantity, position)
    VALUES (v_pid, btrim(a ->> 'name'), (a ->> 'quantity')::int, (SELECT count(*) FROM public.project_deliverable WHERE project_id = v_pid))
    RETURNING * INTO v_d;
    RETURN jsonb_build_object('created', true, 'project_id', v_pid, 'project', assistant.clip((SELECT name FROM public.project WHERE id = v_pid)),
        'deliverable', jsonb_build_object('id', v_d.id, 'name', assistant.clip(v_d.name), 'quantity', v_d.quantity,
            'per', (SELECT CASE WHEN kind = 'retainer' THEN 'month' ELSE 'project' END FROM public.project WHERE id = v_pid)));
END $$;

REVOKE ALL ON FUNCTION assistant.catalog_read(), assistant.catalog_write(), assistant.catalog_read_base(), assistant.catalog_write_base(), assistant.t_list_deliverables(jsonb),
    assistant.resolve_deliverable(text, uuid), assistant.t_set_deliverable_done(jsonb), assistant.t_create_deliverable(jsonb) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION assistant.catalog_read(), assistant.catalog_write(), assistant.catalog_read_base(), assistant.catalog_write_base(), assistant.t_list_deliverables(jsonb),
                 assistant.resolve_deliverable(text, uuid), assistant.t_set_deliverable_done(jsonb), assistant.t_create_deliverable(jsonb) FROM anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION assistant.catalog_read(), assistant.catalog_write(), assistant.catalog_read_base(), assistant.catalog_write_base(), assistant.t_list_deliverables(jsonb),
    assistant.resolve_deliverable(text, uuid), assistant.t_set_deliverable_done(jsonb), assistant.t_create_deliverable(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.deliverable_progress(public.project, date, date) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
