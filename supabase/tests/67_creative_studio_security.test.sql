-- Endurecimiento de seguridad del Estudio Creativo IA y Consola Dev (20261224000800_security_hardening.sql):
--  * GF-01: Constraints CHECK en creative_asset.storage_path (tenant_id/client_id + sin ..) y ad_reference.storage_path (tenant_id + sin ..).
--  * GF-05: Bucket creative-assets sin image/svg+xml y política FOR UPDATE por tenant en storage.objects.
--  * GF-07: patch_creative_pack_item aislado por tenant y permiso contenidos:manage (SECURITY INVOKER + RLS).
--  * GF-08: Cuota IA por hora en creative_job (private.check_creative_rate_limit / public.check_creative_rate_limit).
--  * GF-09: is_app_developer exige email_confirmed_at IS NOT NULL.
BEGIN;
\ir _setup.sql

-- ---------------------------------------------------------------- GF-01: creative_asset.storage_path y ad_reference.storage_path
SELECT t.as_m('a1');

INSERT INTO public.creative_asset (id, tenant_id, client_id, kind, name, storage_path)
VALUES (
    t.set_id('ca_ok', gen_random_uuid()),
    t.id('A'),
    t.id('c1'),
    'logo',
    'Logo válido',
    t.id('A')::text || '/' || t.id('c1')::text || '/logo.png'
);
SELECT t.eq('creative_asset acepta storage_path propio del tenant y cliente',
    t.cnt($$SELECT 1 FROM public.creative_asset WHERE id = '$$ || t.id('ca_ok') || $$'$$), 1);

INSERT INTO public.creative_asset (tenant_id, client_id, kind, name, storage_path, image_url)
VALUES (t.id('A'), t.id('c1'), 'moodboard', 'Solo URL https', NULL, 'https://cdn.ejemplo.com/mood.png');

SELECT t.fails(
    format($$INSERT INTO public.creative_asset (tenant_id, client_id, kind, name, storage_path)
             VALUES (%L, %L, 'logo', 'Cross-tenant', %L)$$,
           t.id('A'), t.id('c1'), t.id('B')::text || '/' || t.id('c1')::text || '/steal.png'),
    'creative_asset_storage_path_tenant_check',
    'creative_asset rechaza storage_path de otro tenant'
);

SELECT t.fails(
    format($$INSERT INTO public.creative_asset (tenant_id, client_id, kind, name, storage_path)
             VALUES (%L, %L, 'logo', 'Cross-client', %L)$$,
           t.id('A'), t.id('c1'), t.id('A')::text || '/' || gen_random_uuid()::text || '/otro.png'),
    'creative_asset_storage_path_tenant_check',
    'creative_asset rechaza storage_path de otro cliente'
);

SELECT t.fails(
    format($$INSERT INTO public.creative_asset (tenant_id, client_id, kind, name, storage_path)
             VALUES (%L, %L, 'logo', 'Traversal', %L)$$,
           t.id('A'), t.id('c1'), t.id('A')::text || '/' || t.id('c1')::text || '/../secreto.png'),
    'creative_asset_storage_path_tenant_check',
    'creative_asset rechaza path traversal con ..'
);

INSERT INTO public.ad_reference (id, tenant_id, client_id, industry, brand_name, title, storage_path)
VALUES (
    t.set_id('ar_ok', gen_random_uuid()),
    t.id('A'),
    t.id('c1'),
    'gastronomia',
    'Marca Ref',
    'Anuncio ganador',
    t.id('A')::text || '/refs/ad1.png'
);
SELECT t.eq('ad_reference acepta storage_path propio del tenant',
    t.cnt($$SELECT 1 FROM public.ad_reference WHERE id = '$$ || t.id('ar_ok') || $$'$$), 1);

SELECT t.fails(
    format($$INSERT INTO public.ad_reference (tenant_id, industry, brand_name, title, storage_path)
             VALUES (%L, 'gastronomia', 'Ref', 'Ajeno', %L)$$,
           t.id('A'), t.id('B')::text || '/refs/ad2.png'),
    'ad_reference_storage_path_tenant_check',
    'ad_reference rechaza storage_path de otro tenant'
);

SELECT t.fails(
    format($$INSERT INTO public.ad_reference (tenant_id, industry, brand_name, title, storage_path)
             VALUES (%L, 'gastronomia', 'Ref', 'Traversal', %L)$$,
           t.id('A'), t.id('A')::text || '/../otro/ad.png'),
    'ad_reference_storage_path_tenant_check',
    'ad_reference rechaza path traversal con ..'
);

-- ---------------------------------------------------------------- GF-05: Storage bucket sin SVG + política FOR UPDATE
SELECT t.as_postgres();
CREATE SCHEMA storage;
CREATE TABLE storage.buckets (
    id text PRIMARY KEY,
    name text NOT NULL,
    public boolean NOT NULL DEFAULT false,
    file_size_limit bigint,
    allowed_mime_types text[]
);
CREATE TABLE storage.objects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket_id text NOT NULL REFERENCES storage.buckets(id),
    name text NOT NULL,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA storage TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
CREATE FUNCTION storage.foldername(name text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$ SELECT string_to_array(name, '/') $$;
GRANT EXECUTE ON FUNCTION storage.foldername(text) TO authenticated;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('creative-assets', 'creative-assets', false, 10485760, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml']);

-- Aplicar el mismo bloque de endurecimiento sobre storage
UPDATE storage.buckets
   SET allowed_mime_types = array_remove(allowed_mime_types, 'image/svg+xml')
 WHERE id = 'creative-assets';

CREATE POLICY creative_assets_storage_read ON storage.objects FOR SELECT TO authenticated
    USING (bucket_id = 'creative-assets' AND (storage.foldername(name))[1] = (SELECT private.current_tenant())::text AND (SELECT private.can_view_strategy()));
CREATE POLICY creative_assets_storage_update ON storage.objects FOR UPDATE TO authenticated
    USING (
        bucket_id = 'creative-assets'
        AND name !~ '(^|/)\.\.(/|$)'
        AND (storage.foldername(name))[1] = (SELECT private.current_tenant())::text
        AND (SELECT private.can_edit_strategy())
    )
    WITH CHECK (
        bucket_id = 'creative-assets'
        AND name !~ '(^|/)\.\.(/|$)'
        AND (storage.foldername(name))[1] = (SELECT private.current_tenant())::text
        AND (SELECT private.can_edit_strategy())
    );

SELECT t.eq('bucket creative-assets ya no permite image/svg+xml',
    (SELECT 'image/svg+xml'::text = ANY (allowed_mime_types) FROM storage.buckets WHERE id = 'creative-assets'), false);

INSERT INTO storage.objects (bucket_id, name) VALUES
    ('creative-assets', t.id('A')::text || '/foto.png'),
    ('creative-assets', t.id('B')::text || '/ajena.png');

SELECT t.as_m('a1');
UPDATE storage.objects SET metadata = '{"upsert":true}'::jsonb WHERE name = t.id('A')::text || '/foto.png';
SELECT t.eq('tenant A puede actualizar su propio objeto en creative-assets (upsert)',
    t.val($$SELECT metadata ->> 'upsert' FROM storage.objects WHERE name = '$$ || t.id('A')::text || $$/foto.png'$$), 'true');

UPDATE storage.objects SET metadata = '{"hack":true}'::jsonb WHERE name = t.id('B')::text || '/ajena.png';
SELECT t.as_postgres();
SELECT t.eq('tenant A no modifica objetos de tenant B en storage.objects',
    t.val($$SELECT coalesce(metadata ->> 'hack', 'no') FROM storage.objects WHERE name = '$$ || t.id('B')::text || $$/ajena.png'$$), 'no');

SELECT t.as_m('a1');
SELECT t.fails(
    format($$UPDATE storage.objects SET name = %L WHERE name = %L$$,
           t.id('B')::text || '/movido.png', t.id('A')::text || '/foto.png'),
    'row-level security',
    'WITH CHECK impide mover objeto hacia la carpeta de otro tenant'
);

-- ---------------------------------------------------------------- GF-07: patch_creative_pack_item aislado por RLS y permisos
SELECT t.as_m('a1');
INSERT INTO public.creative_pack (id, tenant_id, client_id, kind, title, items, created_by)
VALUES (
    t.set_id('pk1', gen_random_uuid()),
    t.id('A'),
    t.id('c1'),
    'post_pack',
    'Pack seguro',
    '[{"index":1,"headline":"Original 1"},{"index":2,"headline":"Original 2"}]'::jsonb,
    t.id('a1')
);

SELECT t.eq('patch_creative_pack_item actualiza atómicamente una pieza propia',
    ((public.patch_creative_pack_item(t.id('pk1'), 0, '{"headline":"Editado 1"}'::jsonb)).items -> 0 ->> 'headline'),
    'Editado 1');

SELECT t.as_m('b1');
SELECT t.fails(
    format($$SELECT public.patch_creative_pack_item(%L, 0, '{"headline":"Intruso"}'::jsonb)$$, t.id('pk1')),
    'No encontramos ese pack visual',
    'otro tenant no puede ver ni parchear un creative_pack ajeno'
);

SELECT t.as_m('a5'); -- VIEWER: tiene contenidos:view pero NO contenidos:manage
SELECT t.fails(
    format($$SELECT public.patch_creative_pack_item(%L, 1, '{"headline":"Sin permiso"}'::jsonb)$$, t.id('pk1')),
    'No encontramos ese pack visual|row-level security',
    'rol de solo lectura no puede modificar un creative_pack con patch_creative_pack_item'
);

-- ---------------------------------------------------------------- GF-08: Cuota IA anti-Denial-of-Wallet
SELECT t.as_anon();
SELECT t.fails(
    format($$SELECT public.check_creative_rate_limit(%L, 5)$$, t.id('A')),
    'permission denied',
    'anon no ejecuta check_creative_rate_limit'
);

SELECT t.as_m('a1');
SELECT t.fails(
    format($$SELECT public.check_creative_rate_limit(%L, 5)$$, t.id('A')),
    'permission denied',
    'authenticated no ejecuta check_creative_rate_limit directo'
);
SELECT t.fails(
    format($$SELECT private.check_creative_rate_limit(%L, 5)$$, t.id('A')),
    'permission denied',
    'authenticated no ejecuta private.check_creative_rate_limit'
);

SELECT t.as_postgres();
GRANT USAGE ON SCHEMA t TO service_role;
GRANT SELECT ON t.ids TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO service_role;
SET LOCAL ROLE service_role;
INSERT INTO public.creative_job (tenant_id, member_id, client_id, kind, status, created_at)
VALUES
    (t.id('A'), t.id('a1'), t.id('c1'), 'suggest_headlines', 'done', now() - interval '2 hours'),
    (t.id('A'), t.id('a1'), t.id('c1'), 'suggest_headlines', 'done', now() - interval '20 minutes'),
    (t.id('A'), t.id('a1'), t.id('c1'), 'generate_repurpose', 'done', now() - interval '10 minutes');

SELECT t.eq('jobs de más de 1 hora no cuentan contra la cuota actual',
    public.check_creative_rate_limit(t.id('A'), 3), 2);

INSERT INTO public.creative_job (tenant_id, member_id, client_id, kind, status, created_at)
VALUES (t.id('A'), t.id('a1'), t.id('c1'), 'generate_visual_image', 'done', now() - interval '1 minute');

SELECT t.fails(
    format($$SELECT public.check_creative_rate_limit(%L, 3)$$, t.id('A')),
    'Alcanzaste el límite de 3 generaciones de IA por hora',
    'rechaza abuso cuando se alcanza el tope horario de la agencia'
);

SELECT t.eq('la cuota está aislada por tenant (Agencia Sur sigue en 0)',
    public.check_creative_rate_limit(t.id('B'), 3), 0);

-- ---------------------------------------------------------------- GF-09: is_app_developer exige email_confirmed_at IS NOT NULL
SELECT t.as_postgres();
INSERT INTO public.app_developer (email) VALUES ('beto@norte.test');
SELECT t.as_m('a2');
SELECT t.eq('email en app_developer pero sin confirmar → false', public.is_app_developer(), false);
SELECT t.fails('SELECT public.dev_clear_logs(NULL)', 'Solo los desarrolladores', 'sin email confirmado no borra logs');

SELECT t.as_postgres();
UPDATE auth.users SET email_confirmed_at = now() WHERE id = t.u(102);
SELECT t.as_m('a2');
SELECT t.eq('email confirmado en app_developer → true', public.is_app_developer(), true);

ROLLBACK;
