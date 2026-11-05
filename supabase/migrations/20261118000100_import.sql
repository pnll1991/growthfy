-- Growthfy · importador de datos desde planillas (clientes, proyectos, horas y facturas históricas).
--
--   * public.import_batch : un lote por importación (tipo, archivo, quién, cuántas filas de cada cosa, si se deshizo).
--   * public.import_row   : qué filas creó el lote (cliente, contacto, proyecto, hora, factura, cobro). Solo lo escriben las funciones de abajo.
--   * public.invoice.external_number : número de una factura emitida en otro sistema. Las facturas históricas NO toman número interno
--     (number queda NULL): la numeración correlativa de la agencia no cambia ni tiene huecos al importar o deshacer.
--   * import_begin / import_rows / undo_import : SECURITY INVOKER (la RLS y los disparadores de siempre aplican: importar no saltea permisos,
--     las horas toman los snapshots de tarifas, los totales salen de las líneas y lo cobrado de los cobros). Cada llamada a import_rows es atómica;
--     el navegador manda tandas y, si una falla, deshace el lote entero.
-- Vuelta atrás: rollback/20261118000100_import_drop.sql.

BEGIN;

-- ------------------------------------------------------------------------------------------------ tablas
CREATE TABLE public.import_batch (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    kind        text NOT NULL CONSTRAINT import_batch_kind_check CHECK (kind IN ('clients', 'projects', 'time', 'invoices')),
    file_name   text CONSTRAINT import_batch_file_len CHECK (file_name IS NULL OR length(file_name) <= 200),
    created_by  uuid REFERENCES public.member(id) ON DELETE SET NULL,
    counts      jsonb NOT NULL DEFAULT '{}'::jsonb,
    undone_at   timestamptz,
    undone_by   uuid REFERENCES public.member(id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX import_batch_tenant_idx ON public.import_batch (tenant_id, created_at DESC);

CREATE TABLE public.import_row (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    batch_id   uuid NOT NULL REFERENCES public.import_batch(id) ON DELETE CASCADE,
    entity     text NOT NULL CONSTRAINT import_row_entity_check CHECK (entity IN ('client', 'contact', 'project', 'time_entry', 'invoice', 'payment')),
    entity_id  uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT import_row_uniq UNIQUE (entity, entity_id)
);
CREATE INDEX import_row_batch_idx ON public.import_row (batch_id, entity);

-- Facturas históricas: número externo (único por agencia) en lugar del número interno.
ALTER TABLE public.invoice ADD COLUMN external_number text CONSTRAINT invoice_external_number_len CHECK (external_number IS NULL OR length(btrim(external_number)) BETWEEN 1 AND 40);
CREATE UNIQUE INDEX invoice_tenant_external_uniq ON public.invoice (tenant_id, lower(btrim(external_number))) WHERE external_number IS NOT NULL;
ALTER TABLE public.invoice DROP CONSTRAINT invoice_number_when_issued;
ALTER TABLE public.invoice ADD CONSTRAINT invoice_number_when_issued
    CHECK (status = 'draft' OR ((number IS NOT NULL OR external_number IS NOT NULL) AND issue_date IS NOT NULL AND fx_rate IS NOT NULL));

-- El número externo lo pone solo import_rows (desde el navegador no se escribe).
CREATE FUNCTION private.invoice_external_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF private.client_write() AND NEW.external_number IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.external_number END) THEN
        RAISE EXCEPTION 'El número externo de una factura se carga solo al importarla.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.invoice_external_guard() FROM PUBLIC;
CREATE TRIGGER b_invoice_external_guard BEFORE INSERT OR UPDATE OF external_number ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.invoice_external_guard();

CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.import_batch FOR EACH ROW EXECUTE FUNCTION private.same_tenant('created_by:member', 'undone_by:member');

-- ------------------------------------------------------------------------------------------------ ayudantes
-- ¿Puede quien llama importar este tipo? (el permiso de escritura de su módulo)
CREATE FUNCTION private.import_kind_ok(p_kind text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE p_kind
        WHEN 'clients'  THEN private.has_perm('clientes:manage')
        WHEN 'projects' THEN private.has_perm('proyectos:manage')
        WHEN 'time'     THEN private.has_perm('horas:manage_all') OR private.has_perm('horas:own')
        WHEN 'invoices' THEN private.has_perm('facturacion:manage')
        ELSE false END
$$;

-- ¿Puede ver y deshacer los lotes de otras personas de este tipo? (en horas hace falta horas:manage_all)
CREATE FUNCTION private.import_manage_ok(p_kind text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT CASE WHEN p_kind = 'time' THEN private.has_perm('horas:manage_all') ELSE private.import_kind_ok(p_kind) END
$$;

-- Abre un lote a nombre de quien llama.
CREATE FUNCTION private.import_open(p_kind text, p_file_name text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := private.current_member(); v_tenant uuid := private.current_tenant(); v_id uuid;
BEGIN
    IF v_me IS NULL OR v_tenant IS NULL THEN RAISE EXCEPTION 'Iniciá sesión en una agencia para importar.' USING ERRCODE = '42501'; END IF;
    IF p_kind IS NULL OR p_kind NOT IN ('clients', 'projects', 'time', 'invoices') THEN RAISE EXCEPTION 'Tipo de importación desconocido.' USING ERRCODE = '22023'; END IF;
    IF NOT private.import_kind_ok(p_kind) THEN
        RAISE EXCEPTION 'No tenés permiso para importar %.', CASE p_kind WHEN 'clients' THEN 'clientes' WHEN 'projects' THEN 'proyectos' WHEN 'time' THEN 'horas' ELSE 'facturas' END
            USING ERRCODE = '42501';
    END IF;
    INSERT INTO public.import_batch (tenant_id, kind, file_name, created_by)
    VALUES (v_tenant, p_kind, nullif(left(btrim(coalesce(p_file_name, '')), 200), ''), v_me) RETURNING id INTO v_id;
    RETURN v_id;
END $$;

-- El lote de quien llama, abierto (para sumarle filas). Lo bloquea: dos tandas del mismo lote no se pisan.
CREATE FUNCTION private.import_own_batch(p_batch uuid) RETURNS public.import_batch
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v public.import_batch;
BEGIN
    SELECT * INTO v FROM public.import_batch b WHERE b.id = p_batch AND b.tenant_id = private.current_tenant() FOR UPDATE;
    IF NOT FOUND OR v.created_by IS DISTINCT FROM private.current_member() THEN RAISE EXCEPTION 'La importación no existe o no es tuya.' USING ERRCODE = 'P0002'; END IF;
    IF v.undone_at IS NOT NULL THEN RAISE EXCEPTION 'Esta importación ya se deshizo.' USING ERRCODE = '23514'; END IF;
    RETURN v;
END $$;

-- Registra lo que creó el lote. Solo acepta filas de la agencia creadas en esta misma transacción (no se puede «adoptar» algo viejo para borrarlo al deshacer).
CREATE FUNCTION private.import_track(p_batch uuid, p_entity text, p_ids uuid[]) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v public.import_batch := private.import_own_batch(p_batch); v_n int; v_ok int;
BEGIN
    v_n := coalesce(cardinality(p_ids), 0);
    IF v_n = 0 THEN RETURN; END IF;
    IF p_entity NOT IN ('client', 'contact', 'project', 'time_entry', 'invoice', 'payment') THEN RAISE EXCEPTION 'Tipo de fila desconocido.' USING ERRCODE = '22023'; END IF;
    EXECUTE format('SELECT count(*)::int FROM public.%I x WHERE x.id = ANY ($1) AND x.tenant_id = $2 AND x.created_at = now()', p_entity) INTO v_ok USING p_ids, v.tenant_id;
    IF v_ok <> v_n THEN RAISE EXCEPTION 'Solo se registran filas creadas por esta importación.' USING ERRCODE = '42501'; END IF;
    INSERT INTO public.import_row (tenant_id, batch_id, entity, entity_id) SELECT v.tenant_id, v.id, p_entity, unnest(p_ids);
    UPDATE public.import_batch SET counts = jsonb_set(counts, ARRAY[p_entity], to_jsonb(coalesce((counts ->> p_entity)::int, 0) + v_n)) WHERE id = v.id;
END $$;

-- Lote que quien llama puede deshacer: el suyo, o uno del tipo que gestiona (horas: horas:manage_all). Bloqueado.
CREATE FUNCTION private.import_undoable(p_batch uuid) RETURNS public.import_batch
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v public.import_batch;
BEGIN
    SELECT * INTO v FROM public.import_batch b WHERE b.id = p_batch AND b.tenant_id = private.current_tenant() FOR UPDATE;
    IF NOT FOUND OR NOT (v.created_by = private.current_member() OR private.import_manage_ok(v.kind)) THEN
        RAISE EXCEPTION 'La importación no existe o no tenés acceso.' USING ERRCODE = 'P0002';
    END IF;
    IF v.undone_at IS NOT NULL THEN RAISE EXCEPTION 'Esta importación ya se deshizo.' USING ERRCODE = '23514'; END IF;
    RETURN v;
END $$;

-- Filas del lote que todavía existen (para comparar con lo que se pudo borrar con los permisos de quien llama).
CREATE FUNCTION private.import_ids(p_batch uuid, p_entity text) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v uuid[];
BEGIN
    IF p_entity NOT IN ('client', 'contact', 'project', 'time_entry', 'invoice', 'payment') THEN RETURN '{}'; END IF;
    EXECUTE format('SELECT coalesce(array_agg(r.entity_id), ''{}'') FROM public.import_row r JOIN public.import_batch b ON b.id = r.batch_id
                     JOIN public.%I x ON x.id = r.entity_id WHERE r.batch_id = $1 AND r.entity = $2 AND b.tenant_id = private.current_tenant()', p_entity)
        INTO v USING p_batch, p_entity;
    RETURN v;
END $$;

-- ¿Algo de lo importado ya se usó? Devuelve el motivo (para mostrar) o NULL. Mira todas las filas, aunque quien llama no las vea.
CREATE FUNCTION private.import_blocker(p_batch uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_t uuid := private.current_tenant(); r record;
    v_te uuid[]; v_inv uuid[]; v_pay uuid[]; v_proj uuid[]; v_cli uuid[]; v_con uuid[];
BEGIN
    SELECT coalesce(array_agg(x.entity_id) FILTER (WHERE x.entity = 'time_entry'), '{}'), coalesce(array_agg(x.entity_id) FILTER (WHERE x.entity = 'invoice'), '{}'),
           coalesce(array_agg(x.entity_id) FILTER (WHERE x.entity = 'payment'), '{}'), coalesce(array_agg(x.entity_id) FILTER (WHERE x.entity = 'project'), '{}'),
           coalesce(array_agg(x.entity_id) FILTER (WHERE x.entity = 'client'), '{}'), coalesce(array_agg(x.entity_id) FILTER (WHERE x.entity = 'contact'), '{}')
      INTO v_te, v_inv, v_pay, v_proj, v_cli, v_con
      FROM public.import_row x JOIN public.import_batch b ON b.id = x.batch_id WHERE x.batch_id = p_batch AND b.tenant_id = v_t;

    -- horas facturadas
    SELECT te.date, i.number, i.external_number INTO r FROM public.time_entry te JOIN public.invoice i ON i.id = te.invoice_id
     WHERE te.id = ANY (v_te) AND i.status <> 'void' LIMIT 1;
    IF FOUND THEN RETURN format('las horas del %s ya están facturadas (factura %s). Sacalas primero de esa factura.', to_char(r.date, 'DD/MM/YYYY'),
        coalesce('N° ' || r.number, r.external_number, 'en borrador')); END IF;

    -- facturas: anuladas, con cobros cargados después o con horas marcadas
    SELECT i.external_number INTO r FROM public.invoice i WHERE i.id = ANY (v_inv) AND i.status = 'void' LIMIT 1;
    IF FOUND THEN RETURN format('la factura %s ya se anuló.', r.external_number); END IF;
    SELECT i.external_number INTO r FROM public.payment p JOIN public.invoice i ON i.id = p.invoice_id WHERE i.id = ANY (v_inv) AND NOT (p.id = ANY (v_pay)) LIMIT 1;
    IF FOUND THEN RETURN format('la factura %s tiene cobros cargados después de importarla. Borralos primero.', r.external_number); END IF;
    SELECT i.external_number INTO r FROM public.time_entry te JOIN public.invoice i ON i.id = te.invoice_id WHERE i.id = ANY (v_inv) LIMIT 1;
    IF FOUND THEN RETURN format('la factura %s ya tiene horas marcadas como facturadas.', r.external_number); END IF;

    -- proyectos con datos nuevos
    FOR r IN SELECT p.id, p.name FROM public.project p WHERE p.id = ANY (v_proj) LOOP
        IF EXISTS (SELECT 1 FROM public.time_entry x WHERE x.project_id = r.id AND NOT (x.id = ANY (v_te)))
           OR EXISTS (SELECT 1 FROM public.task x WHERE x.project_id = r.id)
           OR EXISTS (SELECT 1 FROM public.invoice_line x WHERE x.project_id = r.id AND NOT (x.invoice_id = ANY (v_inv)))
           OR EXISTS (SELECT 1 FROM public.expense x WHERE x.project_id = r.id)
           OR EXISTS (SELECT 1 FROM public.allocation x WHERE x.project_id = r.id)
           OR EXISTS (SELECT 1 FROM public.content_item x WHERE x.project_id = r.id)
           OR (SELECT count(*) FROM public.project_fee x WHERE x.project_id = r.id) > 1 THEN
            RETURN format('el proyecto «%s» ya tiene datos nuevos (horas, tareas, facturas, gastos o ajustes). Borralos primero o dejá la importación como está.', r.name);
        END IF;
    END LOOP;

    -- clientes con datos nuevos
    FOR r IN SELECT c.id, c.name FROM public.client c WHERE c.id = ANY (v_cli) LOOP
        IF EXISTS (SELECT 1 FROM public.project x WHERE x.client_id = r.id AND NOT (x.id = ANY (v_proj)))
           OR EXISTS (SELECT 1 FROM public.invoice x WHERE x.client_id = r.id AND NOT (x.id = ANY (v_inv)))
           OR EXISTS (SELECT 1 FROM public.contact x WHERE x.client_id = r.id AND NOT (x.id = ANY (v_con)))
           OR EXISTS (SELECT 1 FROM public.expense x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.activity x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.client_access x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.onboarding_item x WHERE x.client_id = r.id AND x.done_at IS NOT NULL)
           OR EXISTS (SELECT 1 FROM public.task x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.deal x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.proposal x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.content_item x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.kpi_snapshot x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.share_link x WHERE x.client_id = r.id)
           OR EXISTS (SELECT 1 FROM public.client_strategy x WHERE x.client_id = r.id) THEN
            RETURN format('el cliente «%s» ya tiene datos nuevos (proyectos, facturas, contactos, notas…). Borralos primero o dejá la importación como está.', r.name);
        END IF;
    END LOOP;
    RETURN NULL;
END $$;

CREATE FUNCTION private.import_close(p_batch uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
    UPDATE public.import_batch SET undone_at = now(), undone_by = private.current_member() WHERE id = p_batch AND tenant_id = private.current_tenant()
$$;

-- Mensaje de error de una fila: «Fila 12: …», con los textos de la base en español (los de RLS y restricciones se traducen).
CREATE FUNCTION private.import_row_error(p_line int, p_state text, p_msg text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT 'Fila ' || coalesce(p_line::text, '?') || ': ' || CASE
        WHEN p_msg ~* 'row-level security' THEN 'no tenés permiso para crear este registro.'
        WHEN p_state = '23514' AND p_msg ~* 'violates check constraint' THEN 'hay un dato fuera de rango (' || coalesce(substring(p_msg FROM '"([^"]+)"'), 'restricción') || ').'
        WHEN p_state = '23505' AND p_msg ~* 'invoice_tenant_external_uniq' THEN 'esa factura ya se importó antes.'
        WHEN p_state = '23503' THEN 'una referencia no existe (cliente, proyecto o persona).'
        WHEN p_state = '22P02' OR p_state = '22007' OR p_state = '22008' THEN 'un dato no tiene el formato esperado.'
        ELSE p_msg END
$$;

-- ------------------------------------------------------------------------------------------------ RPC
-- Abre un lote. Exige el permiso de escritura del tipo.
CREATE FUNCTION public.import_begin(p_kind text, p_file_name text DEFAULT NULL) RETURNS uuid
LANGUAGE sql VOLATILE SET search_path = '' AS $$ SELECT private.import_open(p_kind, p_file_name) $$;

-- Crea una tanda de filas (hasta 500) en el lote, todas o ninguna. p_entity ∈ client, project, time_entry, invoice (según el tipo del lote).
-- Cada fila trae `_line` (número de fila en la planilla) para los mensajes. Devuelve { ids: [...] } en el mismo orden.
CREATE FUNCTION public.import_rows(p_batch uuid, p_entity text, p_rows jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_b public.import_batch := private.import_own_batch(p_batch);
    v_set public.tenant_settings := private.settings_of(v_b.tenant_id);
    r jsonb; l jsonb; v_line int; v_id uuid; v_ids uuid[] := '{}'; v_contacts uuid[] := '{}'; v_pays uuid[] := '{}'; v_cid uuid;
    v_inv public.invoice; v_fx numeric; v_issue date; v_paid bigint; v_state text; v_msg text;
BEGIN
    IF NOT private.import_kind_ok(v_b.kind) THEN RAISE EXCEPTION 'No tenés permiso para importar esto.' USING ERRCODE = '42501'; END IF;
    IF NOT (p_entity = 'client'
            OR p_entity = 'project' AND v_b.kind IN ('projects', 'time')
            OR p_entity = 'time_entry' AND v_b.kind = 'time'
            OR p_entity = 'invoice' AND v_b.kind = 'invoices') THEN
        RAISE EXCEPTION 'Este lote no importa ese tipo de filas.' USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(p_rows) <> 'array' THEN RAISE EXCEPTION 'Las filas tienen que ser una lista.' USING ERRCODE = '22023'; END IF;
    IF jsonb_array_length(p_rows) > 500 THEN RAISE EXCEPTION 'Mandá las filas de a 500 como máximo.' USING ERRCODE = '22023'; END IF;

    FOR r IN SELECT x FROM jsonb_array_elements(p_rows) x LOOP
        v_line := (r ->> '_line')::int;
        BEGIN
            IF p_entity = 'client' THEN
                INSERT INTO public.client (tenant_id, name, legal_name, cuit, tax_condition, currency, status, owner_id, industry, website, notes, started_on, churned_on)
                VALUES (v_b.tenant_id, r ->> 'name', r ->> 'legal_name', r ->> 'cuit', coalesce(r ->> 'tax_condition', 'CF'), coalesce(r ->> 'currency', v_set.currency),
                        coalesce(r ->> 'status', 'active'), (r ->> 'owner_id')::uuid, r ->> 'industry', r ->> 'website', r ->> 'notes',
                        (r ->> 'started_on')::date, (r ->> 'churned_on')::date)
                RETURNING id INTO v_id;
                IF jsonb_typeof(r -> 'contact') = 'object' THEN
                    INSERT INTO public.contact (tenant_id, client_id, name, email, phone, is_primary)
                    VALUES (v_b.tenant_id, v_id, coalesce(nullif(btrim(r -> 'contact' ->> 'name'), ''), r ->> 'name'), r -> 'contact' ->> 'email', r -> 'contact' ->> 'phone', true)
                    RETURNING id INTO v_cid;
                    v_contacts := v_contacts || v_cid;
                END IF;

            ELSIF p_entity = 'project' THEN
                INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, pricing, hourly_rate_cents, hours_budget_minutes, start_on, end_on, owner_id)
                VALUES (v_b.tenant_id, (r ->> 'client_id')::uuid, r ->> 'name', r ->> 'kind', coalesce(r ->> 'status', 'active'), coalesce(r ->> 'currency', v_set.currency),
                        coalesce((r ->> 'fee_cents')::bigint, 0), coalesce(r ->> 'pricing', 'fixed'), (r ->> 'hourly_rate_cents')::bigint, (r ->> 'hours_budget_minutes')::int,
                        coalesce((r ->> 'start_on')::date, private.tenant_today(v_b.tenant_id)), (r ->> 'end_on')::date, (r ->> 'owner_id')::uuid)
                RETURNING id INTO v_id;

            ELSIF p_entity = 'time_entry' THEN
                INSERT INTO public.time_entry (tenant_id, member_id, project_id, date, minutes, billable, note)
                VALUES (v_b.tenant_id, coalesce((r ->> 'member_id')::uuid, private.current_member()), (r ->> 'project_id')::uuid, (r ->> 'date')::date,
                        (r ->> 'minutes')::int, coalesce((r ->> 'billable')::boolean, true), nullif(r ->> 'note', ''))
                RETURNING id INTO v_id;

            ELSE   -- invoice: borrador con sus líneas → emitida con el número externo (sin número interno) → cobro si vino cobrada
                v_issue := (r ->> 'issue_date')::date;
                IF v_issue IS NULL THEN RAISE EXCEPTION 'falta la fecha de emisión.' USING ERRCODE = '22023'; END IF;
                IF nullif(btrim(r ->> 'external_number'), '') IS NULL THEN RAISE EXCEPTION 'falta el número de la factura.' USING ERRCODE = '22023'; END IF;
                INSERT INTO public.invoice (tenant_id, client_id, currency, tax_pct, fiscal_type, fiscal_number, cae, notes)
                VALUES (v_b.tenant_id, (r ->> 'client_id')::uuid, coalesce(r ->> 'currency', v_set.currency), coalesce((r ->> 'tax_pct')::numeric, 0),
                        coalesce(r ->> 'fiscal_type', 'none'), r ->> 'fiscal_number', r ->> 'cae', r ->> 'notes')
                RETURNING * INTO v_inv;
                IF jsonb_typeof(r -> 'lines') <> 'array' OR jsonb_array_length(r -> 'lines') = 0 THEN RAISE EXCEPTION 'la factura no tiene importe.' USING ERRCODE = '22023'; END IF;
                FOR l IN SELECT x FROM jsonb_array_elements(r -> 'lines') x LOOP
                    INSERT INTO public.invoice_line (tenant_id, invoice_id, description, quantity, unit_cents, project_id, kind)
                    VALUES (v_b.tenant_id, v_inv.id, coalesce(nullif(btrim(l ->> 'description'), ''), 'Factura importada'), coalesce((l ->> 'quantity')::numeric, 1),
                            (l ->> 'unit_cents')::bigint, (l ->> 'project_id')::uuid, 'other');
                END LOOP;
                SELECT * INTO v_inv FROM public.invoice WHERE id = v_inv.id;
                IF v_inv.total_cents <= 0 THEN RAISE EXCEPTION 'el total tiene que ser mayor a cero.' USING ERRCODE = '23514'; END IF;
                IF (r ->> 'total_cents') IS NOT NULL AND abs(v_inv.total_cents - (r ->> 'total_cents')::bigint) > 1 THEN
                    RAISE EXCEPTION 'el total no cierra: con las líneas y el IVA da % y la planilla dice %.', v_inv.total_cents / 100.0, (r ->> 'total_cents')::bigint / 100.0 USING ERRCODE = '23514';
                END IF;
                v_fx := CASE WHEN v_inv.currency = v_set.currency THEN 1
                             ELSE coalesce((r ->> 'fx_rate')::numeric, private.rate_on(v_b.tenant_id, v_inv.currency, v_issue, v_set.currency)) END;
                IF v_fx IS NULL OR v_fx <= 0 THEN
                    RAISE EXCEPTION 'falta el tipo de cambio de % al %: agregá la columna «Tipo de cambio» o cargalo en Configuración.', v_inv.currency, to_char(v_issue, 'DD/MM/YYYY')
                        USING ERRCODE = '23514';
                END IF;
                PERFORM private.rpc(true);
                UPDATE public.invoice SET status = 'issued', external_number = btrim(r ->> 'external_number'), issue_date = v_issue,
                       due_date = coalesce((r ->> 'due_date')::date, v_issue + 15), fx_rate = v_fx
                 WHERE id = v_inv.id RETURNING * INTO v_inv;
                PERFORM private.rpc(false);
                v_paid := least(coalesce((r ->> 'paid_cents')::bigint, 0), v_inv.total_cents);
                IF v_paid > 0 THEN
                    INSERT INTO public.payment (tenant_id, invoice_id, date, amount_cents, method, note)
                    VALUES (v_b.tenant_id, v_inv.id, coalesce((r ->> 'paid_on')::date, v_issue), v_paid, coalesce(r ->> 'method', 'other'), 'Cobro importado')
                    RETURNING id INTO v_cid;
                    v_pays := v_pays || v_cid;
                END IF;
                v_id := v_inv.id;
            END IF;
            v_ids := v_ids || v_id;
        EXCEPTION WHEN OTHERS THEN
            GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
            RAISE EXCEPTION '%', private.import_row_error(v_line, v_state, v_msg) USING ERRCODE = v_state;
        END;
    END LOOP;

    PERFORM private.import_track(v_b.id, p_entity, v_ids);
    PERFORM private.import_track(v_b.id, 'contact', v_contacts);
    PERFORM private.import_track(v_b.id, 'payment', v_pays);
    RETURN jsonb_build_object('ids', to_jsonb(v_ids));
END $$;

-- Deshace un lote: borra solo lo que creó, todo o nada. Se niega si algo ya se usó (horas facturadas, facturas con cobros nuevos,
-- clientes o proyectos con datos nuevos) o si quien llama no puede borrar todo (RLS).
CREATE FUNCTION public.undo_import(p_batch uuid) RETURNS jsonb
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

-- ------------------------------------------------------------------------------------------------ RLS y permisos
ALTER TABLE public.import_batch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row ENABLE ROW LEVEL SECURITY;
-- Ve un lote quien lo hizo o quien gestiona ese tipo de datos. Nadie escribe directo: solo las funciones de arriba.
CREATE POLICY import_batch_read ON public.import_batch FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (created_by = (SELECT private.current_member()) OR private.import_manage_ok(kind)));
CREATE POLICY import_row_read ON public.import_row FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND EXISTS (SELECT 1 FROM public.import_batch b WHERE b.id = batch_id));

REVOKE ALL ON public.import_batch, public.import_row FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.import_batch, public.import_row FROM anon';
        EXECUTE 'REVOKE ALL ON FUNCTION public.import_begin(text, text), public.import_rows(uuid, text, jsonb), public.undo_import(uuid) FROM anon';
    END IF;
END $$;
REVOKE ALL ON public.import_batch, public.import_row FROM authenticated;
GRANT SELECT ON public.import_batch, public.import_row TO authenticated;
GRANT ALL ON public.import_batch, public.import_row TO service_role;

REVOKE ALL ON FUNCTION public.import_begin(text, text), public.import_rows(uuid, text, jsonb), public.undo_import(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.import_kind_ok(text), private.import_manage_ok(text), private.import_open(text, text), private.import_own_batch(uuid), private.import_track(uuid, text, uuid[]),
    private.import_undoable(uuid), private.import_ids(uuid, text), private.import_blocker(uuid), private.import_close(uuid), private.import_row_error(int, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.import_begin(text, text), public.import_rows(uuid, text, jsonb), public.undo_import(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.import_kind_ok(text), private.import_manage_ok(text), private.import_open(text, text), private.import_own_batch(uuid), private.import_track(uuid, text, uuid[]),
    private.import_undoable(uuid), private.import_ids(uuid, text), private.import_blocker(uuid), private.import_close(uuid), private.import_row_error(int, text, text)
    TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
