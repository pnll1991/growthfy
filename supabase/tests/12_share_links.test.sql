-- Links privados: create_share_link / revoke_share_link con el permiso de cada tipo (proposal → crm:manage, content → contenidos:manage,
-- portal → clientes:manage), token generado por la base, columnas que no se tocan desde el navegador, quién lee los tokens y aislamiento.
BEGIN;
\ir _setup.sql

SELECT t.as_m('b1');
SELECT t.set_id('lb', (public.create_share_link('portal', t.id('cb1'), NULL, 'Portal de B', NULL)).id);

-- account: los tres tipos
SELECT t.as_m('a2');
INSERT INTO public.proposal (id, title, currency, client_id) VALUES (t.set_id('pr', gen_random_uuid()), 'Propuesta', 'ARS', t.id('c1'));
INSERT INTO public.proposal_item (proposal_id, kind, title, unit_cents) VALUES (t.id('pr'), 'one_off', 'Algo', 1000);
SELECT t.fails($$SELECT public.create_share_link('proposal', NULL, '$$ || t.id('pr') || $$', NULL, NULL)$$, 'Primero enviá la propuesta', 'no se comparte un borrador');
SELECT public.send_proposal(t.id('pr'));
SELECT t.set_id('lp', (public.create_share_link('proposal', NULL, t.id('pr'), 'Otra copia', NULL)).id);
SELECT t.set_id('lc', (public.create_share_link('content', t.id('c1'), NULL, '  Aprobaciones ', NULL)).id);
SELECT t.set_id('lt', (public.create_share_link('portal', t.id('c1'), NULL, NULL, '2027-01-01 12:00+00')).id);
SELECT t.eq('tokens únicos de 43 caracteres base64url, uno por link',
    t.val($$SELECT count(DISTINCT token) || '/' || bool_and(length(token) = 43 AND token ~ '^[A-Za-z0-9_-]+$') FROM public.share_link$$), '4/true');
SELECT t.eq('el link de propuesta toma el cliente de la propuesta y vence con ella',
    t.val($$SELECT (client_id = '$$ || t.id('c1') || $$') || '/' || (expires_at = (SELECT ((valid_until + time '23:59:59') AT TIME ZONE 'America/Argentina/Buenos_Aires') FROM public.proposal WHERE id = '$$ || t.id('pr') || $$'))
              FROM public.share_link WHERE id = '$$ || t.id('lp') || $$'$$), 'true/true');
SELECT t.eq('content/portal: sin vencimiento salvo que se indique; etiqueta sin espacios; contador en 0; creado por quien llama',
    t.val($$SELECT string_agg(kind || ':' || coalesce(label, '-') || ':' || coalesce(expires_at::date::text, '-') || ':' || view_count || ':' || (created_by = '$$ || t.id('a2') || $$'), ',' ORDER BY kind)
              FROM public.share_link WHERE id IN ('$$ || t.id('lc') || $$', '$$ || t.id('lt') || $$')$$), 'content:Aprobaciones:-:0:true,portal:-:2027-01-01:0:true');
SELECT t.fails($$SELECT public.create_share_link('portal', '$$ || t.id('internal_A') || $$', NULL, NULL, NULL)$$, 'El cliente no existe o no tenés acceso', 'el cliente interno no tiene portal');
SELECT t.fails($$SELECT public.create_share_link('portal', '$$ || t.id('cb1') || $$', NULL, NULL, NULL)$$, 'El cliente no existe o no tenés acceso', 'portal para cliente de B');
SELECT t.fails($$SELECT public.create_share_link('portal', '$$ || t.id('c1') || $$', NULL, NULL, '2020-01-01')$$, 'tiene que ser futuro', 'vencimiento pasado');
SELECT t.fails($$SELECT public.create_share_link('magic', '$$ || t.id('c1') || $$', NULL, NULL, NULL)$$, 'Tipo de link inválido', 'tipo inválido');

-- el token lo genera la base; las columnas del portal no se tocan desde el navegador
INSERT INTO public.share_link (id, kind, client_id, token, view_count, revoked_at) VALUES (t.set_id('ld', gen_random_uuid()), 'portal', t.id('c1'), 'mi-token-elegido-aaaaaaaaaaaaaaaaaaaaaaaa', 99, now());
SELECT t.eq('INSERT directo: token propio ignorado, contador en 0, no nace revocado',
    t.val($$SELECT (token <> 'mi-token-elegido-aaaaaaaaaaaaaaaaaaaaaaaa') || '/' || view_count || '/' || (revoked_at IS NULL) FROM public.share_link WHERE id = '$$ || t.id('ld') || $$'$$), 'true/0/true');
SELECT t.fails($$UPDATE public.share_link SET token = 'otro-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' WHERE id = '$$ || t.id('lc') || $$'$$, 'solo se puede cambiar la etiqueta', 'no se cambia el token');
SELECT t.fails($$UPDATE public.share_link SET view_count = 5 WHERE id = '$$ || t.id('lp') || $$'$$, 'solo se puede cambiar la etiqueta', 'ni el contador');
SELECT t.fails($$UPDATE public.share_link SET client_id = '$$ || t.id('c1') || $$', kind = 'content' WHERE id = '$$ || t.id('lt') || $$'$$, 'solo se puede cambiar la etiqueta', 'ni el tipo');
UPDATE public.share_link SET label = 'Portal Cliente Uno' WHERE id = t.id('lt');
SELECT t.eq('la etiqueta sí', t.val($$SELECT label FROM public.share_link WHERE id = '$$ || t.id('lt') || $$'$$), 'Portal Cliente Uno');
SELECT t.fails('DELETE FROM public.share_link', 'permission denied', 'los links no se borran (se revocan)');
SELECT public.revoke_share_link(t.id('lt'));
SELECT t.eq('revocado', t.val($$SELECT (revoked_at IS NOT NULL)::text FROM public.share_link WHERE id = '$$ || t.id('lt') || $$'$$), 'true');
SELECT t.fails($$UPDATE public.share_link SET revoked_at = NULL WHERE id = '$$ || t.id('lt') || $$'$$, 'solo se puede cambiar la etiqueta', 'no se des-revoca');
SELECT t.fails($$SELECT public.revoke_share_link('$$ || t.id('lb') || $$')$$, 'El link no existe o no tenés acceso', 'no revoca links de B');
SELECT t.eq('A no ve links de B', t.cnt($$SELECT 1 FROM public.share_link WHERE id = '$$ || t.id('lb') || $$'$$), 0);

-- especialista (contenidos:manage, clientes:view, sin crm): solo links de contenidos
SELECT t.as_m('a3');
SELECT t.set_id('lc2', (public.create_share_link('content', t.id('c1'), NULL, NULL, NULL)).id);
SELECT t.fails($$SELECT public.create_share_link('portal', '$$ || t.id('c1') || $$', NULL, NULL, NULL)$$, 'No tenés permiso para crear este tipo de link', 'especialista no crea portal');
SELECT t.fails($$SELECT public.create_share_link('proposal', NULL, '$$ || t.id('pr') || $$', NULL, NULL)$$, 'No tenés permiso para crear este tipo de link', 'especialista no crea links de propuesta');
SELECT t.eq('especialista lee solo los tokens de contenidos', t.val('SELECT string_agg(DISTINCT kind, '','') FROM public.share_link'), 'content');
SELECT t.fails($$SELECT public.revoke_share_link('$$ || t.id('lp') || $$')$$, 'El link no existe o no tenés acceso', 'especialista no revoca links de propuesta');
SELECT t.fails($$INSERT INTO public.share_link (kind, client_id) VALUES ('portal', '$$ || t.id('c1') || $$')$$, 'row-level security', 'ni los crea por INSERT directo');

-- finanzas y solo lectura: ningún token (el token es la llave del cliente)
SELECT t.as_m('a4');
SELECT t.eq('finanzas no lee tokens', t.cnt('SELECT 1 FROM public.share_link'), 0);
SELECT t.fails($$SELECT public.create_share_link('content', '$$ || t.id('c1') || $$', NULL, NULL, NULL)$$, 'No tenés permiso', 'finanzas no crea links');
SELECT t.as_m('a5');
SELECT t.eq('solo lectura no lee tokens', t.cnt('SELECT 1 FROM public.share_link'), 0);

ROLLBACK;
