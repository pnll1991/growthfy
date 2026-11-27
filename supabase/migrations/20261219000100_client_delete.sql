-- Growthfy · Archivar y eliminar clientes con reglas en la base (docs/DATA-MODEL.md → «Archivar y eliminar clientes»).
-- Hasta ahora archivar y borrar un cliente pedía solo clientes:manage (también el rol Account manager), el borrado era un DELETE directo que
-- se llevaba en silencio tareas, contenidos, KPIs, estrategia y links del portal (ON DELETE CASCADE) y lo frenaba solo la FK de proyectos,
-- facturas y gastos.
--   * Archivar / restaurar: solo dueño o dirección = clientes:manage (RLS) + agencia:manage (private.client_guard).
--   * Borrar: solo por public.delete_client(p_id, p_confirm_name). Pide clientes:manage + agencia:manage, el nombre escrito tal cual y que el
--     cliente no tenga facturas (en cualquier estado), horas cargadas ni gastos. Si tiene, no se borra: se archiva.
--     Se borra con el cliente: contactos, accesos, onboarding, actividad, estrategia, KPIs, links del portal, contenidos (y comentarios),
--     tareas (y comentarios) y sus proyectos (con fees, entregables, planificación y tareas). Las oportunidades, propuestas y cuentas de
--     conexiones quedan, sin cliente (ON DELETE SET NULL, como ya estaba).
--   * public.client_delete_preview(p_id): los mismos conteos, para mostrarlos antes de confirmar.
--   * Un DELETE directo sobre client desde la API falla siempre (42501). undo_import sigue pudiendo borrar los clientes que creó.
--   * El MCP no cambia: no tiene herramientas para archivar ni borrar clientes (update_client no toca archived_at).
-- Vuelta atrás: rollback/20261219000100_client_delete_drop.sql.

BEGIN;

CREATE OR REPLACE FUNCTION private.client_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.is_internal AND EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = OLD.tenant_id) THEN RAISE EXCEPTION 'El cliente interno de la agencia no se puede eliminar.' USING ERRCODE = '23514'; END IF;
        -- Borrar un cliente pasa siempre por public.delete_client (permiso, confirmación con el nombre y dependencias); nunca directo desde la API.
        IF private.client_write() THEN
            RAISE EXCEPTION 'Los clientes se eliminan desde su ficha, con confirmación (delete_client). Si tiene facturas, horas o gastos, archivalo.' USING ERRCODE = '42501';
        END IF;
        RETURN OLD;
    END IF;
    NEW.name := btrim(NEW.name);
    NEW.cuit := nullif(regexp_replace(coalesce(NEW.cuit, ''), '\D', '', 'g'), '');
    IF NEW.cuit IS NOT NULL AND NOT private.valid_cuit(NEW.cuit) THEN
        RAISE EXCEPTION 'El CUIT no es válido: revisá los 11 dígitos.' USING ERRCODE = '22023';
    END IF;
    IF NEW.status = 'churned' AND NEW.churned_on IS NULL THEN
        RAISE EXCEPTION 'Para dar de baja un cliente indicá la fecha de baja.' USING ERRCODE = '23514';
    END IF;
    IF private.client_write() THEN
        IF (TG_OP = 'INSERT' AND NEW.is_internal) OR (TG_OP = 'UPDATE' AND NEW.is_internal IS DISTINCT FROM OLD.is_internal) THEN
            RAISE EXCEPTION 'El cliente interno lo crea la agencia; no se puede marcar ni desmarcar.' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF NEW.is_internal AND (NEW.status = 'churned' OR NEW.archived_at IS NOT NULL) THEN
        RAISE EXCEPTION 'El cliente interno de la agencia no se puede dar de baja ni archivar.' USING ERRCODE = '23514';
    END IF;
    -- Archivar y restaurar: solo dueño o dirección (agencia:manage), además del clientes:manage que ya pide la RLS.
    IF TG_OP = 'UPDATE' AND NEW.archived_at IS DISTINCT FROM OLD.archived_at AND private.client_write() AND NOT private.has_perm('agencia:manage') THEN
        RAISE EXCEPTION 'Solo la dirección de la agencia puede archivar o restaurar clientes.' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' AND NEW.archived_at IS NOT NULL AND private.client_write() AND NOT private.has_perm('agencia:manage') THEN
        RAISE EXCEPTION 'Solo la dirección de la agencia puede archivar o restaurar clientes.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;

-- Qué pasa si se borra el cliente: lo que lo impide (blockers), lo que se borra con él (deletes) y lo que queda sin cliente (unlinks).
-- Cuenta todas las filas de la agencia aunque quien llama no vea ese módulo (por eso es interna y la llaman dos RPC que validan el permiso).
CREATE FUNCTION private.client_delete_impact(p_tenant uuid, p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_c public.client; v_proj uuid[]; v_inv int; v_te int; v_exp int;
BEGIN
    SELECT * INTO v_c FROM public.client WHERE id = p_id AND tenant_id = p_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'El cliente no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_c.is_internal THEN RAISE EXCEPTION 'El cliente interno de la agencia no se puede eliminar.' USING ERRCODE = '23514'; END IF;
    SELECT coalesce(array_agg(p.id), '{}') INTO v_proj FROM public.project p WHERE p.client_id = p_id;
    SELECT count(*) INTO v_inv FROM public.invoice i
     WHERE i.tenant_id = p_tenant AND (i.client_id = p_id OR EXISTS (SELECT 1 FROM public.invoice_line l WHERE l.invoice_id = i.id AND l.project_id = ANY (v_proj)));
    SELECT count(*) INTO v_te FROM public.time_entry te WHERE te.project_id = ANY (v_proj);
    SELECT count(*) INTO v_exp FROM public.expense e WHERE e.tenant_id = p_tenant AND (e.client_id = p_id OR e.project_id = ANY (v_proj));
    RETURN jsonb_build_object(
        'client', jsonb_build_object('id', v_c.id, 'name', v_c.name, 'archived', v_c.archived_at IS NOT NULL),
        'can_delete', v_inv = 0 AND v_te = 0 AND v_exp = 0,
        'blockers', jsonb_build_object('invoices', v_inv, 'time_entries', v_te, 'expenses', v_exp),
        'deletes', jsonb_build_object(
            'projects', cardinality(v_proj),
            'tasks', (SELECT count(*) FROM public.task x WHERE x.client_id = p_id OR x.project_id = ANY (v_proj)),
            'content_items', (SELECT count(*) FROM public.content_item x WHERE x.client_id = p_id),
            'contacts', (SELECT count(*) FROM public.contact x WHERE x.client_id = p_id),
            'accesses', (SELECT count(*) FROM public.client_access x WHERE x.client_id = p_id),
            'onboarding_items', (SELECT count(*) FROM public.onboarding_item x WHERE x.client_id = p_id),
            'activities', (SELECT count(*) FROM public.activity x WHERE x.client_id = p_id),
            'kpi_snapshots', (SELECT count(*) FROM public.kpi_snapshot x WHERE x.client_id = p_id),
            'share_links', (SELECT count(*) FROM public.share_link x WHERE x.client_id = p_id),
            'strategy', (SELECT count(*) FROM public.client_strategy x WHERE x.client_id = p_id)),
        'unlinks', jsonb_build_object(
            'deals', (SELECT count(*) FROM public.deal x WHERE x.client_id = p_id),
            'proposals', (SELECT count(*) FROM public.proposal x WHERE x.client_id = p_id)));
END $$;

-- ¿Quién llama es dueño o dirección para los clientes? (clientes:manage + agencia:manage). Devuelve la agencia.
CREATE FUNCTION private.require_client_admin(p_msg text) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require();
BEGIN
    IF NOT (private.has_perm('clientes:manage') AND private.has_perm('agencia:manage')) THEN RAISE EXCEPTION '%', p_msg USING ERRCODE = '42501'; END IF;
    RETURN v_tenant;
END $$;

CREATE FUNCTION public.client_delete_preview(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    RETURN private.client_delete_impact(private.require_client_admin('Solo la dirección de la agencia puede eliminar clientes.'), p_id);
END $$;

-- Borra el cliente y lo que depende de él, todo o nada. p_confirm_name: el nombre del cliente escrito por la persona (sin distinguir mayúsculas).
CREATE FUNCTION public.delete_client(p_id uuid, p_confirm_name text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require_client_admin('Solo la dirección de la agencia puede eliminar clientes.');
    v_c public.client; v_imp jsonb; v_b jsonb; v_why text[] := '{}';
BEGIN
    SELECT * INTO v_c FROM public.client WHERE id = p_id AND tenant_id = v_tenant FOR UPDATE;
    v_imp := private.client_delete_impact(v_tenant, p_id);   -- también valida que exista y que no sea el interno
    IF lower(btrim(coalesce(p_confirm_name, ''))) <> lower(btrim(v_c.name)) THEN
        RAISE EXCEPTION 'Para eliminarlo, escribí el nombre del cliente tal cual: «%».', v_c.name USING ERRCODE = '22023';
    END IF;
    v_b := v_imp -> 'blockers';
    IF NOT (v_imp ->> 'can_delete')::boolean THEN
        IF (v_b ->> 'invoices')::int > 0 THEN v_why := v_why || CASE (v_b ->> 'invoices')::int WHEN 1 THEN '1 factura' ELSE (v_b ->> 'invoices') || ' facturas' END; END IF;
        IF (v_b ->> 'time_entries')::int > 0 THEN v_why := v_why || CASE (v_b ->> 'time_entries')::int WHEN 1 THEN '1 carga de horas' ELSE (v_b ->> 'time_entries') || ' cargas de horas' END; END IF;
        IF (v_b ->> 'expenses')::int > 0 THEN v_why := v_why || CASE (v_b ->> 'expenses')::int WHEN 1 THEN '1 gasto' ELSE (v_b ->> 'expenses') || ' gastos' END; END IF;
        RAISE EXCEPTION 'No se puede eliminar a «%»: tiene %. Archivalo para sacarlo de las listas sin perder ese historial.', v_c.name, array_to_string(v_why, ', ')
            USING ERRCODE = '23503';
    END IF;
    DELETE FROM public.project WHERE client_id = p_id;   -- se lleva fees, entregables, planificación y tareas del proyecto
    DELETE FROM public.client WHERE id = p_id;           -- se lleva contactos, accesos, onboarding, actividad, estrategia, KPIs, links, contenidos y tareas
    RETURN v_imp || jsonb_build_object('deleted', true);
END $$;

-- undo_import (INVOKER) sigue borrando los clientes que creó el lote: marca ese borrado como RPC para que client_guard lo deje pasar.
CREATE OR REPLACE FUNCTION public.undo_import(p_batch uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_b public.import_batch := private.import_undoable(p_batch);
    v_why text; v_ids uuid[]; v_n int; v_out jsonb := '{}'::jsonb; e text;
BEGIN
    v_why := private.import_blocker(v_b.id);
    IF v_why IS NOT NULL THEN RAISE EXCEPTION 'No se puede deshacer: %', v_why USING ERRCODE = '23514'; END IF;

    -- cobros importados → las facturas vuelven a borrador (solo las históricas: sin número interno) → se borran
    v_ids := private.import_ids(v_b.id, 'payment');
    DELETE FROM public.payment WHERE id = ANY (v_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> cardinality(v_ids) THEN RAISE EXCEPTION 'No tenés permiso para deshacer toda esta importación (cobros).' USING ERRCODE = '42501'; END IF;
    v_out := v_out || jsonb_build_object('payment', v_n);

    v_ids := private.import_ids(v_b.id, 'invoice');
    PERFORM private.rpc(true);
    UPDATE public.invoice SET status = 'draft' WHERE id = ANY (v_ids) AND number IS NULL AND external_number IS NOT NULL AND status IN ('issued', 'paid');
    PERFORM private.rpc(false);
    DELETE FROM public.invoice WHERE id = ANY (v_ids) AND status = 'draft';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n <> cardinality(v_ids) THEN RAISE EXCEPTION 'No tenés permiso para deshacer toda esta importación (facturas).' USING ERRCODE = '42501'; END IF;
    v_out := v_out || jsonb_build_object('invoice', v_n);

    FOREACH e IN ARRAY ARRAY['time_entry', 'project', 'contact', 'client'] LOOP
        v_ids := private.import_ids(v_b.id, e);
        IF e = 'client' THEN PERFORM private.rpc(true); END IF;   -- client_guard no deja borrar clientes directo desde la API; la RLS sigue valiendo
        EXECUTE format('DELETE FROM public.%I WHERE id = ANY ($1)', e) USING v_ids;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        IF e = 'client' THEN PERFORM private.rpc(false); END IF;
        IF v_n <> cardinality(v_ids) THEN
            RAISE EXCEPTION 'No tenés permiso para deshacer toda esta importación (%).', CASE e WHEN 'time_entry' THEN 'horas' WHEN 'project' THEN 'proyectos' WHEN 'contact' THEN 'contactos' ELSE 'clientes' END
                USING ERRCODE = '42501';
        END IF;
        v_out := v_out || jsonb_build_object(e, v_n);
    END LOOP;

    PERFORM private.import_close(v_b.id);
    RETURN jsonb_build_object('deleted', coalesce((SELECT jsonb_object_agg(k, v) FROM jsonb_each(v_out) x(k, v) WHERE (v #>> '{}')::int > 0), '{}'::jsonb));
END $$;

REVOKE ALL ON FUNCTION private.client_delete_impact(uuid, uuid), private.require_client_admin(text), public.client_delete_preview(uuid), public.delete_client(uuid, text) FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION private.client_delete_impact(uuid, uuid), private.require_client_admin(text), public.client_delete_preview(uuid), public.delete_client(uuid, text) FROM anon';
    END IF;
END $$;
GRANT EXECUTE ON FUNCTION private.require_client_admin(text), public.client_delete_preview(uuid), public.delete_client(uuid, text) TO authenticated;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION private.client_delete_impact(uuid, uuid), private.require_client_admin(text), public.client_delete_preview(uuid), public.delete_client(uuid, text) TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
