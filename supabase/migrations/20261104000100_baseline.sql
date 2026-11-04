-- Growthfy · base (Fase 1): tablas, restricciones, índices, catálogo de permisos, ayudantes de RLS/RBAC en `private`,
-- disparadores de reglas de negocio y RLS en todas las tablas. Es la implementación de docs/DATA-MODEL.md (el contrato).
--
--  * Multi-agencia: cada fila tiene tenant_id y se ve solo si tenant_id = private.current_tenant() y la persona tiene el permiso del módulo.
--  * Permisos: private.has_perm(code) replica js/rbac.js (comodines `módulo:*` y `*`, grants/denies por persona, gana deny,
--    `horas:view_all` incluye `horas:own`). El catálogo vive en public.rbac_permission (tests/rbac.test.mjs verifica que sea igual a rbac.js).
--  * FKs del mismo tenant: disparador private.same_tenant() en cada tabla con referencias.
--  * Las columnas derivadas (totales de factura, cobrado, snapshots de tarifas, client_id de tareas) las calcula la base, nunca el navegador.
--  * Nada se le concede a `anon`.
-- Vuelta atrás: rollback/20261104000100_baseline_drop.sql (borra todo lo de esta migración y sus datos).

BEGIN;

-- ============================================================================================================ esquema privado
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON SCHEMA private FROM anon'; END IF;
END $$;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

-- ============================================================================================================ fechas
-- «Hoy» en la zona horaria de la agencia. `growthfy.today` (solo SQL, no se puede fijar desde la API) permite fijar el día en las pruebas.
CREATE FUNCTION private.today(p_tz text DEFAULT 'America/Argentina/Buenos_Aires') RETURNS date
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT coalesce(nullif(current_setting('growthfy.today', true), '')::date,
                    (now() AT TIME ZONE coalesce(nullif(p_tz, ''), 'America/Argentina/Buenos_Aires'))::date)
$$;
CREATE FUNCTION private.period_of(d date) RETURNS date LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT date_trunc('month', d)::date $$;
CREATE FUNCTION private.add_months(p date, n int) RETURNS date LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT (p + make_interval(months => n))::date $$;
CREATE FUNCTION private.period_end(p date) RETURNS date LANGUAGE sql IMMUTABLE SET search_path = '' AS $$ SELECT ((date_trunc('month', p) + interval '1 month')::date - 1) $$;

-- CUIT argentino: 11 dígitos con dígito verificador (igual que agency.validCuit).
CREATE FUNCTION private.valid_cuit(v text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE s text := regexp_replace(coalesce(v, ''), '\D', '', 'g'); w int[] := ARRAY[5,4,3,2,7,6,5,4,3,2]; t int := 0; r int; dv int;
BEGIN
    IF length(s) <> 11 THEN RETURN false; END IF;
    FOR i IN 1..10 LOOP t := t + w[i] * substr(s, i, 1)::int; END LOOP;
    r := 11 - (t % 11);
    dv := CASE WHEN r = 11 THEN 0 WHEN r = 10 THEN 9 ELSE r END;
    RETURN dv = substr(s, 11, 1)::int;
END $$;

-- ============================================================================================================ catálogo de permisos
-- Mismos códigos y mismo orden que CATALOG en js/rbac.js (lo verifica tests/rbac.test.mjs).
CREATE TABLE public.rbac_permission (
    code   text PRIMARY KEY CHECK (code ~ '^[a-z_]+:[a-z_]+$'),
    module text NOT NULL,
    label  text NOT NULL,
    sort   integer NOT NULL UNIQUE
);
INSERT INTO public.rbac_permission (code, module, label, sort) VALUES
    ('clientes:view', 'clientes', 'Ver clientes, contactos y accesos', 1),
    ('clientes:manage', 'clientes', 'Crear y editar clientes, contactos, accesos y onboarding', 2),
    ('proyectos:view', 'proyectos', 'Ver proyectos y retainers', 3),
    ('proyectos:manage', 'proyectos', 'Crear y editar proyectos, fees y ajustes', 4),
    ('tareas:view', 'tareas', 'Ver todas las tareas', 5),
    ('tareas:manage', 'tareas', 'Crear, asignar y editar cualquier tarea', 6),
    ('horas:own', 'horas', 'Cargar y editar sus propias horas', 7),
    ('horas:view_all', 'horas', 'Ver las horas de todo el equipo', 8),
    ('horas:manage_all', 'horas', 'Editar y borrar horas de cualquier persona', 9),
    ('gastos:view', 'gastos', 'Ver gastos', 10),
    ('gastos:manage', 'gastos', 'Cargar, editar y borrar gastos', 11),
    ('facturacion:view', 'facturacion', 'Ver facturas y cobros', 12),
    ('facturacion:manage', 'facturacion', 'Emitir facturas, anularlas y registrar cobros', 13),
    ('finanzas:view', 'finanzas', 'Ver MRR, márgenes, costos por hora y rentabilidad', 14),
    ('equipo:view', 'equipo', 'Ver el equipo y su capacidad', 15),
    ('equipo:manage', 'equipo', 'Invitar personas, asignar roles, permisos, costos y tarifas', 16),
    ('agencia:manage', 'agencia', 'Configurar la agencia (datos fiscales, moneda, alertas, módulos)', 17);

-- ============================================================================================================ tablas
CREATE TABLE public.tenant (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name       text NOT NULL CONSTRAINT tenant_name_len CHECK (length(btrim(name)) BETWEEN 2 AND 120),
    logo_url   text CONSTRAINT tenant_logo_https CHECK (logo_url IS NULL OR logo_url ~ '^https://'),
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Ayudantes de sesión (se definen acá porque las tablas los usan como DEFAULT). SECURITY DEFINER: leen member sin pasar por su RLS.
CREATE TABLE public.role (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    name       text NOT NULL CONSTRAINT role_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 80),
    preset     text CONSTRAINT role_preset_check CHECK (preset IN ('OWNER', 'ACCOUNT', 'SPECIALIST', 'FINANCE', 'VIEWER')),
    perms      text[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX role_tenant_name_uniq ON public.role (tenant_id, lower(name));

CREATE TABLE public.member (
    id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id               uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
    auth_user_id            uuid UNIQUE,
    name                    text NOT NULL CONSTRAINT member_name_len CHECK (length(btrim(name)) BETWEEN 2 AND 100),
    email                   text NOT NULL CONSTRAINT member_email_check CHECK (email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'),
    role_id                 uuid NOT NULL REFERENCES public.role(id),
    grants                  text[] NOT NULL DEFAULT '{}',
    denies                  text[] NOT NULL DEFAULT '{}',
    title                   text CONSTRAINT member_title_len CHECK (length(title) <= 80),
    cost_rate_cents         bigint NOT NULL DEFAULT 0 CONSTRAINT member_cost_rate_check CHECK (cost_rate_cents >= 0),
    bill_rate_cents         bigint NOT NULL DEFAULT 0 CONSTRAINT member_bill_rate_check CHECK (bill_rate_cents >= 0),
    rate_currency           char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT member_rate_currency_check CHECK (rate_currency ~ '^[A-Z]{3}$'),
    weekly_capacity_minutes integer NOT NULL DEFAULT 2400 CONSTRAINT member_capacity_check CHECK (weekly_capacity_minutes BETWEEN 0 AND 4800),
    active                  boolean NOT NULL DEFAULT true,
    is_owner                boolean NOT NULL DEFAULT false,
    created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX member_tenant_email_uniq ON public.member (tenant_id, lower(email));
CREATE INDEX member_role_idx ON public.member (role_id);

-- ---------- ayudantes de RLS / RBAC (replican js/rbac.js) ----------
CREATE FUNCTION private.matches(p_pattern text, p_code text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT p_pattern = p_code OR p_pattern = '*'
        OR (right(p_pattern, 2) = ':*' AND split_part(p_code, ':', 1) = left(p_pattern, length(p_pattern) - 2))
$$;
CREATE FUNCTION private.covers(p_patterns text[], p_code text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT EXISTS (SELECT 1 FROM unnest(coalesce(p_patterns, '{}')) p WHERE private.matches(p, p_code))
$$;
-- ¿Se puede guardar en un rol o una excepción? (rbac.validPattern)
CREATE FUNCTION private.valid_pattern(p text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT p = '*' OR EXISTS (SELECT 1 FROM public.rbac_permission c WHERE c.code = p)
        OR (right(p, 2) = ':*' AND EXISTS (SELECT 1 FROM public.rbac_permission c WHERE c.module = left(p, length(p) - 2)))
$$;
-- Permisos efectivos (concretos, en el orden del catálogo): rol + grants − denies; gana deny; horas:view_all incluye horas:own (rbac.effective).
CREATE FUNCTION private.effective_perms(p_role text[], p_grants text[], p_denies text[]) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(array_agg(c.code ORDER BY c.sort), '{}') FROM public.rbac_permission c
     WHERE NOT private.covers(p_denies, c.code)
       AND (private.covers(coalesce(p_role, '{}') || coalesce(p_grants, '{}'), c.code)
            OR (c.code = 'horas:own' AND private.covers(coalesce(p_role, '{}') || coalesce(p_grants, '{}'), 'horas:view_all')
                AND NOT private.covers(p_denies, 'horas:view_all')))
$$;
CREATE FUNCTION private.member_perms(p_member uuid) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce((SELECT private.effective_perms(r.perms, m.grants, m.denies)
                       FROM public.member m JOIN public.role r ON r.id = m.role_id WHERE m.id = p_member), '{}')
$$;
-- La persona (member activo) de la sesión. Una cuenta de auth pertenece a una sola agencia (member.auth_user_id es único).
CREATE FUNCTION private.current_member() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT m.id FROM public.member m WHERE m.auth_user_id = auth.uid() AND m.active AND auth.uid() IS NOT NULL
$$;
CREATE FUNCTION private.current_tenant() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT m.tenant_id FROM public.member m WHERE m.auth_user_id = auth.uid() AND m.active AND auth.uid() IS NOT NULL
$$;
CREATE FUNCTION private.my_perms() RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT private.member_perms(private.current_member()) $$;
CREATE FUNCTION private.has_perm(p_code text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT p_code = ANY (private.my_perms()) $$;
-- ¿La escritura viene directo del navegador (PostgREST con el rol authenticated/anon) y no de una función de la base?
CREATE FUNCTION private.client_write() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT current_user IN ('authenticated', 'anon') AND coalesce(current_setting('growthfy.rpc', true), '') <> 'on' $$;
-- Marca/desmarca «esto lo hace una RPC» (solo dura la transacción; desde la API no se puede fijar).
CREATE FUNCTION private.rpc(p_on boolean) RETURNS void
LANGUAGE sql VOLATILE SET search_path = '' AS $$ SELECT set_config('growthfy.rpc', CASE WHEN p_on THEN 'on' ELSE '' END, true) $$;

ALTER TABLE public.role ALTER COLUMN tenant_id SET DEFAULT private.current_tenant();
ALTER TABLE public.member ALTER COLUMN tenant_id SET DEFAULT private.current_tenant();

CREATE TABLE public.tenant_settings (
    tenant_id            uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
    locale               text NOT NULL DEFAULT 'es-AR',
    currency             char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT settings_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    report_currency      char(3) NOT NULL DEFAULT 'USD' CONSTRAINT settings_report_currency_check CHECK (report_currency ~ '^[A-Z]{3}$'),
    timezone             text NOT NULL DEFAULT 'America/Argentina/Buenos_Aires',
    legal_name           text,
    cuit                 text CONSTRAINT settings_cuit_check CHECK (cuit IS NULL OR private.valid_cuit(cuit)),
    tax_condition        text CONSTRAINT settings_tax_condition_check CHECK (tax_condition IN ('RI', 'MONO', 'EXENTO')),
    address              text,
    city                 text,
    enabled_modules      text[],
    weekly_hours_default integer NOT NULL DEFAULT 40 CONSTRAINT settings_weekly_hours_check CHECK (weekly_hours_default BETWEEN 0 AND 80),
    alert_config         jsonb NOT NULL DEFAULT '{"burn_warn_pct":80,"burn_crit_pct":100,"invoice_overdue_grace_days":0,"timesheet_missing_days":2,"contract_notice_days":30,"adjust_notice_days":15}'::jsonb
                         CONSTRAINT settings_alert_config_check CHECK (jsonb_typeof(alert_config) = 'object'),
    onboarding_template  text[],
    created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.client (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    name          text NOT NULL CONSTRAINT client_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 160),
    legal_name    text,
    cuit          text CONSTRAINT client_cuit_check CHECK (cuit IS NULL OR (cuit ~ '^\d{11}$' AND private.valid_cuit(cuit))),
    tax_condition text NOT NULL DEFAULT 'RI' CONSTRAINT client_tax_condition_check CHECK (tax_condition IN ('RI', 'MONO', 'EXENTO', 'CF', 'EXTERIOR')),
    country       char(2) NOT NULL DEFAULT 'AR' CONSTRAINT client_country_check CHECK (country ~ '^[A-Z]{2}$'),
    currency      char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT client_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    status        text NOT NULL DEFAULT 'onboarding' CONSTRAINT client_status_check CHECK (status IN ('onboarding', 'active', 'paused', 'churned')),
    health        text NOT NULL DEFAULT 'good' CONSTRAINT client_health_check CHECK (health IN ('good', 'watch', 'risk')),
    owner_id      uuid REFERENCES public.member(id) ON DELETE SET NULL,
    industry      text,
    website       text,
    notes         text,
    started_on    date,
    churned_on    date,
    archived_at   timestamptz,
    is_internal   boolean NOT NULL DEFAULT false,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT client_churned_on_check CHECK (status <> 'churned' OR churned_on IS NOT NULL)
);
CREATE INDEX client_tenant_idx ON public.client (tenant_id, name);
CREATE UNIQUE INDEX client_one_internal ON public.client (tenant_id) WHERE is_internal;

CREATE TABLE public.contact (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id  uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    name       text NOT NULL CONSTRAINT contact_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 120),
    role       text,
    email      text,
    phone      text,
    whatsapp   boolean NOT NULL DEFAULT false,
    is_primary boolean NOT NULL DEFAULT false,
    notes      text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contact_client_idx ON public.contact (client_id);
CREATE UNIQUE INDEX contact_one_primary ON public.contact (client_id) WHERE is_primary;

CREATE TABLE public.client_access (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id   uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    platform    text NOT NULL CONSTRAINT client_access_platform_check CHECK (platform IN ('meta_bm', 'meta_ads', 'google_ads', 'ga4', 'gtm', 'search_console', 'tiktok_ads', 'linkedin_ads', 'cms', 'other')),
    account_ref text,
    status      text NOT NULL DEFAULT 'requested' CONSTRAINT client_access_status_check CHECK (status IN ('requested', 'granted', 'revoked')),
    granted_on  date,
    notes       text,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX client_access_client_idx ON public.client_access (client_id);

CREATE TABLE public.onboarding_item (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id  uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    title      text NOT NULL CONSTRAINT onboarding_title_len CHECK (length(btrim(title)) BETWEEN 1 AND 200),
    position   integer NOT NULL DEFAULT 0,
    done_at    timestamptz,
    done_by    uuid REFERENCES public.member(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX onboarding_item_client_idx ON public.onboarding_item (client_id, position);

CREATE TABLE public.activity (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id   uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    author_id   uuid DEFAULT private.current_member() REFERENCES public.member(id) ON DELETE SET NULL,
    kind        text NOT NULL DEFAULT 'note' CONSTRAINT activity_kind_check CHECK (kind IN ('note', 'call', 'meeting', 'email', 'whatsapp')),
    body        text NOT NULL CONSTRAINT activity_body_len CHECK (length(btrim(body)) BETWEEN 1 AND 4000),
    happened_at timestamptz NOT NULL DEFAULT now(),
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activity_client_idx ON public.activity (client_id, happened_at DESC);

CREATE TABLE public.project (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id            uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id            uuid NOT NULL REFERENCES public.client(id),
    name                 text NOT NULL CONSTRAINT project_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 160),
    kind                 text NOT NULL CONSTRAINT project_kind_check CHECK (kind IN ('retainer', 'one_off')),
    status               text NOT NULL DEFAULT 'active' CONSTRAINT project_status_check CHECK (status IN ('active', 'paused', 'done', 'cancelled')),
    currency             char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT project_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    fee_cents            bigint NOT NULL DEFAULT 0 CONSTRAINT project_fee_check CHECK (fee_cents >= 0),
    pricing              text NOT NULL DEFAULT 'fixed' CONSTRAINT project_pricing_check CHECK (pricing IN ('fixed', 'hourly', 'capped')),
    hourly_rate_cents    bigint CONSTRAINT project_hourly_rate_check CHECK (hourly_rate_cents >= 0),
    hours_budget_minutes integer CONSTRAINT project_hours_budget_check CHECK (hours_budget_minutes >= 0),
    rollover             text NOT NULL DEFAULT 'none' CONSTRAINT project_rollover_check CHECK (rollover IN ('none', 'next_month', 'capped')),
    rollover_cap_minutes integer CONSTRAINT project_rollover_cap_check CHECK (rollover_cap_minutes >= 0),
    adjust_index         text NOT NULL DEFAULT 'none' CONSTRAINT project_adjust_index_check CHECK (adjust_index IN ('none', 'ipc', 'usd', 'fixed_pct')),
    adjust_every_months  integer CONSTRAINT project_adjust_every_check CHECK (adjust_every_months BETWEEN 1 AND 36),
    adjust_pct           numeric(6,2),
    next_adjust_on       date,
    start_on             date NOT NULL DEFAULT CURRENT_DATE,
    end_on               date,
    owner_id             uuid REFERENCES public.member(id) ON DELETE SET NULL,
    archived_at          timestamptz,
    created_at           timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT project_retainer_fixed CHECK (kind <> 'retainer' OR pricing = 'fixed'),
    CONSTRAINT project_dates_check CHECK (end_on IS NULL OR end_on >= start_on),
    CONSTRAINT project_rollover_cap_required CHECK (rollover <> 'capped' OR rollover_cap_minutes IS NOT NULL),
    CONSTRAINT project_adjust_pct_required CHECK (adjust_index <> 'fixed_pct' OR adjust_pct IS NOT NULL),
    CONSTRAINT project_hourly_rate_required CHECK (pricing NOT IN ('hourly', 'capped') OR hourly_rate_cents IS NOT NULL)
);
CREATE INDEX project_tenant_idx ON public.project (tenant_id, client_id);

CREATE TABLE public.project_fee (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    project_id   uuid NOT NULL REFERENCES public.project(id) ON DELETE CASCADE,
    effective_on date NOT NULL CONSTRAINT project_fee_first_day CHECK (extract(day FROM effective_on) = 1),
    fee_cents    bigint NOT NULL CONSTRAINT project_fee_cents_check CHECK (fee_cents >= 0),
    reason       text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT project_fee_uniq UNIQUE (project_id, effective_on)
);

CREATE TABLE public.task (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    project_id       uuid REFERENCES public.project(id) ON DELETE CASCADE,
    client_id        uuid REFERENCES public.client(id) ON DELETE CASCADE,
    title            text NOT NULL CONSTRAINT task_title_len CHECK (length(btrim(title)) BETWEEN 1 AND 200),
    description      text,
    status           text NOT NULL DEFAULT 'pending' CONSTRAINT task_status_check CHECK (status IN ('pending', 'in_progress', 'review', 'done')),
    priority         text NOT NULL DEFAULT 'normal' CONSTRAINT task_priority_check CHECK (priority IN ('urgent', 'high', 'normal', 'low')),
    assigned_to      uuid REFERENCES public.member(id) ON DELETE SET NULL,
    start_date       date,
    end_date         date,
    estimate_minutes integer CONSTRAINT task_estimate_check CHECK (estimate_minutes >= 0),
    position         double precision NOT NULL DEFAULT 0,
    out_of_scope     boolean NOT NULL DEFAULT false,
    created_by       uuid DEFAULT private.current_member() REFERENCES public.member(id) ON DELETE SET NULL,
    done_at          timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT task_dates_check CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
);
CREATE INDEX task_tenant_idx ON public.task (tenant_id, status, position);
CREATE INDEX task_assigned_idx ON public.task (assigned_to);
CREATE INDEX task_project_idx ON public.task (project_id);

CREATE TABLE public.invoice (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id      uuid NOT NULL REFERENCES public.client(id),
    number         integer CONSTRAINT invoice_number_check CHECK (number > 0),
    status         text NOT NULL DEFAULT 'draft' CONSTRAINT invoice_status_check CHECK (status IN ('draft', 'issued', 'paid', 'void')),
    issue_date     date,
    due_date       date,
    currency       char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT invoice_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    fx_rate        numeric(18,6) CONSTRAINT invoice_fx_rate_check CHECK (fx_rate > 0),
    subtotal_cents bigint NOT NULL DEFAULT 0,
    tax_cents      bigint NOT NULL DEFAULT 0,
    total_cents    bigint NOT NULL DEFAULT 0,
    tax_pct        numeric(5,2) NOT NULL DEFAULT 21 CONSTRAINT invoice_tax_pct_check CHECK (tax_pct BETWEEN 0 AND 100),
    fiscal_type    text NOT NULL DEFAULT 'none' CONSTRAINT invoice_fiscal_type_check CHECK (fiscal_type IN ('A', 'B', 'C', 'E', 'none')),
    fiscal_number  text,
    cae            text,
    notes          text,
    paid_cents     bigint NOT NULL DEFAULT 0,
    paid_at        timestamptz,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT invoice_total_check CHECK (total_cents = subtotal_cents + tax_cents),
    CONSTRAINT invoice_number_when_issued CHECK (status = 'draft' OR (number IS NOT NULL AND issue_date IS NOT NULL AND fx_rate IS NOT NULL)),
    CONSTRAINT invoice_due_after_issue CHECK (due_date IS NULL OR issue_date IS NULL OR due_date >= issue_date)
);
CREATE UNIQUE INDEX invoice_tenant_number_uniq ON public.invoice (tenant_id, number) WHERE number IS NOT NULL;
CREATE INDEX invoice_tenant_idx ON public.invoice (tenant_id, status, due_date);
CREATE INDEX invoice_client_idx ON public.invoice (client_id);

CREATE TABLE public.expense (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id    uuid REFERENCES public.client(id),
    project_id   uuid REFERENCES public.project(id),
    kind         text NOT NULL DEFAULT 'other' CONSTRAINT expense_kind_check CHECK (kind IN ('freelancer', 'tool', 'ad_spend', 'other')),
    description  text NOT NULL CONSTRAINT expense_description_len CHECK (length(btrim(description)) BETWEEN 1 AND 300),
    supplier     text,
    date         date NOT NULL DEFAULT CURRENT_DATE,
    amount_cents bigint NOT NULL CONSTRAINT expense_amount_check CHECK (amount_cents > 0),
    currency     char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT expense_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    fx_rate      numeric(18,6) NOT NULL DEFAULT 1 CONSTRAINT expense_fx_rate_check CHECK (fx_rate > 0),
    pass_through boolean NOT NULL DEFAULT false,
    rebillable   boolean NOT NULL DEFAULT false,
    invoice_id   uuid REFERENCES public.invoice(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX expense_tenant_idx ON public.expense (tenant_id, date);
CREATE INDEX expense_client_idx ON public.expense (client_id);
CREATE INDEX expense_project_idx ON public.expense (project_id);

CREATE TABLE public.invoice_line (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    invoice_id   uuid NOT NULL REFERENCES public.invoice(id) ON DELETE CASCADE,
    description  text NOT NULL CONSTRAINT invoice_line_description_len CHECK (length(btrim(description)) BETWEEN 1 AND 300),
    quantity     numeric(12,2) NOT NULL DEFAULT 1 CONSTRAINT invoice_line_quantity_check CHECK (quantity > 0),
    unit_cents   bigint NOT NULL DEFAULT 0,
    amount_cents bigint NOT NULL DEFAULT 0,
    project_id   uuid REFERENCES public.project(id),
    period       date CONSTRAINT invoice_line_period_first_day CHECK (period IS NULL OR extract(day FROM period) = 1),
    expense_id   uuid REFERENCES public.expense(id) ON DELETE SET NULL,
    kind         text NOT NULL DEFAULT 'other' CONSTRAINT invoice_line_kind_check CHECK (kind IN ('fee', 'hours', 'expense', 'other')),
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT invoice_line_fee_needs_period CHECK (kind <> 'fee' OR (project_id IS NOT NULL AND period IS NOT NULL))
);
CREATE INDEX invoice_line_invoice_idx ON public.invoice_line (invoice_id);
CREATE INDEX invoice_line_project_period_idx ON public.invoice_line (project_id, period) WHERE kind = 'fee';

CREATE TABLE public.payment (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    invoice_id      uuid NOT NULL REFERENCES public.invoice(id),
    date            date NOT NULL DEFAULT CURRENT_DATE,
    amount_cents    bigint NOT NULL CONSTRAINT payment_amount_check CHECK (amount_cents > 0),
    currency        char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT payment_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    fx_rate         numeric(18,6) CONSTRAINT payment_fx_rate_check CHECK (fx_rate > 0),
    method          text NOT NULL DEFAULT 'transfer' CONSTRAINT payment_method_check CHECK (method IN ('transfer', 'cash', 'card', 'mercadopago', 'check', 'other')),
    reference       text,
    note            text,
    idempotency_key uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_invoice_idx ON public.payment (invoice_id);
CREATE INDEX payment_tenant_date_idx ON public.payment (tenant_id, date);

CREATE TABLE public.time_entry (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id       uuid NOT NULL DEFAULT private.current_member() REFERENCES public.member(id),
    project_id      uuid NOT NULL REFERENCES public.project(id),
    task_id         uuid REFERENCES public.task(id) ON DELETE SET NULL,
    date            date NOT NULL DEFAULT CURRENT_DATE,
    minutes         integer NOT NULL CONSTRAINT time_entry_minutes_check CHECK (minutes BETWEEN 1 AND 1440),
    billable        boolean NOT NULL DEFAULT true,
    note            text CONSTRAINT time_entry_note_len CHECK (length(note) <= 1000),
    cost_rate_cents bigint NOT NULL DEFAULT 0,
    bill_rate_cents bigint NOT NULL DEFAULT 0,
    rate_currency   char(3) NOT NULL DEFAULT 'ARS',
    invoice_id      uuid REFERENCES public.invoice(id) ON DELETE SET NULL,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX time_entry_tenant_date_idx ON public.time_entry (tenant_id, date);
CREATE INDEX time_entry_project_date_idx ON public.time_entry (project_id, date);
CREATE INDEX time_entry_member_date_idx ON public.time_entry (member_id, date);

CREATE TABLE public.fx_rate (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    currency   char(3) NOT NULL CONSTRAINT fx_rate_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    on_date    date NOT NULL,
    rate       numeric(18,6) NOT NULL CONSTRAINT fx_rate_rate_check CHECK (rate > 0),
    source     text NOT NULL DEFAULT 'manual' CONSTRAINT fx_rate_source_check CHECK (source IN ('BNA', 'MEP', 'manual')),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fx_rate_uniq UNIQUE (tenant_id, currency, on_date)
);

CREATE TABLE public.alert_state (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id     uuid NOT NULL DEFAULT private.current_member() REFERENCES public.member(id) ON DELETE CASCADE,
    event_key     text NOT NULL CONSTRAINT alert_state_key_len CHECK (length(event_key) BETWEEN 3 AND 200),
    read_at       timestamptz,
    snoozed_until timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT alert_state_uniq UNIQUE (member_id, event_key)
);

-- ---------- tablas internas (sin acceso desde la API) ----------
-- Numeración de facturas por agencia: una fila por tenant; el UPDATE de la fila serializa a quienes emiten a la vez.
CREATE TABLE private.invoice_counter (
    tenant_id   uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
    last_number integer NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);
-- Períodos de retainer facturados (equivale al índice único parcial de invoice_line(project_id, period) WHERE kind = 'fee'
-- de facturas no anuladas, que Postgres no puede expresar porque el estado está en invoice). Lo mantienen los disparadores.
CREATE TABLE private.billed_period (
    line_id    uuid PRIMARY KEY REFERENCES public.invoice_line(id) ON DELETE CASCADE,
    invoice_id uuid NOT NULL REFERENCES public.invoice(id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES public.project(id) ON DELETE CASCADE,
    period     date NOT NULL,
    CONSTRAINT billed_period_uniq UNIQUE (project_id, period)
);

-- ---------- lecturas para los disparadores que corren con los permisos de quien escribe (SECURITY INVOKER) ----------
-- Esos disparadores necesitan saber si la escritura viene del navegador (private.client_write), así que no pueden ser DEFINER;
-- lo que tienen que leer sin RLS (estado de una factura, tarifas de una persona) lo leen con estas funciones.
CREATE FUNCTION private.invoice_row(p_id uuid) RETURNS public.invoice
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT i.* FROM public.invoice i WHERE i.id = p_id $$;
CREATE FUNCTION private.invoice_subtotal(p_id uuid) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT coalesce(sum(l.amount_cents), 0)::bigint FROM public.invoice_line l WHERE l.invoice_id = p_id $$;
CREATE FUNCTION private.invoice_paid(p_id uuid) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT coalesce(sum(p.amount_cents), 0)::bigint FROM public.payment p WHERE p.invoice_id = p_id $$;
CREATE FUNCTION private.member_row(p_id uuid) RETURNS public.member
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT m.* FROM public.member m WHERE m.id = p_id $$;
CREATE FUNCTION private.project_client(p_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT p.client_id FROM public.project p WHERE p.id = p_id $$;
CREATE FUNCTION private.project_is_internal(p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce((SELECT c.is_internal FROM public.project p JOIN public.client c ON c.id = p.client_id WHERE p.id = p_id), false)
$$;
CREATE FUNCTION private.task_project(p_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT t.project_id FROM public.task t WHERE t.id = p_id $$;

-- ============================================================================================================ vista sin costos
-- member_public: todas las personas de la agencia, sin cost_rate_cents. La tabla member solo la ven completa finanzas:view o equipo:manage
-- (y cada uno su propia fila). La vista corre con los permisos de su dueño (sin la RLS de member) y filtra por agencia.
CREATE VIEW public.member_public WITH (security_barrier = true) AS
    SELECT m.id, m.tenant_id, m.auth_user_id, m.name, m.email, m.role_id, m.grants, m.denies, m.title, m.bill_rate_cents, m.rate_currency,
           m.weekly_capacity_minutes, m.active, m.is_owner, m.created_at
      FROM public.member m
     WHERE m.tenant_id = private.current_tenant();

-- ============================================================================================================ disparadores
-- ---------- FKs del mismo tenant ----------
-- Argumentos: 'columna:tabla' por cada referencia. Cada referencia no nula tiene que ser de la misma agencia que la fila.
CREATE FUNCTION private.same_tenant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_new jsonb := to_jsonb(NEW);
    v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
    v_col text; v_tab text; v_val uuid; v_ok boolean;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
        RAISE EXCEPTION 'No se puede pasar un registro a otra agencia.' USING ERRCODE = '42501';
    END IF;
    FOR i IN 0 .. TG_NARGS - 1 LOOP
        v_col := split_part(TG_ARGV[i], ':', 1);
        v_tab := split_part(TG_ARGV[i], ':', 2);
        v_val := (v_new ->> v_col)::uuid;
        CONTINUE WHEN v_val IS NULL;
        CONTINUE WHEN TG_OP = 'UPDATE' AND v_val IS NOT DISTINCT FROM (v_old ->> v_col)::uuid;
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE id = $1 AND tenant_id = $2)', v_tab) INTO v_ok USING v_val, NEW.tenant_id;
        IF NOT v_ok THEN
            RAISE EXCEPTION '% no existe en esta agencia.', CASE v_tab WHEN 'client' THEN 'El cliente' WHEN 'member' THEN 'La persona'
                WHEN 'project' THEN 'El proyecto' WHEN 'task' THEN 'La tarea' WHEN 'invoice' THEN 'La factura' WHEN 'expense' THEN 'El gasto'
                WHEN 'role' THEN 'El rol' ELSE 'El registro relacionado' END
                USING ERRCODE = '23503', DETAIL = v_col;
        END IF;
    END LOOP;
    RETURN NEW;
END $$;

CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.member FOR EACH ROW EXECUTE FUNCTION private.same_tenant('role_id:role');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.client FOR EACH ROW EXECUTE FUNCTION private.same_tenant('owner_id:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.contact FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.client_access FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.onboarding_item FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'done_by:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.activity FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'author_id:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.project FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'owner_id:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.project_fee FOR EACH ROW EXECUTE FUNCTION private.same_tenant('project_id:project');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.task FOR EACH ROW EXECUTE FUNCTION private.same_tenant('project_id:project', 'client_id:client', 'assigned_to:member', 'created_by:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.time_entry FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member', 'project_id:project', 'task_id:task', 'invoice_id:invoice');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.expense FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'project_id:project', 'invoice_id:invoice');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.invoice_line FOR EACH ROW EXECUTE FUNCTION private.same_tenant('invoice_id:invoice', 'project_id:project', 'expense_id:expense');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.payment FOR EACH ROW EXECUTE FUNCTION private.same_tenant('invoice_id:invoice');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.alert_state FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member');
CREATE TRIGGER a_same_tenant BEFORE UPDATE ON public.role FOR EACH ROW EXECUTE FUNCTION private.same_tenant();
CREATE TRIGGER a_same_tenant BEFORE UPDATE ON public.fx_rate FOR EACH ROW EXECUTE FUNCTION private.same_tenant();
CREATE TRIGGER a_same_tenant BEFORE UPDATE ON public.tenant_settings FOR EACH ROW EXECUTE FUNCTION private.same_tenant();

-- ---------- roles y personas ----------
-- Patrones válidos; quien creó la agencia conserva «*»; nadie se quita a sí mismo equipo:manage (mismos mensajes que js/modules/team.js).
CREATE FUNCTION private.role_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_bad text; v_me uuid := private.current_member();
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF EXISTS (SELECT 1 FROM public.member m WHERE m.role_id = OLD.id) AND EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = OLD.tenant_id) THEN
            RAISE EXCEPTION 'No se puede eliminar un rol que tiene personas asignadas: reasignalas antes.' USING ERRCODE = '23503';
        END IF;
        RETURN OLD;
    END IF;
    NEW.name := btrim(NEW.name);
    NEW.perms := coalesce(NEW.perms, '{}');
    SELECT p INTO v_bad FROM unnest(NEW.perms) p WHERE NOT private.valid_pattern(p) LIMIT 1;
    IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'Permiso desconocido: %', v_bad USING ERRCODE = '22023'; END IF;
    IF EXISTS (SELECT 1 FROM public.role r WHERE r.tenant_id = NEW.tenant_id AND lower(r.name) = lower(NEW.name) AND r.id <> NEW.id) THEN
        RAISE EXCEPTION 'Ya hay un rol con ese nombre.' USING ERRCODE = '23505';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NOT ('*' = ANY (NEW.perms)) AND EXISTS (SELECT 1 FROM public.member m WHERE m.role_id = NEW.id AND m.is_owner) THEN
            RAISE EXCEPTION 'Quien creó la agencia tiene que conservar un rol con todos los permisos («*»).' USING ERRCODE = '23514';
        END IF;
        IF v_me IS NOT NULL AND private.client_write() AND EXISTS (SELECT 1 FROM public.member m WHERE m.id = v_me AND m.role_id = NEW.id)
           AND 'equipo:manage' = ANY (private.effective_perms(OLD.perms, (SELECT grants FROM public.member WHERE id = v_me), (SELECT denies FROM public.member WHERE id = v_me)))
           AND NOT 'equipo:manage' = ANY (private.effective_perms(NEW.perms, (SELECT grants FROM public.member WHERE id = v_me), (SELECT denies FROM public.member WHERE id = v_me))) THEN
            RAISE EXCEPTION 'No podés quitarte a vos mismo el permiso de administrar el equipo.' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_role_guard BEFORE INSERT OR UPDATE OR DELETE ON public.role FOR EACH ROW EXECUTE FUNCTION private.role_guard();

CREATE FUNCTION private.member_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_bad text; v_me uuid := private.current_member(); v_role_perms text[];
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF NOT EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = OLD.tenant_id) THEN RETURN OLD; END IF;   -- se borra la agencia entera
        IF OLD.is_owner THEN RAISE EXCEPTION 'No se puede eliminar a quien creó la agencia.' USING ERRCODE = '23514'; END IF;
        IF OLD.id = v_me THEN RAISE EXCEPTION 'No podés eliminarte a vos mismo.' USING ERRCODE = '23514'; END IF;
        RETURN OLD;
    END IF;
    NEW.name := btrim(regexp_replace(NEW.name, '\s+', ' ', 'g'));
    NEW.email := lower(btrim(NEW.email));
    NEW.grants := coalesce(NEW.grants, '{}');
    NEW.denies := coalesce(NEW.denies, '{}');
    SELECT p INTO v_bad FROM unnest(NEW.grants || NEW.denies) p WHERE NOT private.valid_pattern(p) LIMIT 1;
    IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'Permiso desconocido: %', v_bad USING ERRCODE = '22023'; END IF;
    SELECT p INTO v_bad FROM unnest(NEW.grants) p WHERE p = ANY (NEW.denies) LIMIT 1;
    IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'El permiso % no puede estar agregado y quitado a la vez.', v_bad USING ERRCODE = '22023'; END IF;
    IF EXISTS (SELECT 1 FROM public.member m WHERE m.tenant_id = NEW.tenant_id AND m.email = NEW.email AND m.id <> NEW.id) THEN
        RAISE EXCEPTION 'Ya hay una persona con ese email.' USING ERRCODE = '23505';
    END IF;
    IF private.client_write() THEN
        IF TG_OP = 'INSERT' AND NEW.is_owner THEN RAISE EXCEPTION 'Solo create_agency marca a quien creó la agencia.' USING ERRCODE = '42501'; END IF;
        IF TG_OP = 'UPDATE' AND NEW.is_owner IS DISTINCT FROM OLD.is_owner THEN RAISE EXCEPTION 'No se puede cambiar quién creó la agencia.' USING ERRCODE = '42501'; END IF;
        IF NEW.auth_user_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id) THEN
            RAISE EXCEPTION 'La cuenta de acceso se vincula con la invitación (invite-member), no a mano.' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF NEW.is_owner THEN
        IF NOT NEW.active THEN RAISE EXCEPTION 'No se puede desactivar a quien creó la agencia.' USING ERRCODE = '23514'; END IF;
        SELECT perms INTO v_role_perms FROM public.role WHERE id = NEW.role_id;
        IF NOT ('*' = ANY (coalesce(v_role_perms, '{}'))) THEN
            RAISE EXCEPTION 'Quien creó la agencia tiene que conservar un rol con todos los permisos («*»).' USING ERRCODE = '23514';
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.id = v_me AND private.client_write()
       AND 'equipo:manage' = ANY (private.member_perms(OLD.id))
       AND NOT (NEW.active AND 'equipo:manage' = ANY (private.effective_perms((SELECT perms FROM public.role WHERE id = NEW.role_id), NEW.grants, NEW.denies))) THEN
        RAISE EXCEPTION 'No podés quitarte a vos mismo el permiso de administrar el equipo.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_member_guard BEFORE INSERT OR UPDATE OR DELETE ON public.member FOR EACH ROW EXECUTE FUNCTION private.member_guard();

-- ---------- clientes ----------
CREATE FUNCTION private.client_guard() RETURNS trigger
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
CREATE TRIGGER b_client_guard BEFORE INSERT OR UPDATE OR DELETE ON public.client FOR EACH ROW EXECUTE FUNCTION private.client_guard();

-- Plantilla de onboarding de fábrica (js/demo/seed.js → ONBOARDING_TEMPLATE).
CREATE FUNCTION private.default_onboarding_template() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT ARRAY['Kickoff con el cliente', 'Contrato y propuesta firmados', 'Accesos a Meta Business Manager', 'Accesos a Google Ads y GA4',
                 'Brief de marca y manual de estilo', 'Objetivos y KPIs acordados', 'Grupo de WhatsApp / canal de comunicación', 'Primer reporte agendado']
$$;
CREATE FUNCTION private.client_onboarding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tpl text[];
BEGIN
    IF NEW.is_internal THEN RETURN NEW; END IF;
    SELECT s.onboarding_template INTO v_tpl FROM public.tenant_settings s WHERE s.tenant_id = NEW.tenant_id;
    v_tpl := coalesce(v_tpl, private.default_onboarding_template());
    INSERT INTO public.onboarding_item (tenant_id, client_id, title, position)
    SELECT NEW.tenant_id, NEW.id, btrim(t), (o - 1)::int FROM unnest(v_tpl) WITH ORDINALITY AS x(t, o) WHERE btrim(coalesce(t, '')) <> '';
    RETURN NEW;
END $$;
CREATE TRIGGER c_client_onboarding AFTER INSERT ON public.client FOR EACH ROW EXECUTE FUNCTION private.client_onboarding();

-- Un solo contacto principal por cliente: marcar uno desmarca los otros.
CREATE FUNCTION private.contact_primary() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.is_primary AND (TG_OP = 'INSERT' OR NOT OLD.is_primary OR NEW.client_id <> OLD.client_id) THEN
        UPDATE public.contact SET is_primary = false WHERE client_id = NEW.client_id AND is_primary AND id <> NEW.id;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_contact_primary BEFORE INSERT OR UPDATE OF is_primary, client_id ON public.contact FOR EACH ROW EXECUTE FUNCTION private.contact_primary();

CREATE FUNCTION private.onboarding_done() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.done_at IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.done_at IS NULL) AND NEW.done_by IS NULL THEN NEW.done_by := private.current_member(); END IF;
    IF NEW.done_at IS NULL THEN NEW.done_by := NULL; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_onboarding_done BEFORE INSERT OR UPDATE ON public.onboarding_item FOR EACH ROW EXECUTE FUNCTION private.onboarding_done();

-- ---------- proyectos ----------
CREATE FUNCTION private.project_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.kind = 'retainer' THEN
        NEW.pricing := 'fixed';
    ELSE
        NEW.rollover := 'none'; NEW.rollover_cap_minutes := NULL;
    END IF;
    IF NEW.end_on IS NOT NULL AND NEW.end_on < NEW.start_on THEN
        RAISE EXCEPTION 'La fecha de fin no puede ser anterior a la de inicio.' USING ERRCODE = '23514';
    END IF;
    IF NEW.rollover = 'capped' AND NEW.rollover_cap_minutes IS NULL THEN
        RAISE EXCEPTION 'Indicá el tope de horas que pasan al mes siguiente.' USING ERRCODE = '23514';
    END IF;
    IF NEW.adjust_index = 'fixed_pct' AND NEW.adjust_pct IS NULL THEN
        RAISE EXCEPTION 'Indicá el porcentaje de ajuste.' USING ERRCODE = '23514';
    END IF;
    IF NEW.pricing IN ('hourly', 'capped') AND NEW.hourly_rate_cents IS NULL THEN
        RAISE EXCEPTION 'Indicá la tarifa por hora del proyecto.' USING ERRCODE = '23514';
    END IF;
    IF NEW.pricing = 'capped' AND NEW.hours_budget_minutes IS NULL THEN
        RAISE EXCEPTION 'Indicá el tope de horas del proyecto.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_project_guard BEFORE INSERT OR UPDATE ON public.project FOR EACH ROW EXECUTE FUNCTION private.project_guard();

-- Al crear un retainer: primera fila del historial de fees (día 1 del mes de start_on).
CREATE FUNCTION private.project_first_fee() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF NEW.kind = 'retainer' THEN
        INSERT INTO public.project_fee (tenant_id, project_id, effective_on, fee_cents, reason)
        VALUES (NEW.tenant_id, NEW.id, private.period_of(NEW.start_on), NEW.fee_cents, 'alta')
        ON CONFLICT (project_id, effective_on) DO NOTHING;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER c_project_first_fee AFTER INSERT ON public.project FOR EACH ROW EXECUTE FUNCTION private.project_first_fee();

CREATE FUNCTION private.project_fee_normalize() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.effective_on := private.period_of(NEW.effective_on);
    RETURN NEW;
END $$;
CREATE TRIGGER b_project_fee_normalize BEFORE INSERT OR UPDATE ON public.project_fee FOR EACH ROW EXECUTE FUNCTION private.project_fee_normalize();

-- ---------- tareas ----------
-- Sin tareas:manage, quien tiene la tarea asignada solo puede cambiar estado, orden y done_at.
CREATE FUNCTION private.task_assignee_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF private.client_write() AND NOT private.has_perm('tareas:manage')
       AND (to_jsonb(NEW) - ARRAY['status', 'position', 'done_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'position', 'done_at']) THEN
        RAISE EXCEPTION 'Solo podés cambiar el estado y el orden de tus tareas.' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_task_assignee_guard BEFORE UPDATE ON public.task FOR EACH ROW EXECUTE FUNCTION private.task_assignee_guard();

-- client_id sale del proyecto; done_at acompaña al estado.
CREATE FUNCTION private.task_fill() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    NEW.title := btrim(NEW.title);
    IF length(NEW.title) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'El título de la tarea necesita entre 1 y 200 caracteres.' USING ERRCODE = '23514'; END IF;
    IF NEW.start_date IS NOT NULL AND NEW.end_date IS NOT NULL AND NEW.end_date < NEW.start_date THEN
        RAISE EXCEPTION 'La fecha de fin no puede ser anterior a la de inicio.' USING ERRCODE = '23514';
    END IF;
    IF NEW.project_id IS NOT NULL THEN
        SELECT p.client_id INTO NEW.client_id FROM public.project p WHERE p.id = NEW.project_id AND p.tenant_id = NEW.tenant_id;
    END IF;
    IF NEW.status = 'done' THEN NEW.done_at := coalesce(NEW.done_at, now()); ELSE NEW.done_at := NULL; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER c_task_fill BEFORE INSERT OR UPDATE ON public.task FOR EACH ROW EXECUTE FUNCTION private.task_fill();

-- ---------- facturas ----------
-- Inserción: siempre borrador sin número. Actualización: el estado y el número solo los cambian las RPC; una factura emitida solo admite
-- cambios en los datos fiscales, notas y vencimiento. Los totales y lo cobrado se recalculan siempre desde líneas y cobros.
CREATE FUNCTION private.invoice_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_sub bigint; v_paid bigint;
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.status := 'draft'; NEW.number := NULL; NEW.paid_cents := 0; NEW.paid_at := NULL;
        NEW.subtotal_cents := 0; NEW.tax_cents := 0; NEW.total_cents := 0;
        RETURN NEW;
    END IF;
    IF private.client_write() THEN
        IF NEW.status IS DISTINCT FROM OLD.status OR NEW.number IS DISTINCT FROM OLD.number THEN
            RAISE EXCEPTION 'El estado y el número de una factura cambian solo al emitirla, anularla o cobrarla.' USING ERRCODE = '42501';
        END IF;
        IF OLD.status <> 'draft' AND (NEW.client_id, NEW.currency, NEW.fx_rate, NEW.tax_pct, NEW.issue_date)
                                     IS DISTINCT FROM (OLD.client_id, OLD.currency, OLD.fx_rate, OLD.tax_pct, OLD.issue_date) THEN
            RAISE EXCEPTION 'La factura ya está emitida: solo se pueden cambiar los datos fiscales, las notas y el vencimiento.' USING ERRCODE = '23514';
        END IF;
    END IF;
    v_sub := private.invoice_subtotal(NEW.id);
    v_paid := private.invoice_paid(NEW.id);
    NEW.subtotal_cents := v_sub;
    NEW.tax_cents := round(v_sub * NEW.tax_pct / 100);
    NEW.total_cents := NEW.subtotal_cents + NEW.tax_cents;
    NEW.paid_cents := v_paid;
    IF NEW.status IN ('issued', 'paid') THEN
        NEW.status := CASE WHEN v_paid >= NEW.total_cents THEN 'paid' ELSE 'issued' END;
    END IF;
    NEW.paid_at := CASE WHEN NEW.status = 'paid' THEN coalesce(OLD.paid_at, now()) END;
    RETURN NEW;
END $$;
CREATE TRIGGER b_invoice_biu BEFORE INSERT OR UPDATE ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.invoice_biu();

CREATE FUNCTION private.invoice_bd() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    -- (si se está borrando la agencia entera, la factura se va con ella)
    IF OLD.status <> 'draft' AND EXISTS (SELECT 1 FROM public.tenant t WHERE t.id = OLD.tenant_id) THEN
        RAISE EXCEPTION 'Solo se pueden borrar borradores; una factura emitida se anula.' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
END $$;
CREATE TRIGGER b_invoice_bd BEFORE DELETE ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.invoice_bd();

-- Al anular: se liberan el período facturado, los gastos re-facturados y las horas marcadas con esa factura.
CREATE FUNCTION private.invoice_released() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    IF NEW.status = 'void' AND OLD.status <> 'void' THEN
        DELETE FROM private.billed_period WHERE invoice_id = NEW.id;
        PERFORM private.rpc(true);
        UPDATE public.expense SET invoice_id = NULL WHERE invoice_id = NEW.id;
        UPDATE public.time_entry SET invoice_id = NULL WHERE invoice_id = NEW.id;
        PERFORM private.rpc(false);
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER c_invoice_released AFTER UPDATE OF status ON public.invoice FOR EACH ROW EXECUTE FUNCTION private.invoice_released();

-- Líneas: solo en borradores; importe = round(cantidad × unitario); el fee de un (proyecto, período) va en una sola factura no anulada.
CREATE FUNCTION private.invoice_line_biud() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_inv public.invoice; v_id uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;
BEGIN
    SELECT * INTO v_inv FROM public.invoice WHERE id = v_id;
    IF FOUND AND v_inv.status <> 'draft' THEN
        RAISE EXCEPTION 'La factura ya está emitida: sus líneas no se pueden cambiar.' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.invoice_id <> OLD.invoice_id THEN
        RAISE EXCEPTION 'Una línea no se puede pasar a otra factura.' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    NEW.amount_cents := round(NEW.quantity * NEW.unit_cents);
    IF NEW.kind = 'fee' THEN NEW.period := private.period_of(NEW.period); END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_invoice_line_biud BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_line FOR EACH ROW EXECUTE FUNCTION private.invoice_line_biud();

CREATE FUNCTION private.invoice_line_aiud() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_other record; v_exp public.expense; v_months text[] := ARRAY['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        DELETE FROM private.billed_period WHERE line_id = OLD.id;
        IF OLD.expense_id IS NOT NULL AND (TG_OP = 'DELETE' OR NEW.expense_id IS DISTINCT FROM OLD.expense_id) THEN
            UPDATE public.expense SET invoice_id = NULL WHERE id = OLD.expense_id AND invoice_id = OLD.invoice_id;
        END IF;
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        IF NEW.kind = 'fee' THEN
            SELECT b.invoice_id, i.number, i.status, p.name INTO v_other
              FROM private.billed_period b JOIN public.invoice i ON i.id = b.invoice_id JOIN public.project p ON p.id = b.project_id
             WHERE b.project_id = NEW.project_id AND b.period = NEW.period;
            IF FOUND THEN
                RAISE EXCEPTION 'El fee de % % de «%» ya está %.', v_months[extract(month FROM NEW.period)::int], extract(year FROM NEW.period)::int, v_other.name,
                    CASE WHEN v_other.number IS NULL THEN 'en un borrador de factura' ELSE 'facturado (factura N° ' || v_other.number || ')' END
                    USING ERRCODE = '23505';
            END IF;
            INSERT INTO private.billed_period (line_id, invoice_id, project_id, period) VALUES (NEW.id, NEW.invoice_id, NEW.project_id, NEW.period);
        END IF;
        IF NEW.expense_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.expense_id IS DISTINCT FROM OLD.expense_id) THEN
            SELECT * INTO v_exp FROM public.expense WHERE id = NEW.expense_id;
            IF v_exp.invoice_id IS NOT NULL AND v_exp.invoice_id <> NEW.invoice_id THEN
                RAISE EXCEPTION 'El gasto «%» ya está en otra factura.', v_exp.description USING ERRCODE = '23505';
            END IF;
            PERFORM private.rpc(true);
            UPDATE public.expense SET invoice_id = NEW.invoice_id WHERE id = NEW.expense_id;
            PERFORM private.rpc(false);
        END IF;
    END IF;
    UPDATE public.invoice SET subtotal_cents = subtotal_cents WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;
    RETURN NULL;
END $$;
CREATE TRIGGER c_invoice_line_aiud AFTER INSERT OR UPDATE OR DELETE ON public.invoice_line FOR EACH ROW EXECUTE FUNCTION private.invoice_line_aiud();

-- ---------- cobros ----------
-- Solo de facturas emitidas, en su moneda y sin pasar el saldo (la fila de la factura queda bloqueada: dos cobros a la vez no suman de más).
CREATE FUNCTION private.payment_bi() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_inv public.invoice; v_paid bigint; v_base text; v_bal bigint;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'Los cobros no se editan: borralo y registralo de nuevo.' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO v_inv FROM public.invoice WHERE id = NEW.invoice_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'La factura no existe.' USING ERRCODE = 'P0002'; END IF;
    IF v_inv.status = 'paid' THEN RAISE EXCEPTION 'La factura ya está cobrada.' USING ERRCODE = '23514'; END IF;
    IF v_inv.status <> 'issued' THEN RAISE EXCEPTION 'Solo se registran cobros de facturas emitidas.' USING ERRCODE = '23514'; END IF;
    SELECT coalesce(sum(amount_cents), 0) INTO v_paid FROM public.payment WHERE invoice_id = NEW.invoice_id;
    v_bal := v_inv.total_cents - v_paid;
    IF NEW.amount_cents IS NULL OR NEW.amount_cents <= 0 THEN RAISE EXCEPTION 'El importe del cobro tiene que ser mayor a cero.' USING ERRCODE = '22023'; END IF;
    IF NEW.amount_cents > v_bal THEN
        RAISE EXCEPTION 'El cobro supera el saldo de la factura (saldo: % %).', translate(to_char(v_bal / 100.0, 'FM999,999,999,999,990.00'), ',.', '.,'), v_inv.currency
            USING ERRCODE = '23514';
    END IF;
    NEW.currency := v_inv.currency;
    IF NEW.fx_rate IS NULL THEN
        SELECT s.currency INTO v_base FROM public.tenant_settings s WHERE s.tenant_id = NEW.tenant_id;
        NEW.fx_rate := coalesce(private.rate_on(NEW.tenant_id, NEW.currency, NEW.date, coalesce(v_base, 'ARS')), v_inv.fx_rate, 1);
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION private.payment_aid() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    UPDATE public.invoice SET paid_cents = paid_cents WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;
    RETURN NULL;
END $$;

-- ---------- tipos de cambio (los usan cobros, emisión y métricas) ----------
-- Cotización vigente: unidades de moneda base por 1 unidad de `currency` en `date` (agency.rateOn). Base = 1. Sin cotización → NULL.
CREATE FUNCTION private.rate_on(p_tenant uuid, p_currency text, p_date date, p_base text) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT CASE WHEN p_currency IS NULL OR p_currency = p_base THEN 1::numeric
           ELSE (SELECT r.rate FROM public.fx_rate r WHERE r.tenant_id = p_tenant AND r.currency = p_currency AND r.on_date <= p_date
                  ORDER BY r.on_date DESC LIMIT 1) END
$$;
-- Centavos de `from` a `to` con la moneda base como puente (agency.convert). Falta una cotización → NULL.
CREATE FUNCTION private.convert(p_tenant uuid, p_cents numeric, p_from text, p_to text, p_date date, p_base text) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE a numeric; b numeric;
BEGIN
    IF p_from = p_to THEN RETURN p_cents::bigint; END IF;
    a := private.rate_on(p_tenant, p_from, p_date, p_base);
    b := private.rate_on(p_tenant, p_to, p_date, p_base);
    IF a IS NULL OR b IS NULL OR b = 0 THEN RETURN NULL; END IF;
    RETURN round(p_cents * a / b)::bigint;
END $$;

CREATE TRIGGER b_payment_bi BEFORE INSERT OR UPDATE ON public.payment FOR EACH ROW EXECUTE FUNCTION private.payment_bi();
CREATE TRIGGER c_payment_aid AFTER INSERT OR DELETE ON public.payment FOR EACH ROW EXECUTE FUNCTION private.payment_aid();

-- ---------- horas ----------
-- Snapshot de tarifas de la persona al cargar; las horas facturadas (factura no anulada) no se cambian ni se borran;
-- quien no carga horas (facturacion:manage) solo puede marcar invoice_id.
CREATE FUNCTION private.time_entry_biud() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_m public.member; v_inv public.invoice; v_task_project uuid; v_me uuid := private.current_member(); v_writer boolean;
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.invoice_id IS NOT NULL THEN
        v_inv := private.invoice_row(OLD.invoice_id);
        IF v_inv.id IS NOT NULL AND v_inv.status <> 'void' AND private.client_write()
           AND (TG_OP = 'DELETE' OR (to_jsonb(NEW) - 'invoice_id') IS DISTINCT FROM (to_jsonb(OLD) - 'invoice_id') OR NOT private.has_perm('facturacion:manage')
                OR v_inv.status <> 'draft') THEN
            RAISE EXCEPTION 'Estas horas ya se facturaron (factura %): no se pueden cambiar ni borrar.', coalesce('N° ' || v_inv.number, 'en borrador')
                USING ERRCODE = '23514';
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;

    IF private.client_write() THEN
        v_writer := private.has_perm('horas:manage_all') OR (NEW.member_id = v_me AND private.has_perm('horas:own'));
        IF TG_OP = 'UPDATE' AND NOT (v_writer AND (OLD.member_id = v_me OR private.has_perm('horas:manage_all')))
           AND (to_jsonb(NEW) - 'invoice_id') IS DISTINCT FROM (to_jsonb(OLD) - 'invoice_id') THEN
            RAISE EXCEPTION 'Solo podés marcar estas horas como facturadas.' USING ERRCODE = '42501';
        END IF;
        IF NEW.invoice_id IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.invoice_id END) AND NOT private.has_perm('facturacion:manage') THEN
            RAISE EXCEPTION 'No tenés permiso para marcar horas como facturadas.' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF NEW.task_id IS NOT NULL THEN
        v_task_project := private.task_project(NEW.task_id);
        IF v_task_project IS NOT NULL AND v_task_project <> NEW.project_id THEN
            RAISE EXCEPTION 'La tarea es de otro proyecto.' USING ERRCODE = '23514';
        END IF;
    END IF;
    -- horas del cliente interno: nunca facturables (cuentan como capacidad usada no facturable)
    IF private.project_is_internal(NEW.project_id) THEN NEW.billable := false; END IF;
    IF TG_OP = 'INSERT' OR NEW.member_id <> OLD.member_id THEN
        v_m := private.member_row(NEW.member_id);
        NEW.cost_rate_cents := coalesce(v_m.cost_rate_cents, 0);
        NEW.bill_rate_cents := coalesce(v_m.bill_rate_cents, 0);
        NEW.rate_currency := coalesce(v_m.rate_currency, 'ARS');
    ELSE
        NEW.cost_rate_cents := OLD.cost_rate_cents; NEW.bill_rate_cents := OLD.bill_rate_cents; NEW.rate_currency := OLD.rate_currency;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_time_entry_biud BEFORE INSERT OR UPDATE OR DELETE ON public.time_entry FOR EACH ROW EXECUTE FUNCTION private.time_entry_biud();

-- ---------- gastos ----------
CREATE FUNCTION private.expense_biud() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_inv public.invoice;
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.invoice_id IS NOT NULL AND private.client_write() THEN
        v_inv := private.invoice_row(OLD.invoice_id);
        IF v_inv.id IS NOT NULL AND v_inv.status <> 'void' THEN
            RAISE EXCEPTION 'Este gasto ya se re-facturó (factura %): no se puede cambiar ni borrar.', coalesce('N° ' || v_inv.number, 'en borrador')
                USING ERRCODE = '23514';
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF private.client_write() AND NEW.invoice_id IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.invoice_id END) THEN
        RAISE EXCEPTION 'Un gasto se re-factura agregándolo a una factura, no a mano.' USING ERRCODE = '42501';
    END IF;
    IF NEW.project_id IS NOT NULL THEN
        NEW.client_id := private.project_client(NEW.project_id);
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_expense_biud BEFORE INSERT OR UPDATE OR DELETE ON public.expense FOR EACH ROW EXECUTE FUNCTION private.expense_biud();

-- ============================================================================================================ RLS
ALTER TABLE public.rbac_permission ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.role ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.onboarding_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_fee ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.time_entry ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_line ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fx_rate ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alert_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.invoice_counter ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.billed_period ENABLE ROW LEVEL SECURITY;

CREATE POLICY catalog_read ON public.rbac_permission FOR SELECT TO authenticated USING (true);

CREATE POLICY tenant_read ON public.tenant FOR SELECT TO authenticated USING (id = (SELECT private.current_tenant()));
CREATE POLICY tenant_update ON public.tenant FOR UPDATE TO authenticated
    USING (id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('agencia:manage')))
    WITH CHECK (id = (SELECT private.current_tenant()));

CREATE POLICY settings_read ON public.tenant_settings FOR SELECT TO authenticated USING (tenant_id = (SELECT private.current_tenant()));
CREATE POLICY settings_update ON public.tenant_settings FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('agencia:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()));

CREATE POLICY role_read ON public.role FOR SELECT TO authenticated USING (tenant_id = (SELECT private.current_tenant()));
CREATE POLICY role_write ON public.role FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('equipo:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('equipo:manage')));

-- member completo (con costos): finanzas:view, equipo:manage o la propia fila. El resto lee member_public.
CREATE POLICY member_read ON public.member FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('finanzas:view')) OR (SELECT private.has_perm('equipo:manage')) OR auth_user_id = (SELECT auth.uid())));
CREATE POLICY member_write ON public.member FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('equipo:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('equipo:manage')));

-- Tablas de un módulo: leer con <módulo>:view, escribir con <módulo>:manage.
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES ('client', 'clientes'), ('contact', 'clientes'), ('client_access', 'clientes'), ('onboarding_item', 'clientes'),
                                   ('activity', 'clientes'), ('project', 'proyectos'), ('project_fee', 'proyectos'), ('expense', 'gastos'),
                                   ('invoice', 'facturacion'), ('invoice_line', 'facturacion')) AS x(tab, module) LOOP
        EXECUTE format('CREATE POLICY module_read ON public.%I FOR SELECT TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(%L)))', r.tab, r.module || ':view');
        EXECUTE format('CREATE POLICY module_insert ON public.%I FOR INSERT TO authenticated WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(%L)))', r.tab, r.module || ':manage');
        EXECUTE format('CREATE POLICY module_update ON public.%I FOR UPDATE TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(%L))) WITH CHECK (tenant_id = (SELECT private.current_tenant()))', r.tab, r.module || ':manage');
        EXECUTE format('CREATE POLICY module_delete ON public.%I FOR DELETE TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(%L)))', r.tab, r.module || ':manage');
    END LOOP;
END $$;

-- Cobros: leer con facturacion:view; registrar y borrar con facturacion:manage (no se editan).
CREATE POLICY payment_read ON public.payment FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('facturacion:view')));
CREATE POLICY payment_insert ON public.payment FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('facturacion:manage')));
CREATE POLICY payment_delete ON public.payment FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('facturacion:manage')));

-- Tareas: tareas:view ve todas; sin él, solo las asignadas. tareas:manage crea, edita y borra; quien la tiene asignada la mueve (disparador).
CREATE POLICY task_read ON public.task FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('tareas:view')) OR assigned_to = (SELECT private.current_member())));
CREATE POLICY task_insert ON public.task FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('tareas:manage')));
CREATE POLICY task_update ON public.task FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('tareas:manage')) OR assigned_to = (SELECT private.current_member())))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('tareas:manage')) OR assigned_to = (SELECT private.current_member())));
CREATE POLICY task_delete ON public.task FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('tareas:manage')));

-- Horas: las propias con horas:own; las de todos con horas:view_all (leer) y horas:manage_all (escribir).
-- facturacion:manage puede además marcar invoice_id (el disparador no le deja cambiar nada más).
CREATE POLICY time_read ON public.time_entry FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('horas:view_all')) OR (member_id = (SELECT private.current_member()) AND (SELECT private.has_perm('horas:own')))));
CREATE POLICY time_insert ON public.time_entry FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('horas:manage_all')) OR (member_id = (SELECT private.current_member()) AND (SELECT private.has_perm('horas:own')))));
CREATE POLICY time_update ON public.time_entry FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('horas:manage_all')) OR (member_id = (SELECT private.current_member()) AND (SELECT private.has_perm('horas:own')))
                OR ((SELECT private.has_perm('facturacion:manage')) AND (SELECT private.has_perm('horas:view_all')))))
    WITH CHECK (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('horas:manage_all')) OR (member_id = (SELECT private.current_member()) AND (SELECT private.has_perm('horas:own')))
                OR (SELECT private.has_perm('facturacion:manage'))));
CREATE POLICY time_delete ON public.time_entry FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('horas:manage_all')) OR (member_id = (SELECT private.current_member()) AND (SELECT private.has_perm('horas:own')))));

-- Tipos de cambio: los lee toda la agencia (conversiones); los cargan agencia:manage, facturacion:manage o gastos:manage.
CREATE POLICY fx_read ON public.fx_rate FOR SELECT TO authenticated USING (tenant_id = (SELECT private.current_tenant()));
CREATE POLICY fx_write ON public.fx_rate FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('agencia:manage')) OR (SELECT private.has_perm('facturacion:manage')) OR (SELECT private.has_perm('gastos:manage'))))
    WITH CHECK (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('agencia:manage')) OR (SELECT private.has_perm('facturacion:manage')) OR (SELECT private.has_perm('gastos:manage'))));

-- Estado de alertas: cada persona, solo las suyas.
CREATE POLICY alert_state_own ON public.alert_state FOR ALL TO authenticated
    USING (member_id = (SELECT private.current_member()))
    WITH CHECK (member_id = (SELECT private.current_member()) AND tenant_id = (SELECT private.current_tenant()));

-- ============================================================================================================ permisos de tabla
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA private FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.rbac_permission, public.tenant, public.tenant_settings, public.role, public.member, public.member_public, public.client, public.contact,
                 public.client_access, public.onboarding_item, public.activity, public.project, public.project_fee, public.task, public.time_entry, public.expense,
                 public.invoice, public.invoice_line, public.payment, public.fx_rate, public.alert_state FROM anon';
        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA private FROM anon, authenticated';
    END IF;
END $$;
REVOKE ALL ON public.rbac_permission, public.tenant, public.tenant_settings, public.role, public.member, public.member_public, public.client, public.contact,
    public.client_access, public.onboarding_item, public.activity, public.project, public.project_fee, public.task, public.time_entry, public.expense,
    public.invoice, public.invoice_line, public.payment, public.fx_rate, public.alert_state FROM authenticated;
GRANT SELECT ON public.rbac_permission, public.member_public TO authenticated;
GRANT SELECT, UPDATE ON public.tenant, public.tenant_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.role, public.member, public.client, public.contact, public.client_access, public.onboarding_item,
    public.activity, public.project, public.project_fee, public.task, public.time_entry, public.expense, public.invoice, public.invoice_line,
    public.fx_rate, public.alert_state TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.payment TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL TABLES IN SCHEMA private TO service_role;

-- ============================================================================================================ permisos de funciones
-- Ninguna función para PUBLIC/anon. authenticated ejecuta solo los ayudantes que usan las políticas, los DEFAULT y las RPC.
DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'private' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION private.current_member(), private.current_tenant(), private.has_perm(text), private.my_perms(), private.client_write(),
    private.valid_cuit(text), private.today(text), private.period_of(date), private.add_months(date, int), private.period_end(date),
    private.matches(text, text), private.covers(text[], text), private.effective_perms(text[], text[], text[]), private.member_perms(uuid), private.valid_pattern(text),
    private.rpc(boolean), private.invoice_row(uuid), private.invoice_subtotal(uuid), private.invoice_paid(uuid), private.member_row(uuid),
    private.project_client(uuid), private.task_project(uuid), private.project_is_internal(uuid), private.rate_on(uuid, text, date, text),
    private.convert(uuid, numeric, text, text, date, text) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

COMMIT;
