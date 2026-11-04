-- Asistente con IA · tokens: formato, solo el hash en la base, límite de 10 activos, vencimientos (personal hasta 365 días, session hasta 1 hora), RLS de
-- assistant_token / assistant_token_public / ai_audit, revocar, emisión de tokens de sesión SOLO para service_role y retención de ai_audit (90 días).
BEGIN;
\ir _setup.sql

CREATE TABLE t.tok (k text PRIMARY KEY, token text NOT NULL);
GRANT ALL ON t.tok TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA t TO service_role;
CREATE FUNCTION t.as_service() RETURNS void LANGUAGE plpgsql AS $$
BEGIN PERFORM set_config('role', 'service_role', true); PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true); END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO service_role, anon, authenticated;
GRANT SELECT ON t.ids TO service_role;

-- ---------------------------------------------------------------- crear
SELECT t.as_m('a2');
CREATE TEMP TABLE c1 AS SELECT public.create_assistant_token('  Grok del equipo ') AS j;
GRANT SELECT ON c1 TO authenticated;
SELECT t.eq('devuelve id, token en claro, prefijo y vencimiento', (SELECT string_agg(k, ',' ORDER BY k) FROM c1, jsonb_object_keys(j) k), 'expires_at,id,prefix,scopes,token');
SELECT t.ok((SELECT (j ->> 'token') ~ '^gf_pat_[A-Za-z0-9_-]{43}$' FROM c1), 'formato gf_pat_ + 43 caracteres base64url');
SELECT t.eq('prefijo = primeros 10 caracteres', (SELECT (j ->> 'prefix') = left(j ->> 'token', 10) FROM c1), true);
SELECT t.ok((SELECT abs(extract(epoch FROM (j ->> 'expires_at')::timestamptz - now()) - 90 * 86400) < 5 FROM c1), 'vence a los 90 días por defecto');
INSERT INTO t.tok SELECT 'a2', j ->> 'token' FROM c1;
SELECT t.eq('la etiqueta se guarda sin espacios', t.val($$SELECT label FROM public.assistant_token WHERE id = '$$ || (SELECT j ->> 'id' FROM c1) || $$'$$), 'Grok del equipo');
SELECT t.ok(abs(extract(epoch FROM (public.create_assistant_token('Corto', 30) ->> 'expires_at')::timestamptz - now()) - 30 * 86400) < 5, '30 días a pedido');
SELECT t.fails($$SELECT public.create_assistant_token('x', 366)$$, 'va de 1 a 365', 'más de 365 días');
SELECT t.fails($$SELECT public.create_assistant_token('x', 0)$$, 'va de 1 a 365', 'cero días');
SELECT t.fails($$SELECT public.create_assistant_token('   ')$$, 'entre 1 y 60', 'nombre vacío');
SELECT t.fails($$SELECT public.create_assistant_token(repeat('a', 61))$$, 'entre 1 y 60', 'nombre de más de 60');
SELECT t.ok((public.create_assistant_token('Sin días', NULL) ->> 'token') IS NOT NULL, 'sin días usa los 90 por defecto');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.create_assistant_token('x')$$, 'permission denied', 'anon no crea tokens');
SELECT t.as_m('free');
SELECT t.fails($$SELECT public.create_assistant_token('x')$$, 'no pertenece a ninguna agencia', 'sin agencia no crea tokens');

-- ---------------------------------------------------------------- solo el hash
SELECT t.as_postgres();
SELECT t.eq('en la base está el SHA-256 del token (hex), no el token',
    t.val($$SELECT (token_hash = encode(sha256(convert_to('$$ || (SELECT token FROM t.tok WHERE k = 'a2') || $$', 'UTF8')), 'hex'))::text || '/' || length(token_hash) || '/' || (token_hash <> '$$ || (SELECT token FROM t.tok WHERE k = 'a2') || $$') FROM public.assistant_token WHERE label = 'Grok del equipo'$$), 'true/64/true');
SELECT t.eq('el token en claro no está en ninguna columna', t.val($$SELECT count(*) FROM public.assistant_token a WHERE a::text LIKE '%' || (SELECT token FROM t.tok WHERE k = 'a2') || '%'$$), '0');
SELECT t.as_m('a2');
SELECT t.fails('SELECT token_hash FROM public.assistant_token', 'permission denied', 'authenticated no lee token_hash');
SELECT t.fails('SELECT * FROM public.assistant_token', 'permission denied', 'ni con select *');
SELECT t.eq('la vista no tiene token_hash', (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'assistant_token_public' AND column_name = 'token_hash'), 0);
SELECT t.eq('la vista muestra los tokens de la persona', t.cnt('SELECT label, token_prefix, expires_at, revoked_at, last_used_at, use_count FROM public.assistant_token_public'), 3);
SELECT t.as_anon();
SELECT t.fails('SELECT * FROM public.assistant_token_public', 'permission denied', 'anon no lee la vista');
SELECT t.fails('SELECT * FROM public.ai_audit', 'permission denied', 'ni la auditoría');

-- ---------------------------------------------------------------- escribir: solo por RPC
SELECT t.as_m('a2');
SELECT t.fails($$INSERT INTO public.assistant_token (member_id, kind, label, token_hash, token_prefix, expires_at) VALUES ('$$ || t.id('a2') || $$', 'personal', 'x', repeat('a', 64), 'gf_pat_xxx', now() + interval '1 day')$$,
    'permission denied', 'no se inserta a mano');
SELECT t.fails($$UPDATE public.assistant_token SET expires_at = now() + interval '300 days'$$, 'permission denied', 'no se alarga un token a mano');
SELECT t.fails('DELETE FROM public.assistant_token', 'permission denied', 'ni se borra');
SELECT t.fails($$INSERT INTO public.ai_audit (tenant_id, member_id, tool, ok) VALUES (private.current_tenant(), private.current_member(), 'x', true)$$, 'permission denied', 'la auditoría no se escribe a mano');
SELECT t.fails('DELETE FROM public.ai_audit', 'permission denied', 'ni se borra');

-- ---------------------------------------------------------------- límite de 10 activos
SELECT t.as_m('a3');
DO $$ BEGIN FOR i IN 1..10 LOOP PERFORM public.create_assistant_token('Token ' || i); END LOOP; END $$;
SELECT t.fails($$SELECT public.create_assistant_token('Token 11')$$, 'Ya tenés 10 tokens activos', 'el 11.º no entra');
SELECT public.revoke_assistant_token((SELECT id FROM public.assistant_token WHERE label = 'Token 1'));
SELECT t.eq('revocado: se ve con revoked_at', t.val($$SELECT (revoked_at IS NOT NULL)::text FROM public.assistant_token WHERE label = 'Token 1'$$), 'true');
SELECT t.ok((public.create_assistant_token('Token 11') ->> 'token') IS NOT NULL, 'al revocar uno hay lugar');
SELECT t.as_postgres();
UPDATE public.assistant_token SET expires_at = now() - interval '1 minute' WHERE label = 'Token 2';
SELECT t.as_m('a3');
SELECT t.ok((public.create_assistant_token('Token 12') ->> 'token') IS NOT NULL, 'los vencidos no cuentan');
SELECT t.fails($$SELECT public.create_assistant_token('Token 13')$$, 'Ya tenés 10 tokens activos', 'de nuevo en 10');
SELECT t.as_m('a2');
SELECT t.ok((public.create_assistant_token('Otra persona') ->> 'token') IS NOT NULL, 'el límite es por persona');

-- ---------------------------------------------------------------- RLS y revocar
SELECT t.as_m('a2');
SELECT t.eq('a2 ve solo los suyos', t.cnt('SELECT 1 FROM public.assistant_token_public'), 4);
SELECT t.fails($$SELECT public.revoke_assistant_token((SELECT id FROM public.assistant_token WHERE label = 'Token 3'))$$, 'no existe o no tenés acceso', 'a2 no ve ni revoca los de a3');
SELECT t.eq('a2 no ve los de a3', t.cnt($$SELECT 1 FROM public.assistant_token WHERE label LIKE 'Token%'$$), 0);
SELECT t.as_m('a1');   -- equipo:manage
SELECT t.eq('con equipo:manage se ven los de toda la agencia', t.cnt('SELECT 1 FROM public.assistant_token'), 16);
SELECT public.revoke_assistant_token((SELECT id FROM public.assistant_token WHERE label = 'Token 3'));
SELECT t.eq('y se revoca cualquiera de la agencia', t.val($$SELECT (revoked_at IS NOT NULL)::text FROM public.assistant_token WHERE label = 'Token 3'$$), 'true');
SELECT public.revoke_assistant_token((SELECT id FROM public.assistant_token WHERE label = 'Token 3'));
SELECT t.as_m('b1');
SELECT t.eq('la otra agencia no ve ninguno', t.cnt('SELECT 1 FROM public.assistant_token'), 0);
SELECT t.fails($$SELECT public.revoke_assistant_token((SELECT id FROM public.assistant_token WHERE label = 'Token 4'))$$, 'no existe o no tenés acceso|null value', 'ni revoca los de A');
SELECT t.as_postgres();
SELECT t.set_id('tok4', (SELECT id FROM public.assistant_token WHERE label = 'Token 4'));
SELECT t.as_m('b1');
SELECT t.fails($$SELECT public.revoke_assistant_token('$$ || t.id('tok4') || $$')$$, 'no existe o no tenés acceso', 'b1 con el id de un token de A');

-- ---------------------------------------------------------------- tokens de sesión: SOLO service_role
SELECT t.as_postgres();
SELECT t.eq('anon, authenticated y PUBLIC no tienen EXECUTE sobre issue_assistant_session_token ni purge_ai_audit; service_role sí',
    (SELECT string_agg(f || '=' || a || '/' || b || '/' || c || '/' || d, ',' ORDER BY f) FROM (
        SELECT p.proname AS f, has_function_privilege('anon', p.oid, 'EXECUTE') AS a, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS b,
               has_function_privilege('service_role', p.oid, 'EXECUTE') AS c,
               EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS d
          FROM pg_proc p WHERE p.proname IN ('issue_assistant_session_token', 'purge_ai_audit')) z),
    'issue_assistant_session_token=false/false/true/false,purge_ai_audit=false/false/true/false');
SELECT t.as_m('a2');
SELECT t.fails($$SELECT public.issue_assistant_session_token('$$ || t.id('a2') || $$')$$, 'permission denied', 'authenticated no emite tokens de sesión (ni el suyo)');
SELECT t.as_anon();
SELECT t.fails($$SELECT public.issue_assistant_session_token('$$ || t.id('a2') || $$')$$, 'permission denied', 'anon tampoco');
SELECT t.fails($$SELECT public.purge_ai_audit()$$, 'permission denied', 'ni purga la auditoría');
SELECT t.as_service();
CREATE TEMP TABLE s1 AS SELECT public.issue_assistant_session_token(t.id('a2'), 120, 'bot de Sofía') AS j;
GRANT SELECT ON s1 TO PUBLIC;
SELECT t.ok((SELECT (j ->> 'token') ~ '^gf_ses_[A-Za-z0-9_-]{43}$' FROM s1), 'formato gf_ses_ + 43 caracteres');
SELECT t.ok((SELECT abs(extract(epoch FROM (j ->> 'expires_at')::timestamptz - now()) - 120) < 5 FROM s1), 'vence a los 120 segundos');
SELECT t.ok(abs(extract(epoch FROM (public.issue_assistant_session_token(t.id('a2')) ->> 'expires_at')::timestamptz - now()) - 300) < 5, '300 segundos por defecto');
SELECT t.ok(abs(extract(epoch FROM (public.issue_assistant_session_token(t.id('a2'), 3600) ->> 'expires_at')::timestamptz - now()) - 3600) < 5, 'hasta 3600 segundos');
SELECT t.as_anon();
SELECT t.eq('un token de sesión sirve para assistant_call, como persona (a2)', public.assistant_call((SELECT j ->> 'token' FROM s1), 'get_my_day') #>> '{data,hours,capacity_minutes}', '2400');
SELECT t.as_postgres();
UPDATE public.assistant_token SET expires_at = now() - interval '1 second' WHERE label = 'bot de Sofía';
SELECT t.as_anon();
SELECT t.eq('vencido, deja de servir (mismo error genérico)', public.assistant_call((SELECT j ->> 'token' FROM s1), 'get_my_day') #>> '{error,code}', 'invalid_token');
SELECT t.as_service();
SELECT t.fails($$SELECT public.issue_assistant_session_token('$$ || t.id('a2') || $$', 3601)$$, 'va de 1 a 3600', 'más de 1 hora');
SELECT t.fails($$SELECT public.issue_assistant_session_token('$$ || t.id('a2') || $$', 0)$$, 'va de 1 a 3600', 'cero segundos');
SELECT t.fails($$SELECT public.issue_assistant_session_token('$$ || t.id('a2') || $$', 60, '')$$, 'entre 1 y 60', 'nombre vacío');
SELECT t.fails($$SELECT public.issue_assistant_session_token('00000000-0000-0000-0000-00000000dead')$$, 'no existe, está inactiva', 'persona inexistente');
SELECT t.as_postgres();
UPDATE public.member SET active = false WHERE id = t.id('a5');
UPDATE public.member SET auth_user_id = NULL WHERE id = t.id('a6');
SELECT t.as_service();
SELECT t.fails($$SELECT public.issue_assistant_session_token('$$ || t.id('a5') || $$')$$, 'no existe, está inactiva', 'persona inactiva');
SELECT t.fails($$SELECT public.issue_assistant_session_token('$$ || t.id('a6') || $$')$$, 'no existe, está inactiva', 'invitación pendiente');
SELECT t.as_postgres();
SELECT t.eq('los de sesión: kind session, scope read, hash y prefijo, y no cuentan en el límite de 10',
    t.val($$SELECT string_agg(kind || '/' || scopes::text || '/' || length(token_hash) || '/' || left(token_prefix, 7), ',' ORDER BY expires_at) FROM public.assistant_token WHERE kind = 'session'$$),
    'session/{read}/64/gf_ses_,session/{read}/64/gf_ses_,session/{read}/64/gf_ses_');
SELECT t.fails($$INSERT INTO public.assistant_token (tenant_id, member_id, kind, label, token_hash, token_prefix, expires_at) VALUES ('$$ || t.id('A') || $$', '$$ || t.id('a2') || $$', 'session', 'larga', repeat('b', 64), 'gf_ses_xxx', now() + interval '2 hours')$$,
    'assistant_token_max_life', 'un token de sesión no puede pasar de 1 hora (CHECK)');
SELECT t.fails($$INSERT INTO public.assistant_token (tenant_id, member_id, kind, label, token_hash, token_prefix, expires_at) VALUES ('$$ || t.id('A') || $$', '$$ || t.id('a2') || $$', 'personal', 'larga', repeat('c', 64), 'gf_pat_xxx', now() + interval '366 days')$$,
    'assistant_token_max_life', 'ni uno personal de más de 365 días (CHECK)');
SELECT t.fails($$INSERT INTO public.assistant_token (tenant_id, member_id, kind, label, token_hash, token_prefix, scopes, expires_at) VALUES ('$$ || t.id('A') || $$', '$$ || t.id('a2') || $$', 'personal', 'x', repeat('d', 64), 'gf_pat_xxx', ARRAY['admin'], now() + interval '1 day')$$,
    'assistant_token_scopes_check', 'solo scopes read / write');
SELECT t.fails($$INSERT INTO public.assistant_token (tenant_id, member_id, kind, label, token_hash, token_prefix, expires_at) VALUES ('$$ || t.id('B') || $$', '$$ || t.id('a2') || $$', 'personal', 'x', repeat('e', 64), 'gf_pat_xxx', now() + interval '1 day')$$,
    'no existe en esta agencia', 'un token no se cuelga de una persona de otra agencia');

-- ---------------------------------------------------------------- retención de ai_audit (90 días)
INSERT INTO public.ai_audit (tenant_id, member_id, tool, ok, created_at) VALUES
    (t.id('A'), t.id('a2'), 'old', true, now() - interval '91 days'), (t.id('A'), t.id('a2'), 'old', true, now() - interval '89 days'), (t.id('A'), t.id('a2'), 'new', true, now());
SELECT t.as_service();
SELECT t.eq('purge_ai_audit borra lo de más de 90 días', public.purge_ai_audit(), 1);
SELECT t.as_postgres();
SELECT t.eq('y deja el resto', t.val($$SELECT string_agg(tool, ',' ORDER BY tool) FROM public.ai_audit WHERE tool IN ('new', 'old')$$), 'new,old');

ROLLBACK;
