BEGIN;
-- La posición en el arreglo solo es una coordenada de presentación. Cada
-- lámina tiene una identidad, una versión de texto y una secuencia de imágenes.
CREATE FUNCTION private.creative_item_versions() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
    next_items jsonb := '[]';
    it jsonb;
    prior jsonb;
    seen text[] := '{}';
    media constant text[] := ARRAY['image_url','storage_path','image_generation','image_committed'];
BEGIN
    IF TG_OP = 'UPDATE' AND jsonb_array_length(NEW.items) <> jsonb_array_length(OLD.items) THEN
        RAISE EXCEPTION 'Cambió la composición del pack. Volvé a abrirlo.' USING ERRCODE = '23514';
    END IF;
    FOR it IN SELECT value FROM jsonb_array_elements(NEW.items) LOOP
        IF jsonb_typeof(it) <> 'object' THEN
            RAISE EXCEPTION 'La lámina no es válida.' USING ERRCODE = '22023';
        END IF;
        IF TG_OP = 'INSERT' THEN
            it := it || jsonb_build_object('item_id',gen_random_uuid(),'edit_version',0,'image_generation',0,'image_committed',0);
        ELSE
            SELECT value INTO prior FROM jsonb_array_elements(OLD.items) WHERE value->>'item_id' = it->>'item_id';
            IF prior IS NULL OR it->>'item_id' = ANY(seen) OR prior->'edit_version' IS DISTINCT FROM it->'edit_version' THEN
                RAISE EXCEPTION 'La lámina cambió. Conservá tu texto y volvé a abrir el pack.' USING ERRCODE = '23514';
            END IF;
            seen := array_append(seen, it->>'item_id');
            -- El guardado del editor nunca modifica archivos ni reservas, ni
            -- siquiera cuando se envió antes de terminar la generación.
            IF current_user <> 'service_role' THEN
                it := (it - media) || (SELECT coalesce(jsonb_object_agg(key,value),'{}') FROM jsonb_each(prior) WHERE key = ANY(media));
            END IF;
            IF it - media IS DISTINCT FROM prior - media THEN
                it := it || jsonb_build_object('edit_version',(prior->>'edit_version')::bigint+1);
            END IF;
        END IF;
        next_items := next_items || jsonb_build_array(it);
    END LOOP;
    NEW.items := next_items;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.creative_item_versions() FROM PUBLIC, anon, authenticated;
-- No se inventan fechas de edición para los packs existentes.
ALTER TABLE public.creative_pack DISABLE TRIGGER b_touch_updated_at;
UPDATE public.creative_pack p SET items = (
    SELECT jsonb_agg(it || jsonb_build_object('item_id',gen_random_uuid(),'edit_version',0,'image_generation',0,'image_committed',0) ORDER BY n)
    FROM jsonb_array_elements(p.items) WITH ORDINALITY AS i(it,n)
) WHERE jsonb_array_length(items) > 0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(items) it WHERE jsonb_typeof(it) <> 'object');
ALTER TABLE public.creative_pack ENABLE TRIGGER b_touch_updated_at;
CREATE TRIGGER c_creative_item_versions BEFORE INSERT OR UPDATE OF items ON public.creative_pack
    FOR EACH ROW EXECUTE FUNCTION private.creative_item_versions();

-- Dos transacciones breves. Con generación nula se reserva antes de llamar al
-- proveedor. Con número de generación solo se adjunta el último encargo.
CREATE FUNCTION public.creative_image(p_tenant uuid, p_client uuid, p_pack uuid, p_item uuid, p_edit_version bigint,
    p_generation bigint DEFAULT NULL, p_url text DEFAULT NULL, p_path text DEFAULT NULL)
RETURNS public.creative_pack LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    pack public.creative_pack;
    it jsonb;
    idx integer;
    generation bigint;
BEGIN
    SELECT * INTO pack FROM public.creative_pack WHERE tenant_id=p_tenant AND client_id=p_client AND id=p_pack FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'No encontramos el pack.' USING ERRCODE = 'P0002'; END IF;
    SELECT i.value, i.n-1 INTO it, idx FROM jsonb_array_elements(pack.items) WITH ORDINALITY i(value,n)
    WHERE i.value->>'item_id'=p_item::text;
    IF NOT FOUND THEN RAISE EXCEPTION 'La lámina ya no está disponible.' USING ERRCODE = 'P0002'; END IF;
    generation := (it->>'image_generation')::bigint;
    IF p_generation IS NULL THEN
        IF (it->>'edit_version')::bigint IS DISTINCT FROM p_edit_version THEN
            RAISE EXCEPTION 'La lámina cambió. Volvé a cargar el pack antes de generar.' USING ERRCODE = '23514';
        END IF;
        it := it || jsonb_build_object('image_generation',generation+1);
    ELSE
        IF p_generation <> generation OR (it->>'image_committed')::bigint >= p_generation THEN
            RAISE EXCEPTION 'La generación ya se completó o hay una solicitud más reciente.' USING ERRCODE = '23514';
        END IF;
        IF coalesce(p_url,'') NOT LIKE 'https://%' OR coalesce(p_path,'') NOT LIKE p_tenant::text || '/' || p_client::text || '/packs/%' THEN
            RAISE EXCEPTION 'Falta el archivo generado.' USING ERRCODE = '22023';
        END IF;
        it := it || jsonb_build_object('image_url',p_url,'storage_path',p_path,'image_committed',generation);
    END IF;
    UPDATE public.creative_pack SET items = jsonb_set(pack.items,ARRAY[idx::text],it,false)
    WHERE id=p_pack AND tenant_id=p_tenant RETURNING * INTO STRICT pack;
    RETURN pack;
END $$;
REVOKE ALL ON FUNCTION public.creative_image(uuid,uuid,uuid,uuid,bigint,bigint,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.creative_image(uuid,uuid,uuid,uuid,bigint,bigint,text,text) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
