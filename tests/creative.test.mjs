// Tests del Estudio Creativo IA (Fase 1): validaciones puras, protección anti-SSRF, conversión 1→7 formatos a content_item
// y flujo completo en modo demo (investigar marca, productos, públicos, 25 titulares, repurposing y mandar al calendario).
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };

const CR = await import('../js/data/creative.js');
const MA = await import('../js/data/meta-ads.js');
const ST = await import('../js/modules/strategy.js');
const CC = await import('../js/modules/content.js');
const PM = await import('../js/portal/model.js');
const PD = await import('../js/portal/demo.js');
const { CHANNELS, FORMATS } = await import('../js/data/strategy.js');
const { setDemoPersona, table } = await import('../js/demo/db.js');

test('isSafePublicUrl: permite https público y bloquea http, localhost, IPs privadas y credenciales', () => {
  assert.equal(CR.isSafePublicUrl('https://panaderialopez.com.ar/productos'), true);
  assert.equal(CR.isSafePublicUrl('https://sub.dominio.org:443/nota?a=1'), true);
  assert.equal(CR.isSafePublicUrl('http://ejemplo.com'), false);
  assert.equal(CR.isSafePublicUrl('https://localhost/admin'), false);
  assert.equal(CR.isSafePublicUrl('https://foo.local/api'), false);
  assert.equal(CR.isSafePublicUrl('https://127.0.0.1/'), false);
  assert.equal(CR.isSafePublicUrl('https://10.0.0.5/'), false);
  assert.equal(CR.isSafePublicUrl('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(CR.isSafePublicUrl('https://192.168.1.1/'), false);
  assert.equal(CR.isSafePublicUrl('https://100.64.0.1/'), false);
  assert.equal(CR.isSafePublicUrl('https://100.127.255.254/'), false);
  assert.equal(CR.isSafePublicUrl('https://[::1]/'), false);
  assert.equal(CR.isSafePublicUrl('https://[::ffff:127.0.0.1]/'), false);
  assert.equal(CR.isSafePublicUrl('https://[::ffff:100.64.0.1]/'), false);
  assert.equal(CR.isSafePublicUrl('https://[0:0:0:0:0:ffff:7f00:1]/'), false);
  assert.equal(CR.isSafePublicUrl('https://user:pass@ejemplo.com'), false);
  assert.equal(CR.isSafePublicUrl('https://ejemplo.com:8443/'), false);
  assert.equal(CR.isSafePublicUrl('no-es-url'), false);
});

test('validaciones puras: productError, audienceError, ideaError', () => {
  assert.equal(CR.productError({ name: '' }), 'Escribí el nombre del producto o servicio (hasta 160 caracteres).');
  assert.equal(CR.productError({ name: 'Pack', url: 'http://inseguro.com' }), 'El link del producto tiene que ser una URL pública con https://.');
  assert.equal(CR.productError({ name: 'Pack', url: 'https://ejemplo.com/pack', highlights: ['A', 'B'] }), '');

  assert.equal(CR.audienceError({ name: '' }), 'Escribí el nombre del público (hasta 160 caracteres).');
  assert.equal(CR.audienceError({ name: 'Familias', pain_points: Array(16).fill('x') }), 'Podés cargar hasta 15 dolores.');
  assert.equal(CR.audienceError({ name: 'Familias', pain_points: ['Demoras'], desired_outcomes: ['Rapidez'], objections: ['Precio'] }), '');

  assert.equal(CR.ideaError({ client_id: '', title: 'Hola' }), 'Elegí el cliente.');
  assert.equal(CR.ideaError({ client_id: 'c1', source_kind: 'url', source_url: 'https://127.0.0.1/x', title: 'Nota' }), 'Pegá una URL pública válida con https:// para leer la noticia.');
  assert.equal(CR.ideaError({ client_id: 'c1', source_kind: 'free', title: '' }), 'Escribí un título o idea (hasta 240 caracteres).');
  assert.equal(CR.ideaError({ client_id: 'c1', source_kind: 'url', source_url: 'https://ejemplo.com/noticia', title: 'Tendencia 2026' }), '');
});

test('formatOutputToContentItem: los 7 formatos generan content_item válidos según enums de content.js', () => {
  const client = table('client').get('c1');
  const strategy = table('client_strategy').find(s => s.client_id === 'c1');
  const outputs = CR.simulateRepurpose(client, strategy, { title: 'Desayuno artesanal en 5 minutos', angle: 'practical_guide' });
  const idea = { id: 'test-idea', client_id: 'c1', title: 'Desayuno artesanal en 5 minutos', outputs };

  assert.equal(CR.OUTPUT_FORMATS.length, 7);
  for (const fm of CR.OUTPUT_FORMATS) {
    const item = CR.formatOutputToContentItem(idea, fm.key, { client_id: 'c1', publish_on: '2026-12-10', status: 'idea' });
    assert.ok(CHANNELS.includes(item.channel), `Canal inválido en ${fm.key}: ${item.channel}`);
    assert.ok(FORMATS.includes(item.format), `Formato inválido en ${fm.key}: ${item.format}`);
    assert.equal(CC.validateItem(item), '', `Validación fallida en ${fm.key}`);
    assert.ok(item.title.length > 0 && item.title.length <= 200);
    assert.ok(item.copy && item.copy.length > 10 && item.copy.length <= 10000);
  }
  assert.ok(CR.summarizeAudience({ name: 'Familias', pain_points: ['a', 'b'], desired_outcomes: ['c'], objections: ['d'] }).includes('Familias'));
  const ctx = CR.buildBrandContext(strategy, { id: 'p1', name: 'Medialunas', summary: 'Ricas', highlights: ['Manteca'] }, null);
  assert.equal(ctx.locale, 'es-AR');
  assert.equal(ctx.product.name, 'Medialunas');
});

test('flujo completo en modo demo: research_brand, research_product, 25 titulares, repurposing 1→7 y mandar al calendario', async () => {
  setDemoPersona('m1'); // dueña: permisos completos
  // 1. Investigar marca con IA
  const brandRes = await ST.demoApi.researchBrand(null, 'c1', 'https://panaderialopez.com.ar');
  assert.equal(brandRes.source_url, 'https://panaderialopez.com.ar');
  assert.ok(brandRes.research.summary && brandRes.research.brand_colors.length >= 2);
  assert.ok(brandRes.research.products.length >= 1 && brandRes.research.audiences.length >= 1);

  // 2. Guardar producto e investigar públicos específicos
  const prod = await ST.demoApi.saveProduct(null, null, { client_id: 'c1', name: 'Pan dulce artesanal', price_text: '$19.500', summary: 'Receta familiar con frutos secos.', highlights: ['Sin conservantes'] });
  assert.ok(prod.id);
  const prodAuds = await ST.demoApi.researchProduct(null, 'c1', prod.id);
  assert.ok(prodAuds.audiences.length >= 3);
  const savedAud = await ST.demoApi.saveAudience(null, null, { client_id: 'c1', product_id: prod.id, ...prodAuds.audiences[0], approved: true });
  assert.equal(savedAud.product_id, prod.id);

  // 3. Sugerir 25 titulares en Contenidos
  const hlRes = await CC.demoApi.suggestHeadlines(null, 'c1', { product_id: prod.id, topic: 'Pan dulce de fin de año', count: 25 });
  assert.equal(hlRes.headlines.length, 25);

  // 4. Generar idea → 7 formatos usando el primer titular
  const first = hlRes.headlines[0];
  const genRes = await CC.demoApi.generateRepurpose(null, {
    client_id: 'c1', product_id: prod.id, audience_id: savedAud.id,
    source_kind: 'headline', title: first.title, brief: first.brief, angle: first.angle,
  });
  assert.ok(genRes.idea.id);
  assert.equal(Object.keys(genRes.idea.outputs).length, 7);

  // 5. Mandar 2 formatos al calendario de Contenidos y verificar que se crearon content_item reales
  const beforeCount = table('content_item').list(i => i.client_id === 'c1').length;
  for (const key of ['carousel', 'newsletter']) {
    const payload = CR.formatOutputToContentItem(genRes.idea, key, { client_id: 'c1', publish_on: '2026-12-18', status: 'idea' });
    const created = await CC.demoApi.save(null, null, payload);
    assert.ok(created.id);
  }
  const afterCount = table('content_item').list(i => i.client_id === 'c1').length;
  assert.equal(afterCount, beforeCount + 2);
});

test('Fase 2 Estudio Visual: validaciones, activos creativos, carrusel visual, pack Ads TOFU/MOFU/BOFU y envío al calendario', async () => {
  assert.equal(CR.assetError({ kind: 'otro', name: 'X' }), 'Elegí el tipo de activo creativo.');
  assert.equal(CR.assetError({ kind: 'persona', name: '' }), 'Escribí el nombre del activo (hasta 160 caracteres).');
  assert.equal(CR.assetError({ kind: 'persona', name: 'Ana', image_url: 'http://mal.com/a.png' }), 'El link de la imagen tiene que empezar con https://.');
  assert.equal(CR.assetError({ kind: 'moodboard', name: 'Cálido', image_url: 'https://cdn.ejemplo.com/m.jpg', tags: ['luz'] }), '');

  assert.equal(CR.packError({ client_id: 'c1', kind: 'invalido', title: 'X' }), 'Tipo de pack visual inválido.');
  assert.equal(CR.packError({ client_id: 'c1', kind: 'ad_pack', title: 'Campaña Q4', funnel_stage: 'all', aspect_ratio: '4:5' }), '');

  setDemoPersona('m1');
  // 1. Crear activo creativo en Estrategia
  const asset = await ST.demoApi.saveCreativeAsset(null, null, {
    client_id: 'c1', kind: 'outfit', name: 'Delantal lino crudo', description: 'Look artesanal real.', tags: ['local', 'lino'],
  });
  assert.ok(asset.id);

  // 2. Generar Carrusel visual slide-by-slide usando el activo
  const carRes = await CC.demoApi.generateVisualPack(null, {
    client_id: 'c1', kind: 'carousel_visual', title: '5 pasos de nuestro amasado',
    aspect_ratio: '4:5', slide_count: 5, break_brand_aesthetic: false, asset_ids: [asset.id],
  });
  assert.equal(carRes.pack.items.length, 5);
  const carItem = CR.packItemToContentItem(carRes.pack, 0, { client_id: 'c1', publish_on: '2026-12-20', status: 'idea' });
  assert.equal(carItem.channel, 'instagram');
  assert.equal(carItem.format, 'carousel');
  assert.equal(CC.validateItem(carItem), '');

  // 3. Generar Pack de Ads TOFU/MOFU/BOFU con toggle «Romper estética institucional»
  const adRes = await CC.demoApi.generateVisualPack(null, {
    client_id: 'c1', kind: 'ad_pack', title: 'Ads WhatsApp Diciembre',
    funnel_stage: 'all', aspect_ratio: '9:16', break_brand_aesthetic: true, asset_ids: [asset.id],
  });
  assert.equal(adRes.pack.break_brand_aesthetic, true);
  assert.equal(adRes.pack.items.length, 6);
  assert.deepEqual([...new Set(adRes.pack.items.map(x => x.stage))], ['tofu', 'mofu', 'bofu']);

  // 4. Mandar un anuncio del pack al calendario y validar content_item real
  const before = table('content_item').list(i => i.client_id === 'c1').length;
  const adItem = CR.packItemToContentItem(adRes.pack, 0, { client_id: 'c1', publish_on: '2026-12-21', status: 'in_progress' });
  assert.equal(adItem.channel, 'ads');
  assert.equal(adItem.format, 'ad');
  assert.equal(CC.validateItem(adItem), '');
  const savedAd = await CC.demoApi.save(null, null, adItem);
  assert.ok(savedAd.id);
  assert.equal(table('content_item').list(i => i.client_id === 'c1').length, before + 1);
});

test('Fase 3 Clonador de Ads + Biblioteca por rubro: validaciones, Meta Ad Library URL, análisis Vision y clonado', async () => {
  assert.equal(CR.adReferenceError({ brand_name: '', title: 'X', industry: 'fitness' }), 'Escribí la marca de referencia (hasta 120 caracteres).');
  assert.equal(CR.adReferenceError({ brand_name: 'Ref', title: 'Split', industry: 'inexistente' }), 'Elegí el rubro del anuncio.');
  assert.equal(CR.adReferenceError({ brand_name: 'Ref', title: 'Split', industry: 'fitness', source_url: 'http://bad.com' }), 'El link de origen tiene que empezar con https://.');
  assert.equal(CR.adReferenceError({ brand_name: 'Ref', title: 'Split', industry: 'fitness', source_url: 'https://www.facebook.com/ads/library/?q=fit' }), '');

  const libUrl = CR.metaAdLibraryUrl('panaderia artesanal', 'AR');
  assert.ok(libUrl.startsWith('https://www.facebook.com/ads/library/?') && libUrl.includes('country=AR') && libUrl.includes('panaderia'));
  const pinUrl = CR.pinterestAdSearchUrl('skincare');
  assert.ok(pinUrl.startsWith('https://www.pinterest.com/search/pins/?q=') && pinUrl.includes('skincare'));

  setDemoPersona('m1');
  // 1. Analizar anuncio con Vision simulada
  const ana = await CC.demoApi.analyzeAd(null, { client_id: 'c1', brand_name: 'Rival Bakery', industry: 'gastronomia', ad_copy: '¿Te quedaste sin medialunas el domingo? Reservá con 10% OFF.' });
  assert.ok(ana.analysis.hook_type && ana.analysis.why_it_works);
  assert.equal(ana.suggested_stage, 'bofu');

  // 2. Guardar en biblioteca por rubro
  const ref = await CC.demoApi.saveAdReference(null, null, {
    brand_name: 'Rival Bakery', title: 'Promo domingo 10% OFF', industry: 'gastronomia',
    funnel_stage: ana.suggested_stage, ad_copy: 'Reservá con 10% OFF.', analysis: ana.analysis,
  });
  assert.ok(ref.id);

  // 3. Clonar en 3 variantes adaptadas al cliente c1 y mandar al calendario
  const cloned = await CC.demoApi.cloneAd(null, {
    client_id: 'c1', reference_id: ref.id, product_id: 'cp1', audience_id: 'aud1',
    aspect_ratio: '4:5', break_brand_aesthetic: true,
  });
  assert.equal(cloned.pack.kind, 'ad_clone');
  assert.equal(cloned.pack.reference_id, ref.id);
  assert.equal(cloned.pack.items.length, 3);

  const item = CR.packItemToContentItem(cloned.pack, 0, { client_id: 'c1', publish_on: '2026-12-22', status: 'idea' });
  assert.equal(item.channel, 'ads');
  assert.equal(item.format, 'ad');
  assert.equal(CC.validateItem(item), '');
});

test('Fase 4 Publicación directa y Meta Ads: scopes escritura, validaciones y flujo demo', async () => {
  // Scopes de escritura opcionales (sin romper el default ads_read)
  assert.deepEqual(MA.META_SCOPES, ['ads_read']);
  assert.ok(MA.META_PUBLISH_SCOPES.includes('ads_management') && MA.META_PUBLISH_SCOPES.includes('instagram_content_publish') && MA.META_PUBLISH_SCOPES.includes('pages_manage_posts'));
  const uWrite = new URL(MA.metaAuthUrl({ appId: '123', redirectUri: 'https://x.supabase.co/functions/v1/connections-hook', state: 's'.repeat(43), write: true }));
  assert.ok(uWrite.searchParams.get('scope').includes('instagram_content_publish'));

  // Validaciones puras
  assert.equal(CR.publishSocialError({ client_id: 'c1', target: 'instagram_post', caption: 'Hola', media_url: '' }), 'Instagram requiere una URL pública https:// de la imagen o video.');
  assert.equal(CR.publishSocialError({ client_id: 'c1', target: 'facebook_post', caption: 'Hola', media_url: '' }), '');
  assert.equal(CR.metaCampaignError({ client_id: 'c1', ad_account_id: 'mal', campaign_name: 'X', objective: 'OUTCOME_LEADS', daily_budget_cents: 1500 }), 'Elegí una cuenta publicitaria de Meta válida (act_…).');
  assert.equal(CR.metaCampaignError({ client_id: 'c1', ad_account_id: 'act_12345', campaign_name: 'Promo', objective: 'OUTCOME_LEADS', daily_budget_cents: 1500 }), '');

  // Flujo demo: publicar pieza en Facebook y crear campaña pausada en Meta Ads
  setDemoPersona('m1');
  const anyItem = table('content_item').find(i => i.client_id === 'c1');
  const pubRes = await CC.demoApi.publishSocial(null, {
    client_id: 'c1', content_item_id: anyItem.id, target: 'facebook_post', caption: 'Medialunas recién salidas del horno.',
  });
  assert.equal(pubRes.job.status, 'published');
  assert.ok(pubRes.job.external_url.startsWith('https://www.facebook.com/'));
  assert.equal(pubRes.item.status, 'published');

  const campRes = await CC.demoApi.createMetaCampaign(null, {
    client_id: 'c1', ad_account_id: 'act_9876543210', campaign_name: 'Campaña WhatsApp Fin de Semana',
    objective: 'OUTCOME_LEADS', daily_budget_cents: 2500, currency: 'USD', cta: 'SEND_WHATSAPP_MESSAGE', initial_status: 'PAUSED',
  });
  assert.equal(campRes.job.target, 'meta_ad_campaign');
  assert.equal(campRes.job.status, 'paused');
  assert.ok(campRes.job.external_url.startsWith('https://adsmanager.facebook.com/'));
});

test('Generación de imágenes IA: renderVisualCardDataUrl, asset_url en packItemToContentItem y generateVisualImage demo', async () => {
  const svgUrl = CR.renderVisualCardDataUrl({ headline: 'Medialunas de domingo', subtext: 'Recién horneadas', badge: 'TOFU', cta: 'Pedir hoy', brand: 'Panadería López', aspectRatio: '4:5' });
  assert.ok(svgUrl.startsWith('data:image/svg+xml;charset=utf-8,'));
  const decoded = decodeURIComponent(svgUrl);
  assert.ok(decoded.includes('Medialunas de') && decoded.includes('domingo'));

  setDemoPersona('m1');
  const adRes = await CC.demoApi.generateVisualPack(null, {
    client_id: 'c1', kind: 'ad_pack', title: 'Pack con imágenes IA',
    funnel_stage: 'tofu', aspect_ratio: '4:5', break_brand_aesthetic: false,
  });
  const imgRes = await CC.demoApi.generateVisualImage(null, {
    client_id: 'c1', pack_id: adRes.pack.id, item_id: adRes.pack.items[0].item_id, edit_version: 0,
  });
  assert.ok(imgRes.image_url.startsWith('data:image/svg+xml;'));
  assert.equal(imgRes.pack.items[0].image_url, imgRes.image_url);

  // Si la pieza tiene una URL https:// de Storage, packItemToContentItem la propaga a asset_url
  const withHttps = { ...imgRes.pack, items: [{ ...imgRes.pack.items[0], image_url: 'https://kogtwhzpehxtmymbzsah.supabase.co/storage/v1/object/sign/creative-assets/x.png' }] };
  const ci = CR.packItemToContentItem(withHttps, 0, { client_id: 'c1', status: 'idea' });
  assert.equal(ci.asset_url, 'https://kogtwhzpehxtmymbzsah.supabase.co/storage/v1/object/sign/creative-assets/x.png');
  assert.equal(CC.validateItem(ci), '');
});

test('Estudio Visual ampliado: generar Posts, Carruseles e Historias con IA, clonar en esos formatos y publicar Historia', async () => {
  assert.deepEqual(CR.VISUAL_PACK_KINDS.map(k => k.key), ['ad_pack', 'post_pack', 'carousel_visual', 'story_pack']);
  assert.deepEqual(CR.CLONE_FORMATS.map(f => f.key), ['ad', 'post', 'carousel', 'story']);
  assert.equal(CR.packError({ client_id: 'c1', kind: 'post_pack', title: 'Lanzamiento', aspect_ratio: '4:5' }), '');
  assert.equal(CR.packError({ client_id: 'c1', kind: 'story_pack', title: 'Detrás de escena', aspect_ratio: '9:16' }), '');

  setDemoPersona('m1');

  // 1. Generar Posts visuales (LinkedIn) + imagen IA + mandar al calendario
  const postRes = await CC.demoApi.generateVisualPack(null, {
    client_id: 'c1', kind: 'post_pack', title: '40 años de receta familiar',
    channel: 'linkedin', post_count: 3, aspect_ratio: '4:5', break_brand_aesthetic: false,
  });
  assert.equal(postRes.pack.kind, 'post_pack');
  assert.equal(postRes.pack.items.length, 3);
  assert.equal(CR.packTargetFormat(postRes.pack), 'post');
  const postImg = await CC.demoApi.generateVisualImage(null, { client_id: 'c1', pack_id: postRes.pack.id, item_id: postRes.pack.items[0].item_id, edit_version: 0 });
  assert.ok(postImg.image_url.startsWith('data:image/svg+xml;'));
  const postItem = CR.packItemToContentItem(postRes.pack, 0, { client_id: 'c1', publish_on: '2026-12-23', status: 'idea' });
  assert.equal(postItem.channel, 'linkedin');
  assert.equal(postItem.format, 'post');
  assert.equal(CC.validateItem(postItem), '');
  const savedPost = await CC.demoApi.save(null, null, postItem);
  assert.ok(savedPost.id);

  // 2. Generar Secuencia de Historias (9:16 default) + imagen IA + enviar secuencia completa e historia individual
  const storyRes = await CC.demoApi.generateVisualPack(null, {
    client_id: 'c1', kind: 'story_pack', title: 'Domingo de medialunas calientes',
    story_count: 4, break_brand_aesthetic: true,
  });
  assert.equal(storyRes.pack.kind, 'story_pack');
  assert.equal(storyRes.pack.aspect_ratio, '9:16');
  assert.equal(storyRes.pack.items.length, 4);
  assert.equal(CR.packTargetFormat(storyRes.pack), 'story');
  assert.ok(storyRes.pack.items[0].sticker && storyRes.pack.items[0].frame_role);
  const storyImg = await CC.demoApi.generateVisualImage(null, { client_id: 'c1', pack_id: storyRes.pack.id, item_id: storyRes.pack.items[0].item_id, edit_version: 0 });
  assert.ok(storyImg.image_url.startsWith('data:image/svg+xml;'));
  // Secuencia completa en 1 content_item
  const wholeStory = CR.packItemToContentItem(storyRes.pack, null, { client_id: 'c1', publish_on: '2026-12-24', status: 'idea' });
  assert.equal(wholeStory.channel, 'instagram');
  assert.equal(wholeStory.format, 'story');
  assert.ok(wholeStory.copy.includes('Historia 1') && wholeStory.copy.includes('Historia 4'));
  assert.equal(CC.validateItem(wholeStory), '');
  // Historia individual
  const oneStory = CR.packItemToContentItem(storyRes.pack, 1, { client_id: 'c1', publish_on: '2026-12-24', status: 'in_progress' });
  assert.equal(oneStory.channel, 'instagram');
  assert.equal(oneStory.format, 'story');
  assert.ok(oneStory.title.includes('Historia 2'));
  assert.equal(CC.validateItem(oneStory), '');

  // 3. Clonar referencia adaptándola como Post, Carrusel e Historias
  const clonePost = await CC.demoApi.cloneAd(null, {
    client_id: 'c1', brand_name: 'Ref', title: 'Split', industry: 'gastronomia', ad_copy: 'Promo', target_format: 'post',
  });
  assert.equal(CR.packTargetFormat(clonePost.pack), 'post');
  assert.equal(clonePost.pack.items.length, 3);
  assert.equal(CR.packItemToContentItem(clonePost.pack, 0, { client_id: 'c1' }).format, 'post');

  const cloneCar = await CC.demoApi.cloneAd(null, {
    client_id: 'c1', brand_name: 'Ref', title: 'Split', industry: 'gastronomia', ad_copy: 'Promo', target_format: 'carousel',
  });
  assert.equal(CR.packTargetFormat(cloneCar.pack), 'carousel');
  assert.equal(cloneCar.pack.items.length, 5);
  assert.equal(CR.packItemToContentItem(cloneCar.pack, 0, { client_id: 'c1' }).format, 'carousel');

  const cloneStory = await CC.demoApi.cloneAd(null, {
    client_id: 'c1', brand_name: 'Ref', title: 'Split', industry: 'gastronomia', ad_copy: 'Promo', target_format: 'story',
  });
  assert.equal(CR.packTargetFormat(cloneStory.pack), 'story');
  assert.equal(cloneStory.pack.aspect_ratio, '9:16');
  assert.equal(cloneStory.pack.items.length, 4);
  assert.equal(CR.packItemToContentItem(cloneStory.pack, null, { client_id: 'c1' }).format, 'story');

  // 4. Publicación directa de Historia en Instagram (caption opcional, media_url https obligatorio)
  assert.equal(CR.publishSocialError({ client_id: 'c1', target: 'instagram_story', caption: '', media_url: '' }), 'Instagram requiere una URL pública https:// de la imagen o video.');
  assert.equal(CR.publishSocialError({ client_id: 'c1', target: 'instagram_story', caption: '', media_url: 'https://cdn.ejemplo.com/story.png' }), '');
  const pubStory = await CC.demoApi.publishSocial(null, {
    client_id: 'c1', target: 'instagram_story', caption: '', media_url: 'https://cdn.ejemplo.com/story.png',
  });
  assert.equal(pubStory.job.target, 'instagram_story');
  assert.equal(pubStory.job.status, 'published');
  assert.ok(pubStory.job.external_url.includes('/stories/demo/'));
});

test('Fase 6: activo tipo logo, galería multi-lámina asset_urls, generación paralela sin pisarse, Meta auto-targets y portal visual', async () => {
  setDemoPersona('m1');

  // 1. Activo tipo 'logo' e identificación automática
  assert.equal(CR.assetError({ kind: 'logo', name: 'Logo oficial', image_url: 'https://cdn.ejemplo.com/logo.png' }), '');
  const savedLogo = await ST.demoApi.saveCreativeAsset(null, null, {
    client_id: 'c1', kind: 'logo', name: 'Logo oficial', image_url: 'https://cdn.ejemplo.com/logo.png', tags: ['logo', 'identidad'],
  });
  assert.equal(savedLogo.kind, 'logo');
  assert.equal(CR.isLogoAsset(savedLogo), true);
  assert.equal(CR.isLogoAsset({ kind: 'moodboard', name: 'Paleta de invierno', tags: [] }), false);

  // 2. Investigación de marca solo con capturas visuales (ej. perfil de Instagram sin web)
  const igRes = await ST.demoApi.researchBrand(null, 'c1', '', ['data:image/png;base64,iVBORw0KGgo=']);
  assert.ok(igRes.research.summary);
  assert.ok(Array.isArray(igRes.research.brand_colors));

  // 3. Generación concurrente de imágenes tras guardar las ediciones, con refinement sin pisar otras láminas
  const storyPackRes = await CC.demoApi.generateVisualPack(null, {
    client_id: 'c1', kind: 'story_pack', title: 'Secuencia taller', story_count: 3, aspect_ratio: '9:16',
  });
  const pkId = storyPackRes.pack.id;
  const edited = await CC.demoApi.updatePack(null, pkId, { items: storyPackRes.pack.items.map((it, idx) =>
    ({ ...it, headline: `Historia editada ${idx + 1}` })) });
  await Promise.all(edited.items.map((it, idx) =>
    CC.demoApi.generateVisualImage(null, {
      client_id: 'c1', pack_id: pkId, item_id: it.item_id, edit_version: it.edit_version,
      refinement: idx === 1 ? 'luz más cálida' : '',
    }),
  ));
  const updatedPack = table('creative_pack').get(pkId);
  assert.equal(updatedPack.items.length, 3);
  assert.ok(updatedPack.items.every((it, idx) => it.headline === `Historia editada ${idx + 1}` && String(it.image_url || '').startsWith('data:image/svg+xml')));

  // 4. Galería multi-lámina asset_urls end-to-end (Pack -> Content Item -> Portal público)
  updatedPack.items = updatedPack.items.map((_, i) => ({
    ...updatedPack.items[i],
    image_url: `https://kogtwhzpehxtmymbzsah.supabase.co/storage/v1/object/sign/creative-assets/story-${i + 1}.png?token=abc`,
  }));
  const ciPayload = CR.packItemToContentItem(updatedPack, null, { client_id: 'c1', status: 'in_progress', wholeSequence: true });
  assert.equal(ciPayload.asset_url, updatedPack.items[0].image_url);
  assert.equal(ciPayload.asset_urls.length, 3);
  assert.ok(ciPayload.asset_urls.every(CR.isImageAssetUrl));

  const savedCi = await CC.demoApi.save(null, null, ciPayload);
  assert.equal(savedCi.asset_urls.length, 3);
  await CC.demoApi.setStatus(null, savedCi.id, 'internal_review');
  await CC.demoApi.setStatus(null, savedCi.id, 'client_review');

  // Verificar que el portal del cliente expone las 3 láminas como imágenes previsualizables
  const link = await CC.demoApi.createLink(null, 'c1', 'Aprobación Fase 6');
  const portalData = await PD.demoPortalGet(link.token);
  const portalItem = portalData.content.find(x => x.id === savedCi.id);
  assert.ok(portalItem);
  assert.equal(portalItem.asset_urls.length, 3);
  assert.equal(PM.portalAssetUrls(portalItem).filter(PM.isPortalImageUrl).length, 3);

  // 5. Auto-detección de cuentas Meta y validación de carrusel multi-imagen
  const metaTargets = await CC.demoApi.listMetaTargets(null, { client_id: 'c1' });
  assert.ok(metaTargets.pages.length >= 1);
  assert.ok(metaTargets.ig_accounts.length >= 1);
  assert.equal(CR.publishSocialError({
    client_id: 'c1', target: 'instagram_carousel', caption: 'Carrusel completo',
    media_urls: ciPayload.asset_urls,
  }), '');
  assert.ok(CR.publishSocialError({
    client_id: 'c1', target: 'instagram_carousel', caption: 'Carrusel roto',
    media_urls: ['http://inseguro.com/1.png', 'https://ok.com/2.png'],
  }).includes('https://'));
});

test('una imagen tardía conserva las correcciones y se descarta si existe una generación posterior', async () => {
  const { pack } = await CC.demoApi.generateVisualPack(null, { client_id: 'c1', kind: 'story_pack', title: 'Corrección en paralelo', story_count: 3 });
  const it = pack.items[0];
  const args = { client_id: pack.client_id, pack_id: pack.id, item_id: it.item_id, edit_version: it.edit_version };
  const generating = CC.demoApi.generateVisualImage(null, args);
  it.headline = 'Titular actualizado';
  await CC.demoApi.updatePack(null, pack.id, { items: pack.items });
  const result = await generating;
  assert.equal(result.pack.items[0].headline, it.headline);
  await assert.rejects(CC.demoApi.generateVisualImage(null, args), /cambió/);
  args.edit_version = result.pack.items[0].edit_version;
  const older = CC.demoApi.generateVisualImage(null, args);
  const newer = CC.demoApi.generateVisualImage(null, args);
  await assert.rejects(older, /más reciente/);
  const latest = await newer;
  assert.equal(latest.pack.items[0].image_committed, 3);
  const { applyGeneratedImage, acceptEdits } = await import('../js/data/creative-images.js');
  const draft = structuredClone(latest.pack);
  draft.items[0].headline = 'Texto todavía sin guardar';
  applyGeneratedImage(draft, result.pack, it.item_id);
  assert.equal(draft.items[0].image_committed, 3);
  const merged = acceptEdits(draft, result.pack, true);
  assert.equal(merged.items[0].headline, draft.items[0].headline);
  assert.equal(merged.items[0].image_committed, 3);
});
