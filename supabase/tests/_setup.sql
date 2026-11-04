-- Preparación común de las pruebas SQL (se incluye con `\ir _setup.sql` justo después de BEGIN; run.mjs lo expande igual que psql).
-- Crea el esquema t con utilidades, fija «hoy» = 2026-11-12 (jueves) y arma dos agencias con create_agency:
--   A «Agencia Norte»: a1 dueña (OWNER), a2 account (ACCOUNT), a3 especialista (SPECIALIST), a4 finanzas (FINANCE), a5 solo lectura (VIEWER),
--                      a6 otra especialista; cliente c1 (RI, ARS) con el retainer p1 (ARS 100.000/mes, 20 h, desde 2026-09-01, dueño a2).
--   B «Agencia Sur»:   b1 dueño; cliente cb1 con el proyecto pb1.
-- Todo corre dentro de la transacción de cada archivo, que termina en ROLLBACK: no queda nada.

CREATE SCHEMA t;
GRANT USAGE ON SCHEMA t TO authenticated, anon;
SELECT set_config('growthfy.today', '2026-11-12', true);

CREATE FUNCTION t.u(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid $$;
CREATE FUNCTION t.as_user(p_uid uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM set_config('role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
END $$;
CREATE FUNCTION t.as_anon() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM set_config('role', 'anon', true);
    PERFORM set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
END $$;
CREATE FUNCTION t.as_postgres() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    PERFORM set_config('role', 'postgres', true);
    PERFORM set_config('request.jwt.claims', '', true);
END $$;

-- ids con nombre (a1, c1, p1…). Se leen con t.id('a1') desde cualquier rol.
CREATE TABLE t.ids (k text PRIMARY KEY, id uuid NOT NULL);
GRANT SELECT ON t.ids TO authenticated, anon;
CREATE FUNCTION t.id(p_k text) RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE v uuid;
BEGIN
    SELECT id INTO v FROM t.ids WHERE k = p_k;
    IF v IS NULL THEN RAISE EXCEPTION 'id de prueba desconocido: %', p_k; END IF;
    RETURN v;
END $$;
CREATE FUNCTION t.set_id(p_k text, p_id uuid) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $$
    INSERT INTO t.ids VALUES (p_k, p_id) ON CONFLICT (k) DO UPDATE SET id = EXCLUDED.id RETURNING id
$$;
-- como cada persona de la fixture
CREATE FUNCTION t.as_m(p_k text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN PERFORM t.as_user(t.id('uid_' || p_k)); END $$;

-- verificaciones (cada una que pasa avisa «ok …»; run.mjs las cuenta)
CREATE FUNCTION t.ok(p_cond boolean, p_label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF p_cond IS NOT TRUE THEN RAISE EXCEPTION 'FALLÓ [%]', p_label; END IF;
    RAISE NOTICE 'ok  %', p_label;
END $$;
CREATE FUNCTION t.eq(p_label text, p_actual anycompatible, p_expected anycompatible) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF p_actual IS DISTINCT FROM p_expected THEN RAISE EXCEPTION 'FALLÓ [%]: esperaba % y fue %', p_label, p_expected, p_actual; END IF;
    RAISE NOTICE 'ok  %', p_label;
END $$;
-- La sentencia tiene que fallar con un mensaje que coincida con el patrón (regex, sin distinguir mayúsculas).
CREATE FUNCTION t.fails(p_sql text, p_pattern text, p_label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        EXECUTE p_sql;
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM !~* p_pattern THEN RAISE EXCEPTION 'FALLÓ [%]: falló con otro error: %', p_label, SQLERRM; END IF;
        RAISE NOTICE 'ok  %', p_label;
        RETURN;
    END;
    RAISE EXCEPTION 'FALLÓ [%]: no falló (esperaba «%»)', p_label, p_pattern;
END $$;
-- Valor de una consulta con el rol actual (con RLS) y como dueño de la base (sin RLS).
CREATE FUNCTION t.val(p_sql text) RETURNS text LANGUAGE plpgsql AS $$ DECLARE r text; BEGIN EXECUTE p_sql INTO r; RETURN r; END $$;
CREATE FUNCTION t.cnt(p_sql text) RETURNS int LANGUAGE plpgsql AS $$ DECLARE r int; BEGIN EXECUTE 'SELECT count(*)::int FROM (' || p_sql || ') q' INTO r; RETURN r; END $$;
CREATE FUNCTION t.sval(p_sql text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE r text; BEGIN EXECUTE p_sql INTO r; RETURN r; END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon;

-- ---------------------------------------------------------------- dos agencias
INSERT INTO auth.users (id, email) VALUES
    (t.u(101), 'ana@norte.test'), (t.u(102), 'beto@norte.test'), (t.u(103), 'caro@norte.test'), (t.u(104), 'dani@norte.test'),
    (t.u(105), 'eva@norte.test'), (t.u(106), 'fede@norte.test'), (t.u(201), 'sergio@sur.test'), (t.u(301), 'nueva@libre.test');
SELECT t.set_id('uid_' || k, t.u(n)) FROM (VALUES ('a1', 101), ('a2', 102), ('a3', 103), ('a4', 104), ('a5', 105), ('a6', 106), ('b1', 201), ('free', 301)) x(k, n);

SELECT t.as_m('a1');
SELECT t.set_id('A', public.create_agency('Agencia Norte', 'Ana Dueña'));
SELECT t.as_m('b1');
SELECT t.set_id('B', public.create_agency('Agencia Sur', 'Sergio Sur'));
SELECT t.as_postgres();

SELECT t.set_id('a1', (SELECT id FROM public.member WHERE auth_user_id = t.u(101)));
SELECT t.set_id('b1', (SELECT id FROM public.member WHERE auth_user_id = t.u(201)));
UPDATE public.member SET cost_rate_cents = 1200000, bill_rate_cents = 3000000, weekly_capacity_minutes = 1800 WHERE id = t.id('a1');
SELECT t.set_id('role_' || preset, id) FROM public.role WHERE tenant_id = t.id('A');
SELECT t.set_id('internal_A', id) FROM public.client WHERE tenant_id = t.id('A') AND is_internal;
SELECT t.set_id('p_internal_A', id) FROM public.project WHERE client_id = t.id('internal_A');

INSERT INTO public.member (tenant_id, auth_user_id, name, email, role_id, title, cost_rate_cents, bill_rate_cents, rate_currency, weekly_capacity_minutes)
SELECT t.id('A'), t.id('uid_' || k), name, email, t.id('role_' || preset), title, cost, bill, 'ARS', cap
  FROM (VALUES ('a2', 'Beto Account', 'beto@norte.test', 'ACCOUNT', 'Account manager', 900000, 2500000, 2400),
               ('a3', 'Caro Especialista', 'caro@norte.test', 'SPECIALIST', 'Media buyer', 600000, 2000000, 2400),
               ('a4', 'Dani Finanzas', 'dani@norte.test', 'FINANCE', 'Administración', 500000, 0, 2400),
               ('a5', 'Eva Lectura', 'eva@norte.test', 'VIEWER', 'Pasante', 300000, 0, 1200),
               ('a6', 'Fede Diseño', 'fede@norte.test', 'SPECIALIST', 'Diseñador', 450000, 1500000, 2400)) x(k, name, email, preset, title, cost, bill, cap);
SELECT t.set_id(k, (SELECT id FROM public.member WHERE auth_user_id = t.id('uid_' || k))) FROM (VALUES ('a2'), ('a3'), ('a4'), ('a5'), ('a6')) x(k);

INSERT INTO public.client (id, tenant_id, name, cuit, tax_condition, currency, status, owner_id, started_on)
VALUES (t.set_id('c1', gen_random_uuid()), t.id('A'), 'Cliente Uno', '30712345671', 'RI', 'ARS', 'active', t.id('a2'), '2026-09-01');
INSERT INTO public.project (id, tenant_id, client_id, name, kind, currency, fee_cents, hours_budget_minutes, start_on, owner_id)
VALUES (t.set_id('p1', gen_random_uuid()), t.id('A'), t.id('c1'), 'Retainer Uno', 'retainer', 'ARS', 10000000, 1200, '2026-09-01', t.id('a2'));

INSERT INTO public.client (id, tenant_id, name, currency, status, owner_id, started_on)
VALUES (t.set_id('cb1', gen_random_uuid()), t.id('B'), 'Cliente Sur', 'ARS', 'active', t.id('b1'), '2026-08-01');
INSERT INTO public.project (id, tenant_id, client_id, name, kind, currency, fee_cents, hours_budget_minutes, start_on, owner_id)
VALUES (t.set_id('pb1', gen_random_uuid()), t.id('B'), t.id('cb1'), 'Retainer Sur', 'retainer', 'ARS', 5000000, 600, '2026-08-01', t.id('b1'));
