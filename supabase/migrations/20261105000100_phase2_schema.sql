-- Growthfy · Fase 2, esquema (docs/DATA-MODEL.md → «Fase 2»): catálogo de permisos nuevo (crm:*, contenidos:*, capacidad:manage), roles de fábrica,
-- tablas deal, proposal, proposal_item, content_item, content_comment, share_link, kpi_snapshot, allocation, el cambio de activity
-- (client_id o deal_id), disparadores de reglas de negocio y RLS.
--
--  * El catálogo se vuelve a numerar para que el orden sea el de CATALOG en js/rbac.js (tests/rbac.test.mjs lee el último INSERT).
--  * Cada rol con `preset` suma los permisos nuevos que trae su preset en PRESETS (no se quita nada: si la agencia editó el rol, se respeta).
--  * Columnas que calcula la base: deal.probability (por etapa si no se tocó), won_at/lost_at, last_activity_at; proposal.number, totales,
--    estado y fechas (solo RPC); proposal_item.amount_cents; content_item estado y aprobación (solo set_content_status / portal);
--    share_link.token, view_count y last_viewed_at.
--  * Nada se le concede a `anon`.
-- Vuelta atrás: rollback/20261105000100_phase2_schema_drop.sql.

BEGIN;

-- ============================================================================================================ catálogo de permisos
-- Mismos códigos y mismo orden que CATALOG en js/rbac.js (lo verifica tests/rbac.test.mjs: gana el último INSERT de las migraciones).
UPDATE public.rbac_permission SET sort = sort + 1000;
INSERT INTO public.rbac_permission (code, module, label, sort) VALUES
    ('crm:view', 'crm', 'Ver oportunidades comerciales y propuestas', 1),
    ('crm:manage', 'crm', 'Gestionar oportunidades, crear y enviar propuestas', 2),
    ('clientes:view', 'clientes', 'Ver clientes, contactos y accesos', 3),
    ('clientes:manage', 'clientes', 'Crear y editar clientes, contactos, accesos y onboarding', 4),
    ('proyectos:view', 'proyectos', 'Ver proyectos y retainers', 5),
    ('proyectos:manage', 'proyectos', 'Crear y editar proyectos, fees y ajustes', 6),
    ('tareas:view', 'tareas', 'Ver todas las tareas', 7),
    ('tareas:manage', 'tareas', 'Crear, asignar y editar cualquier tarea', 8),
    ('contenidos:view', 'contenidos', 'Ver el calendario de contenidos', 9),
    ('contenidos:manage', 'contenidos', 'Crear y editar contenidos y pedir aprobación al cliente', 10),
    ('horas:own', 'horas', 'Cargar y editar sus propias horas', 11),
    ('horas:view_all', 'horas', 'Ver las horas de todo el equipo', 12),
    ('horas:manage_all', 'horas', 'Editar y borrar horas de cualquier persona', 13),
    ('gastos:view', 'gastos', 'Ver gastos', 14),
    ('gastos:manage', 'gastos', 'Cargar, editar y borrar gastos', 15),
    ('facturacion:view', 'facturacion', 'Ver facturas y cobros', 16),
    ('facturacion:manage', 'facturacion', 'Emitir facturas, anularlas y registrar cobros', 17),
    ('finanzas:view', 'finanzas', 'Ver MRR, márgenes, costos por hora y rentabilidad', 18),
    ('capacidad:manage', 'capacidad', 'Planificar horas del equipo por semana', 19),
    ('equipo:view', 'equipo', 'Ver el equipo y su capacidad', 20),
    ('equipo:manage', 'equipo', 'Invitar personas, asignar roles, permisos, costos y tarifas', 21),
    ('agencia:manage', 'agencia', 'Configurar la agencia (datos fiscales, moneda, alertas, módulos)', 22)
ON CONFLICT (code) DO UPDATE SET module = EXCLUDED.module, label = EXCLUDED.label, sort = EXCLUDED.sort;

-- Roles existentes con preset: suman lo nuevo de su preset (PRESETS de js/rbac.js), sin quitar nada.
UPDATE public.role r
   SET perms = r.perms || ARRAY(SELECT p FROM unnest(x.added) WITH ORDINALITY AS a(p, o) WHERE NOT p = ANY (r.perms) ORDER BY o)
  FROM (VALUES ('ACCOUNT', ARRAY['crm:*', 'contenidos:*', 'capacidad:manage']),
               ('SPECIALIST', ARRAY['contenidos:*']),
               ('FINANCE', ARRAY['crm:view']),
               ('VIEWER', ARRAY['crm:view', 'contenidos:view'])) AS x(preset, added)
 WHERE r.preset = x.preset AND NOT x.added <@ r.perms;

-- Alta de agencia con los roles de fábrica nuevos (mismo cuerpo que 20261104000200_rpc.sql; cambian los permisos de los presets).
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
        (v_tenant, 'Account manager', 'ACCOUNT', ARRAY['crm:*', 'clientes:*', 'proyectos:*', 'tareas:*', 'contenidos:*', 'horas:view_all', 'capacidad:manage', 'gastos:view', 'facturacion:view', 'equipo:view']),
        (v_tenant, 'Especialista', 'SPECIALIST', ARRAY['clientes:view', 'proyectos:view', 'tareas:view', 'contenidos:*', 'horas:own', 'equipo:view']),
        (v_tenant, 'Administración y finanzas', 'FINANCE', ARRAY['crm:view', 'clientes:view', 'proyectos:view', 'horas:view_all', 'gastos:*', 'facturacion:*', 'finanzas:view', 'equipo:view']),
        (v_tenant, 'Solo lectura', 'VIEWER', ARRAY['crm:view', 'clientes:view', 'proyectos:view', 'tareas:view', 'contenidos:view', 'equipo:view']);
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

-- ============================================================================================================ tablas
CREATE TABLE public.deal (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    title             text NOT NULL CONSTRAINT deal_title_len CHECK (length(btrim(title)) BETWEEN 2 AND 200),
    client_id         uuid REFERENCES public.client(id) ON DELETE SET NULL,
    company_name      text CONSTRAINT deal_company_len CHECK (length(company_name) <= 160),
    contact_name      text CONSTRAINT deal_contact_name_len CHECK (length(contact_name) <= 120),
    contact_email     text CONSTRAINT deal_contact_email_check CHECK (contact_email IS NULL OR contact_email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'),
    contact_phone     text CONSTRAINT deal_contact_phone_len CHECK (length(contact_phone) <= 40),
    source            text NOT NULL DEFAULT 'other' CONSTRAINT deal_source_check CHECK (source IN ('referral', 'web', 'ads', 'outbound', 'event', 'partner', 'other')),
    stage             text NOT NULL DEFAULT 'lead' CONSTRAINT deal_stage_check CHECK (stage IN ('lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost')),
    value_cents       bigint NOT NULL DEFAULT 0 CONSTRAINT deal_value_check CHECK (value_cents >= 0),
    currency          char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT deal_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    value_kind        text NOT NULL DEFAULT 'monthly' CONSTRAINT deal_value_kind_check CHECK (value_kind IN ('monthly', 'one_off')),
    probability       integer NOT NULL CONSTRAINT deal_probability_check CHECK (probability BETWEEN 0 AND 100),
    expected_close_on date,
    owner_id          uuid REFERENCES public.member(id) ON DELETE SET NULL,
    position          double precision NOT NULL DEFAULT 0,
    lost_reason       text CONSTRAINT deal_lost_reason_len CHECK (length(lost_reason) <= 500),
    won_at            timestamptz,
    lost_at           timestamptz,
    last_activity_at  timestamptz,
    notes             text CONSTRAINT deal_notes_len CHECK (length(notes) <= 4000),
    archived_at       timestamptz,
    created_at        timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT deal_company_required CHECK (client_id IS NOT NULL OR company_name IS NOT NULL),
    CONSTRAINT deal_lost_reason_required CHECK (stage <> 'lost' OR lost_reason IS NOT NULL)
);
CREATE INDEX deal_tenant_idx ON public.deal (tenant_id, stage, position);
CREATE INDEX deal_client_idx ON public.deal (client_id);

-- activity: de un cliente, de una oportunidad o de las dos (al ganarla con cliente se completa client_id y quedan con los dos)
ALTER TABLE public.activity ALTER COLUMN client_id DROP NOT NULL;
ALTER TABLE public.activity ADD COLUMN deal_id uuid REFERENCES public.deal(id) ON DELETE SET NULL;
ALTER TABLE public.activity ADD CONSTRAINT activity_one_parent CHECK (num_nonnulls(client_id, deal_id) >= 1);
CREATE INDEX activity_deal_idx ON public.activity (deal_id, happened_at DESC) WHERE deal_id IS NOT NULL;

CREATE TABLE public.proposal (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    deal_id           uuid REFERENCES public.deal(id) ON DELETE SET NULL,
    client_id         uuid REFERENCES public.client(id) ON DELETE SET NULL,
    number            integer NOT NULL CONSTRAINT proposal_number_check CHECK (number > 0),
    title             text NOT NULL CONSTRAINT proposal_title_len CHECK (length(btrim(title)) BETWEEN 1 AND 200),
    status            text NOT NULL DEFAULT 'draft' CONSTRAINT proposal_status_check CHECK (status IN ('draft', 'sent', 'viewed', 'accepted', 'rejected', 'expired')),
    currency          char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT proposal_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    valid_until       date,
    intro             text CONSTRAINT proposal_intro_len CHECK (length(intro) <= 20000),
    terms             text CONSTRAINT proposal_terms_len CHECK (length(terms) <= 20000),
    tax_pct           numeric(5,2) NOT NULL DEFAULT 0 CONSTRAINT proposal_tax_pct_check CHECK (tax_pct BETWEEN 0 AND 100),
    monthly_cents     bigint NOT NULL DEFAULT 0,
    one_off_cents     bigint NOT NULL DEFAULT 0,
    sent_at           timestamptz,
    viewed_at         timestamptz,
    accepted_at       timestamptz,
    rejected_at       timestamptz,
    accepted_by_name  text CONSTRAINT proposal_accepted_name_len CHECK (length(accepted_by_name) <= 120),
    accepted_by_email text CONSTRAINT proposal_accepted_email_len CHECK (length(accepted_by_email) <= 200),
    reject_reason     text CONSTRAINT proposal_reject_reason_len CHECK (length(reject_reason) <= 2000),
    converted_at      timestamptz,
    created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX proposal_tenant_number_uniq ON public.proposal (tenant_id, number);
CREATE INDEX proposal_deal_idx ON public.proposal (deal_id);
CREATE INDEX proposal_client_idx ON public.proposal (client_id);

CREATE TABLE public.proposal_item (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    proposal_id         uuid NOT NULL REFERENCES public.proposal(id) ON DELETE CASCADE,
    position            integer NOT NULL DEFAULT 0,
    kind                text NOT NULL DEFAULT 'retainer' CONSTRAINT proposal_item_kind_check CHECK (kind IN ('retainer', 'one_off')),
    title               text NOT NULL CONSTRAINT proposal_item_title_len CHECK (length(btrim(title)) BETWEEN 1 AND 160),
    description         text CONSTRAINT proposal_item_description_len CHECK (length(description) <= 4000),
    quantity            numeric(12,2) NOT NULL DEFAULT 1 CONSTRAINT proposal_item_quantity_check CHECK (quantity > 0),
    unit_cents          bigint NOT NULL DEFAULT 0 CONSTRAINT proposal_item_unit_check CHECK (unit_cents >= 0),
    amount_cents        bigint NOT NULL DEFAULT 0,
    hours_minutes       integer CONSTRAINT proposal_item_hours_check CHECK (hours_minutes >= 0),
    rollover            text NOT NULL DEFAULT 'none' CONSTRAINT proposal_item_rollover_check CHECK (rollover IN ('none', 'next_month', 'capped')),
    adjust_index        text NOT NULL DEFAULT 'none' CONSTRAINT proposal_item_adjust_index_check CHECK (adjust_index IN ('none', 'ipc', 'usd')),
    adjust_every_months integer CONSTRAINT proposal_item_adjust_every_check CHECK (adjust_every_months BETWEEN 1 AND 36),
    duration_months     integer CONSTRAINT proposal_item_duration_check CHECK (duration_months BETWEEN 1 AND 120),
    created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX proposal_item_proposal_idx ON public.proposal_item (proposal_id, position);

CREATE TABLE public.content_item (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id         uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id         uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    project_id        uuid REFERENCES public.project(id) ON DELETE SET NULL,
    title             text NOT NULL CONSTRAINT content_title_len CHECK (length(btrim(title)) BETWEEN 1 AND 200),
    channel           text NOT NULL DEFAULT 'instagram' CONSTRAINT content_channel_check CHECK (channel IN ('instagram', 'facebook', 'tiktok', 'linkedin', 'x', 'youtube', 'blog', 'email', 'ads', 'other')),
    format            text NOT NULL DEFAULT 'post' CONSTRAINT content_format_check CHECK (format IN ('post', 'carousel', 'reel', 'story', 'video', 'article', 'newsletter', 'ad', 'other')),
    publish_on        date,
    publish_time      time,
    status            text NOT NULL DEFAULT 'idea' CONSTRAINT content_status_check CHECK (status IN ('idea', 'in_progress', 'internal_review', 'client_review', 'changes_requested', 'approved', 'scheduled', 'published')),
    copy              text CONSTRAINT content_copy_len CHECK (length(copy) <= 10000),
    asset_url         text CONSTRAINT content_asset_https CHECK (asset_url IS NULL OR (asset_url ~ '^https://' AND length(asset_url) <= 2000)),
    assigned_to       uuid REFERENCES public.member(id) ON DELETE SET NULL,
    task_id           uuid REFERENCES public.task(id) ON DELETE SET NULL,
    sent_to_client_at timestamptz,
    approved_at       timestamptz,
    approved_by_name  text CONSTRAINT content_approved_by_len CHECK (length(approved_by_name) <= 120),
    published_url     text CONSTRAINT content_published_https CHECK (published_url IS NULL OR (published_url ~ '^https://' AND length(published_url) <= 2000)),
    created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX content_item_tenant_idx ON public.content_item (tenant_id, publish_on);
CREATE INDEX content_item_client_idx ON public.content_item (client_id, status);
CREATE INDEX content_item_assigned_idx ON public.content_item (assigned_to);

CREATE TABLE public.content_comment (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    content_item_id uuid NOT NULL REFERENCES public.content_item(id) ON DELETE CASCADE,
    member_id       uuid DEFAULT private.current_member() REFERENCES public.member(id) ON DELETE SET NULL,
    author_name     text NOT NULL CONSTRAINT content_comment_author_len CHECK (length(btrim(author_name)) BETWEEN 1 AND 120),
    kind            text NOT NULL DEFAULT 'comment' CONSTRAINT content_comment_kind_check CHECK (kind IN ('comment', 'approval', 'changes')),
    body            text CONSTRAINT content_comment_body_len CHECK (length(body) <= 2000),
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT content_comment_body_required CHECK (kind = 'approval' OR length(btrim(coalesce(body, ''))) > 0)
);
CREATE INDEX content_comment_item_idx ON public.content_comment (content_item_id, created_at);

CREATE TABLE public.share_link (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    kind           text NOT NULL CONSTRAINT share_link_kind_check CHECK (kind IN ('proposal', 'content', 'portal')),
    client_id      uuid REFERENCES public.client(id) ON DELETE CASCADE,
    proposal_id    uuid REFERENCES public.proposal(id) ON DELETE CASCADE,
    token          text NOT NULL UNIQUE CONSTRAINT share_link_token_check CHECK (token ~ '^[A-Za-z0-9_-]{32,100}$'),
    label          text CONSTRAINT share_link_label_len CHECK (length(label) <= 120),
    expires_at     timestamptz,
    revoked_at     timestamptz,
    last_viewed_at timestamptz,
    view_count     integer NOT NULL DEFAULT 0 CONSTRAINT share_link_view_count_check CHECK (view_count >= 0),
    created_by     uuid DEFAULT private.current_member() REFERENCES public.member(id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT share_link_target CHECK (CASE kind WHEN 'proposal' THEN proposal_id IS NOT NULL ELSE client_id IS NOT NULL AND proposal_id IS NULL END)
);
CREATE INDEX share_link_tenant_idx ON public.share_link (tenant_id, kind);
CREATE INDEX share_link_proposal_idx ON public.share_link (proposal_id);
CREATE INDEX share_link_client_idx ON public.share_link (client_id);

CREATE TABLE public.kpi_snapshot (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    client_id     uuid NOT NULL REFERENCES public.client(id) ON DELETE CASCADE,
    period        date NOT NULL CONSTRAINT kpi_period_first_day CHECK (extract(day FROM period) = 1),
    channel       text NOT NULL CONSTRAINT kpi_channel_check CHECK (channel IN ('meta', 'google', 'tiktok', 'linkedin', 'seo', 'email', 'other')),
    spend_cents   bigint CONSTRAINT kpi_spend_check CHECK (spend_cents >= 0),
    currency      char(3) NOT NULL DEFAULT 'ARS' CONSTRAINT kpi_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
    impressions   bigint CONSTRAINT kpi_impressions_check CHECK (impressions >= 0),
    clicks        bigint CONSTRAINT kpi_clicks_check CHECK (clicks >= 0),
    leads         integer CONSTRAINT kpi_leads_check CHECK (leads >= 0),
    conversions   integer CONSTRAINT kpi_conversions_check CHECK (conversions >= 0),
    revenue_cents bigint CONSTRAINT kpi_revenue_check CHECK (revenue_cents >= 0),
    notes         text CONSTRAINT kpi_notes_len CHECK (length(notes) <= 1000),
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT kpi_snapshot_uniq UNIQUE (client_id, period, channel)
);

CREATE TABLE public.allocation (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id  uuid NOT NULL DEFAULT private.current_tenant() REFERENCES public.tenant(id) ON DELETE CASCADE,
    member_id  uuid NOT NULL REFERENCES public.member(id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES public.project(id) ON DELETE CASCADE,
    week_start date NOT NULL CONSTRAINT allocation_week_monday CHECK (extract(isodow FROM week_start) = 1),
    minutes    integer NOT NULL CONSTRAINT allocation_minutes_check CHECK (minutes BETWEEN 0 AND 10080),
    note       text CONSTRAINT allocation_note_len CHECK (length(note) <= 500),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT allocation_uniq UNIQUE (member_id, project_id, week_start)
);
CREATE INDEX allocation_tenant_week_idx ON public.allocation (tenant_id, week_start);

-- ---------- tablas internas (sin acceso desde la API) ----------
-- Numeración de propuestas por agencia (igual que invoice_counter: la fila bloqueada serializa a quienes crean a la vez).
CREATE TABLE private.proposal_counter (
    tenant_id   uuid PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
    last_number integer NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);
-- Acciones hechas desde un link público (portal_act): límite de 30 por hora por link.
CREATE TABLE private.portal_action (
    id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    link_id uuid NOT NULL REFERENCES public.share_link(id) ON DELETE CASCADE,
    action  text NOT NULL,
    at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX portal_action_link_idx ON private.portal_action (link_id, at);

-- ============================================================================================================ ayudantes
CREATE OR REPLACE FUNCTION private.stage_probability(p_stage text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
    SELECT CASE p_stage WHEN 'lead' THEN 10 WHEN 'qualified' THEN 25 WHEN 'proposal' THEN 50 WHEN 'negotiation' THEN 75 WHEN 'won' THEN 100 ELSE 0 END
$$;
-- 32 bytes en base64url (43 caracteres) a partir de tres UUID v4 (366 bits aleatorios del generador del servidor) pasados por SHA-256.
CREATE OR REPLACE FUNCTION private.new_token() RETURNS text
LANGUAGE sql VOLATILE SET search_path = '' AS $$
    SELECT rtrim(translate(encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text || gen_random_uuid()::text || clock_timestamp()::text, 'UTF8')), 'base64'), '+/', '-_'), '=')
$$;
-- ¿Quien llama tiene el permiso de ese tipo de link? (proposal → crm, content → contenidos, portal → clientes)
CREATE OR REPLACE FUNCTION private.share_perm(p_kind text, p_action text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT private.has_perm(CASE p_kind WHEN 'proposal' THEN 'crm' WHEN 'content' THEN 'contenidos' WHEN 'portal' THEN 'clientes' ELSE 'x' END || ':' || p_action)
$$;
CREATE OR REPLACE FUNCTION private.deal_client(p_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT d.client_id FROM public.deal d WHERE d.id = p_id $$;
CREATE OR REPLACE FUNCTION private.proposal_row(p_id uuid) RETURNS public.proposal
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT p.* FROM public.proposal p WHERE p.id = p_id $$;
CREATE OR REPLACE FUNCTION private.proposal_sum(p_id uuid, p_kind text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT coalesce(sum(i.amount_cents), 0)::bigint FROM public.proposal_item i WHERE i.proposal_id = p_id AND i.kind = p_kind
$$;
CREATE OR REPLACE FUNCTION private.content_row(p_id uuid) RETURNS public.content_item
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT c.* FROM public.content_item c WHERE c.id = p_id $$;
CREATE OR REPLACE FUNCTION private.client_is_internal(p_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ SELECT coalesce((SELECT c.is_internal FROM public.client c WHERE c.id = p_id), false) $$;
-- Siguiente número de propuesta de la agencia (concurrencia segura: la fila del contador queda bloqueada hasta el fin de la transacción).
CREATE OR REPLACE FUNCTION private.next_proposal_number(p_tenant uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer;
BEGIN
    IF current_setting('role', true) IN ('authenticated', 'anon') AND p_tenant IS DISTINCT FROM private.current_tenant() THEN
        RAISE EXCEPTION 'No tenés permiso para crear propuestas en otra agencia.' USING ERRCODE = '42501';
    END IF;
    INSERT INTO private.proposal_counter AS c (tenant_id, last_number)
    VALUES (p_tenant, coalesce((SELECT max(p.number) FROM public.proposal p WHERE p.tenant_id = p_tenant), 0) + 1)
    ON CONFLICT (tenant_id) DO UPDATE SET last_number = c.last_number + 1
    RETURNING last_number INTO v_n;
    RETURN v_n;
END $$;

-- ============================================================================================================ disparadores
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.deal FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'owner_id:member');
DROP TRIGGER a_same_tenant ON public.activity;
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.activity FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'deal_id:deal', 'author_id:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.proposal FOR EACH ROW EXECUTE FUNCTION private.same_tenant('deal_id:deal', 'client_id:client');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.proposal_item FOR EACH ROW EXECUTE FUNCTION private.same_tenant('proposal_id:proposal');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.content_item FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'project_id:project', 'assigned_to:member', 'task_id:task');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.content_comment FOR EACH ROW EXECUTE FUNCTION private.same_tenant('content_item_id:content_item', 'member_id:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.share_link FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client', 'proposal_id:proposal', 'created_by:member');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.kpi_snapshot FOR EACH ROW EXECUTE FUNCTION private.same_tenant('client_id:client');
CREATE TRIGGER a_same_tenant BEFORE INSERT OR UPDATE ON public.allocation FOR EACH ROW EXECUTE FUNCTION private.same_tenant('member_id:member', 'project_id:project');

-- ---------- oportunidades ----------
-- Probabilidad por etapa si no se tocó; won_at / lost_at con la etapa; perder exige motivo; last_activity_at lo mantiene la base.
CREATE OR REPLACE FUNCTION private.deal_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.title := btrim(NEW.title);
    NEW.company_name := nullif(btrim(NEW.company_name), '');
    NEW.lost_reason := nullif(btrim(NEW.lost_reason), '');
    IF length(NEW.title) < 2 THEN RAISE EXCEPTION 'Escribí el título de la oportunidad (al menos 2 caracteres).' USING ERRCODE = '23514'; END IF;
    IF length(NEW.title) > 200 THEN RAISE EXCEPTION 'El título puede tener hasta 200 caracteres.' USING ERRCODE = '23514'; END IF;
    IF NEW.client_id IS NULL AND NEW.company_name IS NULL THEN
        RAISE EXCEPTION 'Elegí un cliente existente o escribí el nombre de la empresa.' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.probability := coalesce(NEW.probability, private.stage_probability(NEW.stage));
        IF private.client_write() THEN NEW.last_activity_at := NULL; END IF;
    ELSE
        -- (crm.probabilityFor) ganada = 100 y perdida = 0; en las demás, la de la etapa si no se había tocado
        IF NEW.stage <> OLD.stage AND NEW.stage IN ('won', 'lost') THEN
            NEW.probability := private.stage_probability(NEW.stage);
        ELSIF NEW.stage <> OLD.stage AND NEW.probability IS NOT DISTINCT FROM OLD.probability AND OLD.probability = private.stage_probability(OLD.stage) THEN
            NEW.probability := private.stage_probability(NEW.stage);
        END IF;
        NEW.probability := coalesce(NEW.probability, private.stage_probability(NEW.stage));
        IF private.client_write() THEN NEW.last_activity_at := OLD.last_activity_at; END IF;
    END IF;
    IF NEW.stage = 'won' THEN
        IF TG_OP = 'INSERT' THEN NEW.won_at := coalesce(NEW.won_at, now());
        ELSIF OLD.stage <> 'won' THEN NEW.won_at := now(); END IF;
        NEW.lost_at := NULL; NEW.lost_reason := NULL;
    ELSIF NEW.stage = 'lost' THEN
        IF NEW.lost_reason IS NULL THEN RAISE EXCEPTION 'Para marcarla como perdida indicá el motivo.' USING ERRCODE = '23514'; END IF;
        IF TG_OP = 'INSERT' THEN NEW.lost_at := coalesce(NEW.lost_at, now());
        ELSIF OLD.stage <> 'lost' THEN NEW.lost_at := now(); END IF;
        NEW.won_at := NULL;
    ELSE
        NEW.won_at := NULL; NEW.lost_at := NULL; NEW.lost_reason := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_deal_biu BEFORE INSERT OR UPDATE ON public.deal FOR EACH ROW EXECUTE FUNCTION private.deal_biu();

-- Al borrar una oportunidad, sus actividades sin cliente se borran con ella (las que también son de un cliente quedan en su historial).
CREATE OR REPLACE FUNCTION private.deal_bd() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    PERFORM set_config('growthfy.deal_deleting', OLD.id::text, true);   -- (activity_deal_touch no toca la fila que se está borrando)
    DELETE FROM public.activity a WHERE a.deal_id = OLD.id AND a.client_id IS NULL;
    PERFORM set_config('growthfy.deal_deleting', '', true);
    RETURN OLD;
END $$;
CREATE TRIGGER b_deal_bd BEFORE DELETE ON public.deal FOR EACH ROW EXECUTE FUNCTION private.deal_bd();

-- La última actividad de una oportunidad (máximo happened_at de sus actividades).
CREATE OR REPLACE FUNCTION private.activity_deal_touch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
    FOR v_id IN SELECT DISTINCT x FROM unnest(ARRAY[CASE WHEN TG_OP <> 'DELETE' THEN NEW.deal_id END, CASE WHEN TG_OP <> 'INSERT' THEN OLD.deal_id END]) x
                  WHERE x IS NOT NULL AND x::text IS DISTINCT FROM nullif(current_setting('growthfy.deal_deleting', true), '') LOOP
        UPDATE public.deal d SET last_activity_at = (SELECT max(a.happened_at) FROM public.activity a WHERE a.deal_id = v_id) WHERE d.id = v_id;
    END LOOP;
    RETURN NULL;
END $$;
CREATE TRIGGER c_activity_deal_touch AFTER INSERT OR UPDATE OF deal_id, happened_at OR DELETE ON public.activity FOR EACH ROW EXECUTE FUNCTION private.activity_deal_touch();

-- ---------- propuestas ----------
-- Número correlativo al crear; client_id del deal si falta; estado, fechas y totales solo los cambia la base (RPC);
-- una propuesta enviada solo admite cambiar valid_until (para otra versión: duplicate_proposal).
CREATE OR REPLACE FUNCTION private.proposal_biud() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'draft' AND private.client_write() THEN
            RAISE EXCEPTION 'Solo se pueden borrar propuestas en borrador.' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;
    NEW.title := btrim(NEW.title);
    IF NEW.client_id IS NULL AND NEW.deal_id IS NOT NULL THEN NEW.client_id := private.deal_client(NEW.deal_id); END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.number := private.next_proposal_number(NEW.tenant_id);
        IF private.client_write() THEN
            NEW.status := 'draft'; NEW.sent_at := NULL; NEW.viewed_at := NULL; NEW.accepted_at := NULL; NEW.rejected_at := NULL;
            NEW.accepted_by_name := NULL; NEW.accepted_by_email := NULL; NEW.reject_reason := NULL; NEW.converted_at := NULL;
        END IF;
        NEW.monthly_cents := 0; NEW.one_off_cents := 0;
        RETURN NEW;
    END IF;
    IF private.client_write() THEN
        IF NEW.status IS DISTINCT FROM OLD.status OR NEW.number IS DISTINCT FROM OLD.number THEN
            RAISE EXCEPTION 'El estado y el número de una propuesta cambian solo al enviarla, aceptarla o rechazarla.' USING ERRCODE = '42501';
        END IF;
        IF OLD.status <> 'draft' AND (NEW.title, NEW.intro, NEW.terms, NEW.tax_pct, NEW.currency, NEW.deal_id, NEW.client_id)
                                     IS DISTINCT FROM (OLD.title, OLD.intro, OLD.terms, OLD.tax_pct, OLD.currency, OLD.deal_id, OLD.client_id) THEN
            RAISE EXCEPTION 'La propuesta ya se envió: duplicala para hacer una versión nueva.' USING ERRCODE = '23514';
        END IF;
        NEW.sent_at := OLD.sent_at; NEW.viewed_at := OLD.viewed_at; NEW.accepted_at := OLD.accepted_at; NEW.rejected_at := OLD.rejected_at;
        NEW.accepted_by_name := OLD.accepted_by_name; NEW.accepted_by_email := OLD.accepted_by_email;
        NEW.reject_reason := OLD.reject_reason; NEW.converted_at := OLD.converted_at;
    END IF;
    NEW.monthly_cents := private.proposal_sum(NEW.id, 'retainer');
    NEW.one_off_cents := private.proposal_sum(NEW.id, 'one_off');
    RETURN NEW;
END $$;
CREATE TRIGGER b_proposal_biud BEFORE INSERT OR UPDATE OR DELETE ON public.proposal FOR EACH ROW EXECUTE FUNCTION private.proposal_biud();

-- Ítems: solo en borradores; importe = round(cantidad × unitario); los puntuales no tienen rollover ni ajuste.
CREATE OR REPLACE FUNCTION private.proposal_item_biud() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_p public.proposal := private.proposal_row(CASE WHEN TG_OP = 'DELETE' THEN OLD.proposal_id ELSE NEW.proposal_id END);
BEGIN
    IF v_p.id IS NOT NULL AND v_p.status <> 'draft' AND private.client_write() THEN
        RAISE EXCEPTION 'La propuesta ya se envió: sus ítems no se pueden cambiar.' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF TG_OP = 'UPDATE' AND NEW.proposal_id <> OLD.proposal_id THEN
        RAISE EXCEPTION 'Un ítem no se puede pasar a otra propuesta.' USING ERRCODE = '23514';
    END IF;
    NEW.title := btrim(NEW.title);
    NEW.amount_cents := round(NEW.quantity * NEW.unit_cents);
    IF NEW.kind = 'one_off' THEN
        NEW.rollover := 'none'; NEW.adjust_index := 'none'; NEW.adjust_every_months := NULL; NEW.duration_months := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_proposal_item_biud BEFORE INSERT OR UPDATE OR DELETE ON public.proposal_item FOR EACH ROW EXECUTE FUNCTION private.proposal_item_biud();

CREATE OR REPLACE FUNCTION private.proposal_item_aiud() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    UPDATE public.proposal SET monthly_cents = monthly_cents WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.proposal_id ELSE NEW.proposal_id END;
    RETURN NULL;
END $$;
CREATE TRIGGER c_proposal_item_aiud AFTER INSERT OR UPDATE OR DELETE ON public.proposal_item FOR EACH ROW EXECUTE FUNCTION private.proposal_item_aiud();

-- ---------- contenidos ----------
-- El estado y la aprobación cambian solo con set_content_status (o desde el link del cliente); sin contenidos:manage, quien tiene la pieza
-- asignada solo edita el texto y el link. Editar el texto o el link de una pieza aprobada la vuelve a revisión interna y borra la aprobación.
CREATE OR REPLACE FUNCTION private.content_item_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.title := btrim(NEW.title);
    IF NEW.project_id IS NOT NULL AND private.project_client(NEW.project_id) IS DISTINCT FROM NEW.client_id THEN
        RAISE EXCEPTION 'El proyecto es de otro cliente.' USING ERRCODE = '23514';
    END IF;
    IF private.client_write() THEN
        IF TG_OP = 'INSERT' THEN
            IF NEW.status NOT IN ('idea', 'in_progress', 'internal_review') THEN
                RAISE EXCEPTION 'Una pieza nueva arranca como idea, en producción o en revisión interna.' USING ERRCODE = '23514';
            END IF;
            NEW.sent_to_client_at := NULL; NEW.approved_at := NULL; NEW.approved_by_name := NULL;
            IF private.client_is_internal(NEW.client_id) THEN
                RAISE EXCEPTION 'El cliente interno no tiene calendario de contenidos.' USING ERRCODE = '23514';
            END IF;
        ELSE
            IF (NEW.status, NEW.sent_to_client_at, NEW.approved_at, NEW.approved_by_name)
               IS DISTINCT FROM (OLD.status, OLD.sent_to_client_at, OLD.approved_at, OLD.approved_by_name) THEN
                RAISE EXCEPTION 'El estado de una pieza cambia con set_content_status.' USING ERRCODE = '42501';
            END IF;
            IF NOT private.has_perm('contenidos:manage')
               AND (to_jsonb(NEW) - ARRAY['copy', 'asset_url']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['copy', 'asset_url']) THEN
                RAISE EXCEPTION 'Solo podés editar el texto y el link de tus piezas.' USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved' AND NEW.status = 'approved'
       AND (NEW.copy, NEW.asset_url) IS DISTINCT FROM (OLD.copy, OLD.asset_url) THEN
        NEW.status := 'internal_review'; NEW.approved_at := NULL; NEW.approved_by_name := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_content_item_biu BEFORE INSERT OR UPDATE ON public.content_item FOR EACH ROW EXECUTE FUNCTION private.content_item_biu();

-- Comentarios: desde la app el autor es quien llama (nombre de la persona); desde el link, el nombre que escribe el cliente.
CREATE OR REPLACE FUNCTION private.content_comment_bi() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF private.client_write() THEN NEW.member_id := private.current_member(); END IF;
    IF NEW.member_id IS NOT NULL THEN NEW.author_name := (private.member_row(NEW.member_id)).name; END IF;
    NEW.author_name := btrim(NEW.author_name);
    NEW.body := nullif(btrim(NEW.body), '');
    RETURN NEW;
END $$;
CREATE TRIGGER b_content_comment_bi BEFORE INSERT ON public.content_comment FOR EACH ROW EXECUTE FUNCTION private.content_comment_bi();

-- ---------- links privados ----------
-- El token lo genera siempre la base; view_count / last_viewed_at solo los mueve el portal. Un link solo admite cambiar la etiqueta,
-- el vencimiento o revocarse (no se des-revoca).
CREATE OR REPLACE FUNCTION private.share_link_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_p public.proposal;
BEGIN
    NEW.label := nullif(btrim(NEW.label), '');
    IF TG_OP = 'INSERT' THEN
        NEW.token := private.new_token();
        IF private.client_write() THEN
            NEW.view_count := 0; NEW.last_viewed_at := NULL; NEW.revoked_at := NULL; NEW.created_by := private.current_member();
        END IF;
        IF NEW.kind = 'proposal' THEN
            v_p := private.proposal_row(NEW.proposal_id);
            NEW.client_id := v_p.client_id;
        ELSIF private.client_is_internal(NEW.client_id) THEN
            RAISE EXCEPTION 'El cliente interno no tiene links para clientes.' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF private.client_write() THEN
        IF (NEW.kind, NEW.client_id, NEW.proposal_id, NEW.token, NEW.view_count, NEW.last_viewed_at, NEW.created_by)
           IS DISTINCT FROM (OLD.kind, OLD.client_id, OLD.proposal_id, OLD.token, OLD.view_count, OLD.last_viewed_at, OLD.created_by)
           OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
            RAISE EXCEPTION 'De un link solo se puede cambiar la etiqueta, el vencimiento o revocarlo.' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER b_share_link_biu BEFORE INSERT OR UPDATE ON public.share_link FOR EACH ROW EXECUTE FUNCTION private.share_link_biu();

-- ---------- KPIs y capacidad ----------
CREATE OR REPLACE FUNCTION private.kpi_snapshot_normalize() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    NEW.period := private.period_of(NEW.period);
    NEW.notes := nullif(btrim(NEW.notes), '');
    RETURN NEW;
END $$;
CREATE TRIGGER b_kpi_snapshot_normalize BEFORE INSERT OR UPDATE ON public.kpi_snapshot FOR EACH ROW EXECUTE FUNCTION private.kpi_snapshot_normalize();

CREATE OR REPLACE FUNCTION private.allocation_biu() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.week_start IS NULL OR extract(isodow FROM NEW.week_start) <> 1 THEN
        RAISE EXCEPTION 'La semana de la planificación tiene que empezar un lunes.' USING ERRCODE = '23514';
    END IF;
    IF NEW.minutes IS NULL OR NEW.minutes NOT BETWEEN 0 AND 10080 THEN
        RAISE EXCEPTION 'Las horas planificadas de una semana van de 0 a 168.' USING ERRCODE = '23514';
    END IF;
    NEW.note := nullif(btrim(NEW.note), '');
    RETURN NEW;
END $$;
CREATE TRIGGER b_allocation_biu BEFORE INSERT OR UPDATE ON public.allocation FOR EACH ROW EXECUTE FUNCTION private.allocation_biu();

-- ============================================================================================================ RLS
ALTER TABLE public.deal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proposal ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proposal_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_comment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.share_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.kpi_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.allocation ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.proposal_counter ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.portal_action ENABLE ROW LEVEL SECURITY;

-- Comercial (deal, proposal, proposal_item) con crm:*; KPIs con clientes:*.
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT * FROM (VALUES ('deal', 'crm'), ('proposal', 'crm'), ('proposal_item', 'crm'), ('kpi_snapshot', 'clientes')) AS x(tab, module) LOOP
        EXECUTE format('CREATE POLICY module_read ON public.%I FOR SELECT TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(%L)))', r.tab, r.module || ':view');
        EXECUTE format('CREATE POLICY module_insert ON public.%I FOR INSERT TO authenticated WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(%L)))', r.tab, r.module || ':manage');
        EXECUTE format('CREATE POLICY module_update ON public.%I FOR UPDATE TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(%L))) WITH CHECK (tenant_id = (SELECT private.current_tenant()))', r.tab, r.module || ':manage');
        EXECUTE format('CREATE POLICY module_delete ON public.%I FOR DELETE TO authenticated USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm(%L)))', r.tab, r.module || ':manage');
    END LOOP;
END $$;

-- Historial: de cliente con clientes:*, de oportunidad con crm:*.
DROP POLICY module_read ON public.activity;
DROP POLICY module_insert ON public.activity;
DROP POLICY module_update ON public.activity;
DROP POLICY module_delete ON public.activity;
CREATE POLICY activity_read ON public.activity FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((client_id IS NOT NULL AND (SELECT private.has_perm('clientes:view'))) OR (deal_id IS NOT NULL AND (SELECT private.has_perm('crm:view')))));
CREATE POLICY activity_insert ON public.activity FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant())
           AND ((client_id IS NOT NULL AND (SELECT private.has_perm('clientes:manage'))) OR (deal_id IS NOT NULL AND (SELECT private.has_perm('crm:manage')))));
CREATE POLICY activity_update ON public.activity FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((client_id IS NOT NULL AND (SELECT private.has_perm('clientes:manage'))) OR (deal_id IS NOT NULL AND (SELECT private.has_perm('crm:manage')))))
    WITH CHECK (tenant_id = (SELECT private.current_tenant())
           AND ((client_id IS NOT NULL AND (SELECT private.has_perm('clientes:manage'))) OR (deal_id IS NOT NULL AND (SELECT private.has_perm('crm:manage')))));
CREATE POLICY activity_delete ON public.activity FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((client_id IS NOT NULL AND (SELECT private.has_perm('clientes:manage'))) OR (deal_id IS NOT NULL AND (SELECT private.has_perm('crm:manage')))));

-- Contenidos: ver con contenidos:view (o la pieza asignada); crear y borrar con contenidos:manage; editar con contenidos:manage o la asignada
-- (el disparador limita qué puede cambiar quien no gestiona).
CREATE POLICY content_read ON public.content_item FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('contenidos:view')) OR assigned_to = (SELECT private.current_member())));
CREATE POLICY content_insert ON public.content_item FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));
CREATE POLICY content_update ON public.content_item FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('contenidos:manage')) OR assigned_to = (SELECT private.current_member())))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('contenidos:manage')) OR assigned_to = (SELECT private.current_member())));
CREATE POLICY content_delete ON public.content_item FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));

-- Comentarios: los ve quien ve la pieza; comenta contenidos:manage o quien la tiene asignada; borra contenidos:manage. No se editan.
CREATE POLICY content_comment_read ON public.content_comment FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('contenidos:view')) OR (private.content_row(content_item_id)).assigned_to = (SELECT private.current_member())));
CREATE POLICY content_comment_insert ON public.content_comment FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant())
           AND ((SELECT private.has_perm('contenidos:manage')) OR (private.content_row(content_item_id)).assigned_to = (SELECT private.current_member())));
CREATE POLICY content_comment_delete ON public.content_comment FOR DELETE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('contenidos:manage')));

-- Links: el token es una llave de acceso para el cliente, así que los lee (y crea / revoca) solo quien gestiona ese tipo de link:
-- proposal → crm:manage, content → contenidos:manage, portal → clientes:manage. No se borran: se revocan.
CREATE POLICY share_link_read ON public.share_link FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND private.share_perm(kind, 'manage'));
CREATE POLICY share_link_insert ON public.share_link FOR INSERT TO authenticated
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND private.share_perm(kind, 'manage'));
CREATE POLICY share_link_update ON public.share_link FOR UPDATE TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND private.share_perm(kind, 'manage'))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND private.share_perm(kind, 'manage'));

-- Capacidad: ver con equipo:view (o la propia); planificar con capacidad:manage.
CREATE POLICY allocation_read ON public.allocation FOR SELECT TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND ((SELECT private.has_perm('equipo:view')) OR member_id = (SELECT private.current_member())));
CREATE POLICY allocation_write ON public.allocation FOR ALL TO authenticated
    USING (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('capacidad:manage')))
    WITH CHECK (tenant_id = (SELECT private.current_tenant()) AND (SELECT private.has_perm('capacidad:manage')));

-- ============================================================================================================ permisos de tabla
REVOKE ALL ON public.deal, public.proposal, public.proposal_item, public.content_item, public.content_comment, public.share_link,
    public.kpi_snapshot, public.allocation FROM PUBLIC;
REVOKE ALL ON private.proposal_counter, private.portal_action FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON public.deal, public.proposal, public.proposal_item, public.content_item, public.content_comment, public.share_link,
                 public.kpi_snapshot, public.allocation FROM anon';
        EXECUTE 'REVOKE ALL ON private.proposal_counter, private.portal_action FROM anon, authenticated';
    END IF;
END $$;
REVOKE ALL ON public.deal, public.proposal, public.proposal_item, public.content_item, public.content_comment, public.share_link,
    public.kpi_snapshot, public.allocation FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deal, public.proposal, public.proposal_item, public.content_item, public.kpi_snapshot, public.allocation TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.content_comment TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.share_link TO authenticated;
GRANT ALL ON public.deal, public.proposal, public.proposal_item, public.content_item, public.content_comment, public.share_link,
    public.kpi_snapshot, public.allocation TO service_role;
GRANT ALL ON private.proposal_counter, private.portal_action TO service_role;

-- ============================================================================================================ permisos de funciones
DO $$
DECLARE f record;
BEGIN
    FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f.sig); END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.create_agency(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION private.stage_probability(text), private.new_token(), private.share_perm(text, text), private.deal_client(uuid),
    private.proposal_row(uuid), private.proposal_sum(uuid, text), private.content_row(uuid), private.client_is_internal(uuid),
    private.next_proposal_number(uuid) TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
