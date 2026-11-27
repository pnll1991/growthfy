-- Editar proyectos (pedido: «no puedo editar los proyectos»). La base deja editar al dueño y a quien tiene proyectos:manage, también un proyecto
-- sin fee como los que crea el MCP (create_project: fee opcional, nombre de hasta 160), con la misma forma de UPDATE que manda la app por
-- PostgREST (columnas en SET desde el cuerpo JSON, filtro por tenant_id e id y RETURNING de las columnas de PROJECT_COLS, sin los montos).
-- Quien no tiene proyectos:manage no edita, y nadie lee fee_cents en el RETURNING. El arreglo está en js/modules/projects.js (validateProject
-- con feeOptional); esta suite deja fijado que la base no era la causa. Hoy = 2026-11-12.
BEGIN;
\ir _setup.sql

-- Un mensual y un puntual sin fee, como los crea assistant.t_create_project sin fee_cents (nombre de 150 caracteres).
SELECT t.as_m('a1');
INSERT INTO public.project (id, client_id, name, kind, currency, fee_cents, pricing, hours_budget_minutes, start_on, owner_id)
VALUES (t.set_id('pm', gen_random_uuid()), t.id('c1'), repeat('R', 150), 'retainer', 'ARS', 0, 'fixed', 1200, '2026-10-01', t.id('a1')),
       (t.set_id('po', gen_random_uuid()), t.id('c1'), 'Landing del MCP', 'one_off', 'ARS', 0, 'fixed', NULL, '2026-11-01', NULL);
SELECT t.eq('el mensual sin fee tiene su primer fee en 0', t.sval($$SELECT fee_cents FROM public.project_fee WHERE project_id = '$$ || t.id('pm') || $$'$$), '0');

SELECT t.as_postgres();
-- La app (realApi.update): UPDATE … SET desde el cuerpo JSON … WHERE tenant_id AND id RETURNING PROJECT_COLS. El mensual no manda el fee.
CREATE FUNCTION t.app_update(p_id uuid, p_body jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text; v_set text;
BEGIN
    -- Como PostgREST: SET solo de las claves del cuerpo, cada una desde el JSON (sin leer la columna de la tabla).
    SELECT string_agg(format('%I = b.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_body) k;
    EXECUTE format($q$
        WITH src AS (
            UPDATE public.project SET %s
              FROM (SELECT * FROM jsonb_to_record($1) AS x(name text, owner_id uuid, start_on date, end_on date, hours_budget_minutes int, currency text, fee_cents bigint)) b
             WHERE project.tenant_id = private.current_tenant() AND project.id = $2
            RETURNING project.id, project.name, project.status, project.owner_id, project.start_on, project.end_on, project.hours_budget_minutes, project.archived_at)
        SELECT name || '|' || coalesce(owner_id::text, '-') || '|' || start_on || '|' || coalesce(end_on::text, '-') || '|' || coalesce(hours_budget_minutes::text, '-') FROM src$q$, v_set)
      INTO r USING p_body, p_id;
    RETURN r;
END $$;
GRANT EXECUTE ON FUNCTION t.app_update(uuid, jsonb) TO authenticated;

SELECT t.as_m('a1');   -- dueño (rol OWNER, «*»)
SELECT t.ok(private.has_perm('proyectos:manage') AND private.has_perm('proyectos:fees'), 'el dueño tiene proyectos:manage y proyectos:fees');
SELECT t.eq('dueño: edita el mensual sin fee (nombre de 160, responsable, fechas, horas)',
    t.app_update(t.id('pm'), jsonb_build_object('name', repeat('M', 160), 'owner_id', t.id('a2'), 'start_on', '2026-10-01', 'end_on', '2027-09-30', 'hours_budget_minutes', 1500)),
    repeat('M', 160) || '|' || t.id('a2') || '|2026-10-01|2027-09-30|1500');
SELECT t.eq('dueño: edita el puntual sin precio y lo deja sin precio',
    t.app_update(t.id('po'), jsonb_build_object('name', 'Landing (editada)', 'owner_id', t.id('a1'), 'start_on', '2026-11-02', 'end_on', '2026-12-15', 'fee_cents', 0)),
    'Landing (editada)|' || t.id('a1') || '|2026-11-02|2026-12-15|-');
SELECT t.eq('dueño: le pone precio después', t.app_update(t.id('po'), jsonb_build_object('name', 'Landing (editada)', 'start_on', '2026-11-02', 'fee_cents', 50000000)) IS NOT NULL, true);
SELECT t.eq('el precio quedó', t.sval($$SELECT fee_cents FROM public.project WHERE id = '$$ || t.id('po') || $$'$$), '50000000');
UPDATE public.project SET status = 'paused' WHERE id = t.id('pm');
SELECT t.eq('dueño: pausa el mensual sin fee', t.val($$SELECT status FROM public.project WHERE id = '$$ || t.id('pm') || $$'$$), 'paused');
SELECT t.fails($$SELECT t.app_update('$$ || t.id('pm') || $$', '{"start_on": "2026-10-01", "end_on": "2026-01-01"}')$$, 'fecha de fin|project_dates_check', 'las fechas las valida la base');
SELECT t.fails($$SELECT t.app_update('$$ || t.id('pm') || $$', jsonb_build_object('name', repeat('x', 161)))$$, 'project_name_len', 'el nombre, hasta 160');
SELECT t.fails($$UPDATE public.project SET name = 'x' WHERE id = '$$ || t.id('pm') || $$' RETURNING fee_cents$$, 'permission denied', 'el RETURNING no puede pedir fee_cents (la app pide PROJECT_COLS)');

SELECT t.as_m('a2');   -- account manager: proyectos:*
SELECT t.ok(t.app_update(t.id('pm'), jsonb_build_object('name', 'Mensual del MCP', 'owner_id', t.id('a2'))) = 'Mensual del MCP|' || t.id('a2') || '|2026-10-01|2027-09-30|1500', 'account (proyectos:manage) también edita');

SELECT t.as_m('a3');   -- especialista: proyectos:view y fees, sin manage
SELECT t.eq('especialista: no edita (0 filas)', t.app_update(t.id('pm'), jsonb_build_object('name', 'No')), NULL);
SELECT t.as_m('a5');   -- solo lectura
SELECT t.eq('solo lectura: no edita', t.app_update(t.id('po'), jsonb_build_object('name', 'No')), NULL);
SELECT t.as_postgres();
SELECT t.eq('quedó lo del account', t.val($$SELECT name FROM public.project WHERE id = '$$ || t.id('pm') || $$'$$), 'Mensual del MCP');

ROLLBACK;
