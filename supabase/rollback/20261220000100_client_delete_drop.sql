-- Vuelta atrás de 20261220000100_client_delete.sql: archivar y borrar clientes vuelve a pedir solo clientes:manage, con DELETE directo
-- (lo frena la FK si hay proyectos, facturas o gastos); se quitan delete_client y client_delete_preview. Se puede repetir.
BEGIN;
DO $rb$ BEGIN
    IF to_regclass('public.client') IS NULL THEN RETURN; END IF;
    DROP FUNCTION IF EXISTS public.delete_client(uuid, text);
    DROP FUNCTION IF EXISTS public.client_delete_preview(uuid);
    DROP FUNCTION IF EXISTS private.client_delete_impact(uuid, uuid);
    DROP FUNCTION IF EXISTS private.require_client_admin(text);
    EXECUTE $f$
CREATE OR REPLACE FUNCTION private.client_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.is_internal AND EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = OLD.tenant_id) THEN RAISE EXCEPTION 'El cliente interno de la agencia no se puede eliminar.' USING ERRCODE = '23514'; END IF;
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
    RETURN NEW;
END $$;
$f$;
    IF to_regprocedure('public.undo_import(uuid)') IS NOT NULL THEN
        EXECUTE $f$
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
        EXECUTE format('DELETE FROM public.%I WHERE id = ANY ($1)', e) USING v_ids;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        IF v_n <> cardinality(v_ids) THEN
            RAISE EXCEPTION 'No tenés permiso para deshacer toda esta importación (%).', CASE e WHEN 'time_entry' THEN 'horas' WHEN 'project' THEN 'proyectos' WHEN 'contact' THEN 'contactos' ELSE 'clientes' END
                USING ERRCODE = '42501';
        END IF;
        v_out := v_out || jsonb_build_object(e, v_n);
    END LOOP;

    PERFORM private.import_close(v_b.id);
    RETURN jsonb_build_object('deleted', coalesce((SELECT jsonb_object_agg(k, v) FROM jsonb_each(v_out) x(k, v) WHERE (v #>> '{}')::int > 0), '{}'::jsonb));
END $$;
$f$;
    END IF;
END $rb$;
NOTIFY pgrst, 'reload schema';
COMMIT;
