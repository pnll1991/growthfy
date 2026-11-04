-- Growthfy · RPC atómicas (docs/DATA-MODEL.md → «Funciones»): alta de agencia, contexto de sesión, facturación, cobros,
-- ajustes de fee, períodos de retainer y estado de alertas.
--
-- Todas validan agencia y permiso adentro. SECURITY INVOKER (aplican la RLS de quien llama) salvo:
--  * create_agency: DEFINER porque quien llama todavía no es de ninguna agencia (no ve ni puede escribir nada); exige auth.uid() sin agencia.
--  * retainer_periods: DEFINER para sumar las horas de todo el equipo aunque quien llama solo vea las suyas; exige proyectos:view
--    y que el proyecto sea de su agencia.
-- Ninguna se le concede a anon ni a PUBLIC.
-- Vuelta atrás: rollback/20261104000200_rpc_drop.sql.

BEGIN;

-- ============================================================================================================ ayudantes
CREATE OR REPLACE FUNCTION private.month_name(p date) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT (ARRAY['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'])[extract(month FROM p)::int]
$$;
CREATE OR REPLACE FUNCTION private.settings_of(p_tenant uuid) RETURNS public.tenant_settings
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT s.* FROM public.tenant_settings s WHERE s.tenant_id = p_tenant $$;
CREATE OR REPLACE FUNCTION private.tenant_today(p_tenant uuid) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT private.today((SELECT s.timezone FROM public.tenant_settings s WHERE s.tenant_id = p_tenant))
$$;
-- Exige sesión de una persona activa de una agencia y (si se pide) un permiso. Devuelve el tenant.
CREATE OR REPLACE FUNCTION private.require(p_perm text DEFAULT NULL, p_msg text DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.current_tenant();
BEGIN
    IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Tenés que iniciar sesión.' USING ERRCODE = '42501'; END IF;
    IF v_tenant IS NULL THEN RAISE EXCEPTION 'Tu usuario no pertenece a ninguna agencia activa.' USING ERRCODE = '42501'; END IF;
    IF p_perm IS NOT NULL AND NOT private.has_perm(p_perm) THEN
        RAISE EXCEPTION '%', coalesce(p_msg, 'No tenés permiso para hacer esto.') USING ERRCODE = '42501';
    END IF;
    RETURN v_tenant;
END $$;

-- Fee vigente de un retainer en un período (agency.feeFor): la fila de project_fee con mayor effective_on ≤ período; si no hay, project.fee_cents.
CREATE OR REPLACE FUNCTION private.fee_for(p_project uuid, p_period date) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce((SELECT f.fee_cents FROM public.project_fee f WHERE f.project_id = p_project AND f.effective_on <= p_period ORDER BY f.effective_on DESC LIMIT 1),
                    (SELECT p.fee_cents FROM public.project p WHERE p.id = p_project), 0)
$$;
-- ¿El proyecto corre en ese período? (agency.retainerRunsIn)
CREATE OR REPLACE FUNCTION private.runs_in(p_start date, p_end date, p_period date) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT private.period_of(p_start) <= p_period AND (p_end IS NULL OR private.period_of(p_end) >= p_period)
$$;
-- Minutos cargados a un proyecto en un período (todas las personas).
CREATE OR REPLACE FUNCTION private.used_minutes(p_project uuid, p_period date) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(sum(e.minutes), 0)::bigint FROM public.time_entry e
     WHERE e.project_id = p_project AND e.date >= p_period AND e.date < private.add_months(p_period, 1)
$$;
-- Minutos que pasan del mes anterior (agency.rolloverIn).
CREATE OR REPLACE FUNCTION private.rollover_in(p public.project, p_period date) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_prev date := private.add_months(p_period, -1); v_left bigint;
BEGIN
    IF p.rollover IS NULL OR p.rollover = 'none' THEN RETURN 0; END IF;
    IF NOT private.runs_in(p.start_on, p.end_on, v_prev) THEN RETURN 0; END IF;
    v_left := greatest(0, coalesce(p.hours_budget_minutes, 0) - private.used_minutes(p.id, v_prev));
    RETURN CASE WHEN p.rollover = 'capped' THEN least(v_left, coalesce(p.rollover_cap_minutes, 0)) ELSE v_left END;
END $$;
-- Fracción del mes transcurrida (agency.elapsedShare), 0–1.
CREATE OR REPLACE FUNCTION private.elapsed_share(p_period date, p_today date) RETURNS double precision
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE WHEN p_today < p_period THEN 0::float8 WHEN p_today > private.period_end(p_period) THEN 1::float8
                ELSE (p_today - p_period + 1)::float8 / (private.add_months(p_period, 1) - p_period)::float8 END
$$;
-- Estado de un retainer en un período (agency.retainerPeriod). burn_pct es null si no hay horas disponibles pero sí usadas (∞ en JS).
CREATE OR REPLACE FUNCTION private.retainer_period(p public.project, p_period date, p_today date, p_warn numeric DEFAULT 80, p_crit numeric DEFAULT 100) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_included bigint := coalesce(p.hours_budget_minutes, 0);
    v_roll bigint := private.rollover_in(p, p_period);
    v_avail bigint; v_used bigint := private.used_minutes(p.id, p_period);
    v_burn float8; v_inf boolean := false; v_elapsed float8; v_pace text;
BEGIN
    v_avail := v_included + v_roll;
    IF v_avail > 0 THEN v_burn := v_used::float8 / v_avail * 100; ELSIF v_used > 0 THEN v_inf := true; ELSE v_burn := 0; END IF;
    v_elapsed := private.elapsed_share(p_period, coalesce(p_today, private.period_end(p_period))) * 100;
    v_pace := CASE WHEN v_inf OR v_burn >= p_crit THEN 'over'
                   WHEN v_burn >= p_warn OR (v_avail > 0 AND v_burn > v_elapsed + 15) THEN 'warn' ELSE 'ok' END;
    RETURN jsonb_build_object('period', p_period, 'fee_cents', private.fee_for(p.id, p_period), 'included', v_included, 'rollover_in', v_roll,
        'available', v_avail, 'used', v_used, 'remaining', v_avail - v_used, 'burn_pct', v_burn, 'elapsed_pct', v_elapsed, 'pace', v_pace);
END $$;
-- Factura no anulada que tiene el fee de (proyecto, período), si hay.
CREATE OR REPLACE FUNCTION private.billed_invoice(p_project uuid, p_period date) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT b.invoice_id FROM private.billed_period b WHERE b.project_id = p_project AND b.period = p_period
$$;

-- ============================================================================================================ agencia y sesión
-- Alta de una agencia nueva (SaaS): tenant, configuración, los 5 roles de fábrica (PRESETS de js/rbac.js), la persona dueña,
-- el cliente interno y su proyecto «Gestión interna». Quien llama no puede ser ya de una agencia.
CREATE OR REPLACE FUNCTION public.create_agency(p_name text, p_member_name text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
    v_member_name text := btrim(regexp_replace(coalesce(p_member_name, ''), '\s+', ' ', 'g'));
    v_email text; v_tenant uuid; v_owner_role uuid; v_member uuid; v_client uuid; v_today date;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Tenés que iniciar sesión para crear una agencia.' USING ERRCODE = '42501'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('create_agency:' || v_uid::text, 0));
    IF EXISTS (SELECT 1 FROM public.member m WHERE m.auth_user_id = v_uid) THEN
        RAISE EXCEPTION 'Tu cuenta ya es parte de una agencia.' USING ERRCODE = '23505';
    END IF;
    IF length(v_name) NOT BETWEEN 2 AND 120 THEN RAISE EXCEPTION 'El nombre de la agencia necesita entre 2 y 120 caracteres.' USING ERRCODE = '22023'; END IF;
    IF length(v_member_name) NOT BETWEEN 2 AND 100 THEN RAISE EXCEPTION 'Tu nombre necesita entre 2 y 100 caracteres.' USING ERRCODE = '22023'; END IF;
    SELECT lower(u.email) INTO v_email FROM auth.users u WHERE u.id = v_uid;
    IF v_email IS NULL THEN RAISE EXCEPTION 'Tu cuenta no tiene email.' USING ERRCODE = '22023'; END IF;

    INSERT INTO public.tenant (name) VALUES (v_name) RETURNING id INTO v_tenant;
    INSERT INTO public.tenant_settings (tenant_id) VALUES (v_tenant);
    v_today := private.tenant_today(v_tenant);
    -- Roles de fábrica: los mismos nombres y permisos que PRESETS en js/rbac.js (lo verifica tests/rbac.test.mjs).
    INSERT INTO public.role (tenant_id, name, preset, perms) VALUES
        (v_tenant, 'Dueño / Dirección', 'OWNER', ARRAY['*']),
        (v_tenant, 'Account manager', 'ACCOUNT', ARRAY['clientes:*', 'proyectos:*', 'tareas:*', 'horas:view_all', 'gastos:view', 'facturacion:view', 'equipo:view']),
        (v_tenant, 'Especialista', 'SPECIALIST', ARRAY['clientes:view', 'proyectos:view', 'tareas:view', 'horas:own', 'equipo:view']),
        (v_tenant, 'Administración y finanzas', 'FINANCE', ARRAY['clientes:view', 'proyectos:view', 'horas:view_all', 'gastos:*', 'facturacion:*', 'finanzas:view', 'equipo:view']),
        (v_tenant, 'Solo lectura', 'VIEWER', ARRAY['clientes:view', 'proyectos:view', 'tareas:view', 'equipo:view']);
    SELECT id INTO v_owner_role FROM public.role WHERE tenant_id = v_tenant AND preset = 'OWNER';
    INSERT INTO public.member (tenant_id, auth_user_id, name, email, role_id, is_owner)
    VALUES (v_tenant, v_uid, v_member_name, v_email, v_owner_role, true) RETURNING id INTO v_member;
    INSERT INTO public.client (tenant_id, name, tax_condition, country, currency, status, health, owner_id, industry, started_on, is_internal, notes)
    VALUES (v_tenant, left(v_name || ' (interno)', 160), 'RI', 'AR', 'ARS', 'active', 'good', v_member, 'Agencia', v_today, true,
            'Horas internas: comercial, administración, capacitación y marketing propio. No cuenta como ingreso ni en el MRR.')
    RETURNING id INTO v_client;
    INSERT INTO public.project (tenant_id, client_id, name, kind, status, currency, fee_cents, pricing, start_on, owner_id)
    VALUES (v_tenant, v_client, 'Gestión interna', 'one_off', 'active', 'ARS', 0, 'fixed', v_today, v_member);
    RETURN v_tenant;
END $$;

-- Permisos efectivos de quien llama (en el orden del catálogo).
CREATE OR REPLACE FUNCTION public.effective_permissions() RETURNS text[]
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT private.my_perms() $$;

CREATE OR REPLACE FUNCTION private.member_by_auth(p_uid uuid) RETURNS public.member
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT m.* FROM public.member m WHERE m.auth_user_id = p_uid $$;
-- Persona (con role_name), agencia, configuración y permisos en una llamada. Sin agencia: { member: null, … }.
CREATE OR REPLACE FUNCTION public.current_context() RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_me uuid := private.current_member(); v_member jsonb; v_tenant uuid;
BEGIN
    IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Tenés que iniciar sesión.' USING ERRCODE = '42501'; END IF;
    IF v_me IS NULL THEN
        IF (SELECT m.active FROM private.member_by_auth(auth.uid()) m) IS FALSE THEN
            RAISE EXCEPTION 'Tu usuario está desactivado en la agencia. Pedile a quien la administra que lo reactive.' USING ERRCODE = '42501';
        END IF;
        RETURN jsonb_build_object('member', NULL, 'tenant', NULL, 'settings', NULL, 'permissions', '[]'::jsonb);
    END IF;
    SELECT to_jsonb(m) || jsonb_build_object('role_name', r.name), m.tenant_id INTO v_member, v_tenant
      FROM public.member m JOIN public.role r ON r.id = m.role_id WHERE m.id = v_me;
    RETURN jsonb_build_object(
        'member', v_member,
        'tenant', (SELECT to_jsonb(t) FROM public.tenant t WHERE t.id = v_tenant),
        'settings', (SELECT to_jsonb(s) FROM public.tenant_settings s WHERE s.tenant_id = v_tenant),
        'permissions', to_jsonb(private.my_perms()));
END $$;

-- ============================================================================================================ facturación
-- Siguiente número de factura de la agencia. La fila del contador queda bloqueada hasta el fin de la transacción: dos emisiones a la vez
-- esperan una a la otra y nunca repiten número (si una se deshace, su número se reusa: numeración sin huecos).
CREATE OR REPLACE FUNCTION private.next_invoice_number(p_tenant uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer;
BEGIN
    IF p_tenant IS DISTINCT FROM private.current_tenant() OR NOT private.has_perm('facturacion:manage') THEN
        RAISE EXCEPTION 'No tenés permiso para emitir facturas.' USING ERRCODE = '42501';
    END IF;
    INSERT INTO private.invoice_counter AS c (tenant_id, last_number)
    VALUES (p_tenant, coalesce((SELECT max(i.number) FROM public.invoice i WHERE i.tenant_id = p_tenant), 0) + 1)
    ON CONFLICT (tenant_id) DO UPDATE SET last_number = c.last_number + 1
    RETURNING last_number INTO v_n;
    RETURN v_n;
END $$;

-- Borrador → emitida: número correlativo, fecha (hoy si no tiene), vencimiento (+15 días por defecto) y tipo de cambio a moneda base.
CREATE OR REPLACE FUNCTION public.issue_invoice(p_invoice_id uuid) RETURNS public.invoice
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('facturacion:manage', 'No tenés permiso para emitir facturas.');
    v_inv public.invoice; v_set public.tenant_settings; v_date date; v_due date; v_fx numeric;
BEGIN
    SELECT * INTO v_inv FROM public.invoice WHERE id = p_invoice_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'La factura no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_inv.status <> 'draft' THEN RAISE EXCEPTION 'La factura ya está emitida (N° %).', v_inv.number USING ERRCODE = '23514'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.invoice_line l WHERE l.invoice_id = v_inv.id) THEN
        RAISE EXCEPTION 'La factura no tiene líneas: agregá al menos una antes de emitirla.' USING ERRCODE = '23514';
    END IF;
    IF v_inv.total_cents <= 0 THEN RAISE EXCEPTION 'El total de la factura tiene que ser mayor a cero.' USING ERRCODE = '23514'; END IF;
    v_set := private.settings_of(v_tenant);
    v_date := coalesce(v_inv.issue_date, private.tenant_today(v_tenant));
    v_due := coalesce(v_inv.due_date, v_date + 15);
    IF v_due < v_date THEN RAISE EXCEPTION 'El vencimiento no puede ser anterior a la fecha de emisión.' USING ERRCODE = '23514'; END IF;
    v_fx := CASE WHEN v_inv.currency = v_set.currency THEN 1 ELSE coalesce(private.rate_on(v_tenant, v_inv.currency, v_date, v_set.currency), v_inv.fx_rate) END;
    IF v_fx IS NULL THEN
        RAISE EXCEPTION 'Falta el tipo de cambio de % al %: cargalo antes de emitir.', v_inv.currency, to_char(v_date, 'DD/MM/YYYY') USING ERRCODE = '23514';
    END IF;
    PERFORM private.rpc(true);
    UPDATE public.invoice SET status = 'issued', number = private.next_invoice_number(v_tenant), issue_date = v_date, due_date = v_due, fx_rate = v_fx
     WHERE id = v_inv.id RETURNING * INTO v_inv;
    PERFORM private.rpc(false);
    RETURN v_inv;
END $$;

-- Emitida sin cobros → anulada (libera el período facturado, los gastos re-facturados y las horas). El motivo queda en las notas.
CREATE OR REPLACE FUNCTION public.void_invoice(p_invoice_id uuid, p_reason text) RETURNS public.invoice
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('facturacion:manage', 'No tenés permiso para anular facturas.');
    v_inv public.invoice; v_reason text := btrim(coalesce(p_reason, ''));
BEGIN
    SELECT * INTO v_inv FROM public.invoice WHERE id = p_invoice_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'La factura no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_inv.status = 'draft' THEN RAISE EXCEPTION 'Un borrador no se anula: borralo.' USING ERRCODE = '23514'; END IF;
    IF v_inv.status = 'void' THEN RAISE EXCEPTION 'La factura ya está anulada.' USING ERRCODE = '23514'; END IF;
    IF v_inv.paid_cents > 0 THEN RAISE EXCEPTION 'La factura tiene cobros: borralos antes de anularla.' USING ERRCODE = '23514'; END IF;
    IF length(v_reason) < 3 THEN RAISE EXCEPTION 'Escribí el motivo de la anulación.' USING ERRCODE = '22023'; END IF;
    PERFORM private.rpc(true);
    UPDATE public.invoice SET status = 'void', notes = concat_ws(E'\n', nullif(notes, ''), 'Anulada: ' || left(v_reason, 500))
     WHERE id = v_inv.id RETURNING * INTO v_inv;
    PERFORM private.rpc(false);
    RETURN v_inv;
END $$;

-- Borrador con la línea `fee` del retainer para ese mes (fee vigente del período) y, si p_include_expenses, los gastos re-facturables
-- pendientes del cliente en la moneda del retainer. Rechaza un período ya facturado (en otra factura no anulada).
CREATE OR REPLACE FUNCTION public.invoice_from_period(p_project_id uuid, p_period date, p_include_expenses boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('facturacion:manage', 'No tenés permiso para crear facturas.');
    v_p public.project; v_c public.client; v_set public.tenant_settings; v_period date := private.period_of(p_period);
    v_other record; v_inv uuid; v_fee bigint; v_tax numeric; v_type text;
BEGIN
    IF p_period IS NULL THEN RAISE EXCEPTION 'Elegí el mes a facturar.' USING ERRCODE = '22023'; END IF;
    SELECT * INTO v_p FROM public.project WHERE id = p_project_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.kind <> 'retainer' THEN RAISE EXCEPTION 'Solo los retainers se facturan por mes.' USING ERRCODE = '23514'; END IF;
    SELECT * INTO v_c FROM public.client WHERE id = v_p.client_id;
    IF v_c.is_internal THEN RAISE EXCEPTION 'El cliente interno no se factura.' USING ERRCODE = '23514'; END IF;
    IF NOT private.runs_in(v_p.start_on, v_p.end_on, v_period) THEN
        RAISE EXCEPTION 'El retainer «%» no corre en % %.', v_p.name, private.month_name(v_period), extract(year FROM v_period)::int USING ERRCODE = '23514';
    END IF;
    SELECT i.id, i.number INTO v_other FROM public.invoice i WHERE i.id = private.billed_invoice(v_p.id, v_period);
    IF private.billed_invoice(v_p.id, v_period) IS NOT NULL THEN
        RAISE EXCEPTION 'El fee de % % de «%» ya está %.', private.month_name(v_period), extract(year FROM v_period)::int, v_p.name,
            CASE WHEN v_other.number IS NULL THEN 'en un borrador de factura' ELSE 'facturado (factura N° ' || v_other.number || ')' END
            USING ERRCODE = '23505';
    END IF;
    v_set := private.settings_of(v_tenant);
    -- Tipo de comprobante e IVA según la condición fiscal de la agencia y del cliente.
    v_type := CASE WHEN v_set.tax_condition = 'RI' THEN CASE v_c.tax_condition WHEN 'RI' THEN 'A' WHEN 'EXTERIOR' THEN 'E' ELSE 'B' END
                   WHEN v_set.tax_condition IN ('MONO', 'EXENTO') THEN CASE WHEN v_c.tax_condition = 'EXTERIOR' THEN 'E' ELSE 'C' END
                   ELSE 'none' END;
    v_tax := CASE WHEN v_type IN ('A', 'B') THEN 21 ELSE 0 END;
    v_fee := private.fee_for(v_p.id, v_period);
    INSERT INTO public.invoice (tenant_id, client_id, currency, tax_pct, fiscal_type)
    VALUES (v_tenant, v_p.client_id, v_p.currency, v_tax, v_type) RETURNING id INTO v_inv;
    INSERT INTO public.invoice_line (tenant_id, invoice_id, description, quantity, unit_cents, project_id, period, kind)
    VALUES (v_tenant, v_inv, 'Fee de ' || private.month_name(v_period) || ' ' || extract(year FROM v_period)::int || ' · ' || v_p.name, 1, v_fee, v_p.id, v_period, 'fee');
    IF coalesce(p_include_expenses, false) THEN
        INSERT INTO public.invoice_line (tenant_id, invoice_id, description, quantity, unit_cents, project_id, expense_id, kind)
        SELECT v_tenant, v_inv, left(x.description || coalesce(' (' || x.supplier || ')', ''), 300), 1, x.amount_cents, x.project_id, x.id, 'expense'
          FROM public.expense x
         WHERE x.tenant_id = v_tenant AND x.client_id = v_p.client_id AND x.rebillable AND x.invoice_id IS NULL AND x.currency = v_p.currency
         ORDER BY x.date, x.created_at;
    END IF;
    RETURN v_inv;
END $$;

-- Cobro de una factura emitida. La misma clave de idempotencia devuelve el mismo cobro (doble clic, reintentos); no se cobra más que el saldo.
CREATE OR REPLACE FUNCTION public.record_payment(p_invoice_id uuid, p_date date, p_amount_cents bigint, p_fx_rate numeric, p_method text,
                                                 p_reference text, p_note text, p_idempotency_key uuid) RETURNS public.payment
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('facturacion:manage', 'No tenés permiso para registrar cobros.');
    v_pay public.payment; v_inv public.invoice;
BEGIN
    IF p_idempotency_key IS NULL THEN RAISE EXCEPTION 'Falta la clave de idempotencia del cobro.' USING ERRCODE = '22023'; END IF;
    SELECT * INTO v_pay FROM public.payment WHERE idempotency_key = p_idempotency_key;
    IF FOUND THEN
        IF v_pay.invoice_id = p_invoice_id THEN RETURN v_pay; END IF;
        RAISE EXCEPTION 'Esa clave de idempotencia ya se usó para otro cobro.' USING ERRCODE = '23505';
    END IF;
    SELECT * INTO v_inv FROM public.invoice WHERE id = p_invoice_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'La factura no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF coalesce(p_method, 'transfer') NOT IN ('transfer', 'cash', 'card', 'mercadopago', 'check', 'other') THEN
        RAISE EXCEPTION 'Medio de cobro inválido: %', p_method USING ERRCODE = '22023';
    END IF;
    IF p_fx_rate IS NOT NULL AND p_fx_rate <= 0 THEN RAISE EXCEPTION 'El tipo de cambio tiene que ser mayor a cero.' USING ERRCODE = '22023'; END IF;
    BEGIN
        INSERT INTO public.payment (tenant_id, invoice_id, date, amount_cents, currency, fx_rate, method, reference, note, idempotency_key)
        VALUES (v_tenant, v_inv.id, coalesce(p_date, private.tenant_today(v_tenant)), p_amount_cents, v_inv.currency, p_fx_rate,
                coalesce(p_method, 'transfer'), nullif(btrim(p_reference), ''), nullif(btrim(p_note), ''), p_idempotency_key)
        RETURNING * INTO v_pay;
    EXCEPTION WHEN unique_violation THEN
        -- otra llamada con la misma clave ganó la carrera: se devuelve su cobro
        SELECT * INTO v_pay FROM public.payment WHERE idempotency_key = p_idempotency_key;
        IF FOUND AND v_pay.invoice_id = p_invoice_id THEN RETURN v_pay; END IF;
        RAISE EXCEPTION 'Esa clave de idempotencia ya se usó para otro cobro.' USING ERRCODE = '23505';
    END;
    RETURN v_pay;
END $$;

CREATE OR REPLACE FUNCTION public.delete_payment(p_payment_id uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require('facturacion:manage', 'No tenés permiso para borrar cobros.'); v_inv uuid;
BEGIN
    SELECT invoice_id INTO v_inv FROM public.payment WHERE id = p_payment_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'El cobro no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    PERFORM 1 FROM public.invoice WHERE id = v_inv FOR UPDATE;
    DELETE FROM public.payment WHERE id = p_payment_id;
END $$;

-- ============================================================================================================ retainers
-- Ajuste de fee: fila en project_fee (día 1 del mes), project.fee_cents = el fee vigente hoy y next_adjust_on corre adjust_every_months.
CREATE OR REPLACE FUNCTION public.apply_fee_adjustment(p_project_id uuid, p_effective_on date, p_fee_cents bigint, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('proyectos:manage', 'No tenés permiso para ajustar fees.');
    v_p public.project; v_eff date := private.period_of(p_effective_on);
BEGIN
    SELECT * INTO v_p FROM public.project WHERE id = p_project_id AND tenant_id = v_tenant FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.kind <> 'retainer' THEN RAISE EXCEPTION 'Solo los retainers tienen fee mensual.' USING ERRCODE = '23514'; END IF;
    IF v_eff IS NULL THEN RAISE EXCEPTION 'Elegí desde qué mes vale el fee nuevo.' USING ERRCODE = '22023'; END IF;
    IF p_fee_cents IS NULL OR p_fee_cents < 0 THEN RAISE EXCEPTION 'El fee tiene que ser un importe de 0 o más.' USING ERRCODE = '22023'; END IF;
    IF v_eff < private.period_of(v_p.start_on) THEN RAISE EXCEPTION 'El ajuste no puede ser anterior al inicio del retainer.' USING ERRCODE = '23514'; END IF;
    INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason)
    VALUES (v_tenant, v_p.id, v_eff, p_fee_cents, coalesce(nullif(btrim(p_reason), ''), 'ajuste'))
    ON CONFLICT (project_id, effective_on) DO UPDATE SET fee_cents = EXCLUDED.fee_cents, reason = EXCLUDED.reason;
    UPDATE public.project
       SET fee_cents = private.fee_for(v_p.id, private.period_of(private.tenant_today(v_tenant))),
           next_adjust_on = CASE WHEN v_p.adjust_every_months IS NOT NULL THEN private.add_months(v_eff, v_p.adjust_every_months) ELSE v_p.next_adjust_on END
     WHERE id = v_p.id;
END $$;

-- Por mes entre p_from y p_to: fee, incluidas, rollover de entrada, usadas, consumo, ritmo y la factura del fee (si hay).
CREATE OR REPLACE FUNCTION public.retainer_periods(p_project_id uuid, p_from date, p_to date) RETURNS SETOF jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_tenant uuid := private.require('proyectos:view', 'No tenés permiso para ver proyectos.');
    v_p public.project; v_cfg jsonb; v_today date; v_per date;
BEGIN
    SELECT * INTO v_p FROM public.project WHERE id = p_project_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN RAISE EXCEPTION 'El proyecto no existe o no tenés acceso.' USING ERRCODE = 'P0002'; END IF;
    IF v_p.kind <> 'retainer' THEN RAISE EXCEPTION 'Solo los retainers tienen períodos.' USING ERRCODE = '23514'; END IF;
    IF p_from IS NULL OR p_to IS NULL OR p_to < p_from THEN RAISE EXCEPTION 'Elegí un rango de meses válido.' USING ERRCODE = '22023'; END IF;
    IF private.period_of(p_to) > private.add_months(private.period_of(p_from), 60) THEN RAISE EXCEPTION 'El rango puede tener hasta 60 meses.' USING ERRCODE = '22023'; END IF;
    v_cfg := '{"burn_warn_pct":80,"burn_crit_pct":100}'::jsonb || coalesce((private.settings_of(v_tenant)).alert_config, '{}'::jsonb);
    v_today := private.tenant_today(v_tenant);
    v_per := private.period_of(p_from);
    WHILE v_per <= private.period_of(p_to) LOOP
        RETURN NEXT private.retainer_period(v_p, v_per, v_today, (v_cfg ->> 'burn_warn_pct')::numeric, (v_cfg ->> 'burn_crit_pct')::numeric)
                    || jsonb_build_object('project_id', v_p.id, 'runs', private.runs_in(v_p.start_on, v_p.end_on, v_per),
                                          'invoice_id', private.billed_invoice(v_p.id, v_per));
        v_per := private.add_months(v_per, 1);
    END LOOP;
END $$;

-- ============================================================================================================ alertas
-- Leída / pospuesta para quien llama (upsert en alert_state).
CREATE OR REPLACE FUNCTION public.set_alert_state(p_event_key text, p_read boolean, p_snoozed_until timestamptz) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE v_tenant uuid := private.require(); v_me uuid := private.current_member();
BEGIN
    IF p_event_key IS NULL OR length(p_event_key) NOT BETWEEN 3 AND 200 THEN RAISE EXCEPTION 'Clave de alerta inválida.' USING ERRCODE = '22023'; END IF;
    INSERT INTO public.alert_state AS s (tenant_id, member_id, event_key, read_at, snoozed_until)
    VALUES (v_tenant, v_me, p_event_key, CASE WHEN p_read THEN now() END, p_snoozed_until)
    ON CONFLICT (member_id, event_key) DO UPDATE
       SET read_at = CASE WHEN p_read THEN coalesce(s.read_at, now()) END, snoozed_until = EXCLUDED.snoozed_until;
END $$;

-- ============================================================================================================ permisos
DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.create_agency(text, text), public.effective_permissions(), public.current_context(),
    public.issue_invoice(uuid), public.void_invoice(uuid, text), public.invoice_from_period(uuid, date, boolean),
    public.record_payment(uuid, date, bigint, numeric, text, text, text, uuid), public.delete_payment(uuid),
    public.apply_fee_adjustment(uuid, date, bigint, text), public.retainer_periods(uuid, date, date),
    public.set_alert_state(text, boolean, timestamptz) TO authenticated;
GRANT EXECUTE ON FUNCTION private.month_name(date), private.settings_of(uuid), private.tenant_today(uuid), private.require(text, text),
    private.fee_for(uuid, date), private.runs_in(date, date, date), private.billed_invoice(uuid, date), private.next_invoice_number(uuid),
    private.member_by_auth(uuid) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
