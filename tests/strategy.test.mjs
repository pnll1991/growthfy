// Tests del módulo Estrategia: reglas puras (validación por sección, contraste, guía de marca, diferencias entre versiones, HTML escapado),
// la demoApi (mismas reglas y mensajes que save_strategy / set_strategy_status / restore_strategy) y las acciones del portal.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= globalThis;
globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
const S = await import('../js/modules/strategy.js');
const D = await import('../js/data/strategy.js');
const { demoDb, setDemoPersona, table } = await import('../js/demo/db.js');
const { demoPortalGet, demoPortalAct, _resetRate } = await import('../js/portal/demo.js');
const { validateAction, portalStrategy } = await import('../js/portal/model.js');

const rejects = async (p, msg, code) => assert.rejects(p, e => { assert.equal(e.message, msg); if (code) assert.equal(e.code, code); return true; });

test('contraste WCAG y texto legible sobre cada color', () => {
  assert.equal(Math.round(D.contrastRatio('#FFFFFF', '#000000')), 21);
  assert.equal(D.contrastRatio('#777777', '#777777'), 1);
  assert.equal(D.contrastRatio('nope', '#FFFFFF'), null);
  assert.equal(D.inkOn('#111111'), '#FFFFFF');
  assert.equal(D.inkOn('#F6EBD9'), '#111111');
  assert.equal(D.wcagLevel(7.2), 'AAA'); assert.equal(D.wcagLevel(4.6), 'AA'); assert.equal(D.wcagLevel(3.1), 'AA grande'); assert.equal(D.wcagLevel(2), '');
  const ci = S.contrastInfo('#7C4A21');
  assert.ok(ci.white > 7 && ci.ink === '#FFFFFF');
  assert.deepEqual(S.hexToRgb('#7C4A21'), [124, 74, 33]);
});

test('brandGuide: resumen para Contenidos; null sin estrategia', () => {
  assert.equal(D.brandGuide(null), null);
  const g = D.brandGuide(demoDb.client_strategy.find(s => s.client_id === 'c1'));
  assert.equal(g.colors.length, 3); assert.equal(g.colors[0].hex, '#7C4A21'); assert.equal(g.colors[0].ink, '#FFFFFF');
  assert.deepEqual(g.fonts.map(f => f.name), ['Playfair Display', 'Lato']);
  assert.equal(g.pillars.length, 4); assert.equal(g.dos.length, 3); assert.equal(g.donts[0], 'Fotos de stock');
  assert.equal(g.completeness, 100); assert.equal(g.empty, false);
  assert.equal(D.brandGuide({ client_id: 'x', brand_colors: [{ name: 'Mal', hex: 'rojo' }] }).colors.length, 0);
  assert.equal(D.brandGuide({ client_id: 'x' }).empty, true);
});

test('cleanForm / toForm: filas vacías afuera, textos recortados, ida y vuelta estable', () => {
  const s = demoDb.client_strategy.find(x => x.client_id === 'c1');
  const f = S.toForm(s);
  assert.ok(f.brand_colors.every(c => c._k));
  const clean = S.cleanForm(f);
  assert.ok(!('_k' in clean.brand_colors[0]));
  assert.equal(S.canon(S.contentOf(clean)), S.canon(S.contentOf(s)));   // sin cambios → mismo contenido
  f.brand_colors.push({ name: '', hex: '', usage: '', _k: 'x' }); f.summary = '   '; f.typography.push({ name: ' ', usage: '', url: '' });
  const c2 = S.cleanForm(f);
  assert.equal(c2.brand_colors.length, 3); assert.equal(c2.summary, null); assert.equal(c2.typography.length, 2);
  f.channels[0].frequency_per_week = '';
  assert.equal(S.cleanForm(f).channels[0].frequency_per_week, null);
});

test('validación: mismos textos que la base, y por sección', () => {
  assert.equal(S.fullError({ brand_colors: [{ name: 'Verde', hex: '#12' }] }), 'El color «Verde» tiene que ser un hex como #15803D.');
  assert.equal(S.fullError({ brand_colors: ['#fff'] }), 'Hay elementos inválidos en «brand_colors».');
  assert.equal(S.fullError({ channels: [{ channel: 'myspace' }] }), 'El canal «myspace» no es válido.');
  assert.equal(S.fullError({ channels: [{ channel: 'instagram', formats: ['gif'] }] }), 'El formato «gif» no es válido.');
  assert.equal(S.fullError({ channels: [{ channel: 'instagram', frequency_per_week: 500 }] }), 'La frecuencia de «instagram» tiene que ser un número de 0 a 100 por semana.');
  assert.equal(S.fullError({ content_pillars: [{ name: 'A', share_pct: 60 }, { name: 'B', share_pct: 50 }] }), 'Los pilares suman 110 %: no pueden pasar de 100 %.');
  const errs = S.sectionErrors({ summary: 'ok', assets: [{ label: 'Logo', url: 'http://x.com' }], content_pillars: [{ name: '', share_pct: 10 }] });
  assert.deepEqual(Object.keys(errs).sort(), ['brand_assets', 'content_pillars']);
  assert.equal(errs.brand_assets, 'Cada archivo de marca necesita un nombre y un link https://');
  assert.equal(S.pillarSum([{ share_pct: 40 }, { share_pct: '25' }, {}]), 65);
});

test('changedSections: qué secciones cambiaron entre versiones', () => {
  const a = demoDb.client_strategy.find(x => x.client_id === 'c1');
  assert.deepEqual(D.changedSections(a, { ...a }), []);
  assert.deepEqual(D.changedSections(a, { ...a, tone_of_voice: 'Formal', donts: null, brand_colors: [] }), ['Tono de voz', 'Colores', 'Qué sí y qué no']);
  assert.deepEqual(D.changedSections({ summary: null }, { summary: '  ' }), []);
});

test('docHtml y textBlocks: todo escapado, nunca HTML del usuario', () => {
  const html = S.docHtml({ summary: '<script>alert(1)</script>\n\n- uno\n- <b>dos</b>', brand_colors: [{ name: '<i>x</i>', hex: '#FFFFFF' }, { name: 'mal', hex: 'red;background:url(x)' }],
    assets: [{ label: 'Logo', url: 'javascript:alert(1)' }], notes: 'secreto' }, { internal: false });
  assert.ok(!html.includes('<script>') && html.includes('&lt;script&gt;') && html.includes('&lt;b&gt;dos&lt;/b&gt;'));
  assert.ok(!html.includes('javascript:') && !html.includes('url(x)'));
  assert.ok(!html.includes('secreto'));
  assert.ok(S.docHtml({ notes: 'secreto' }).includes('secreto'));
  assert.ok(!S.docHtml({ summary: 'x' }, { skipEmpty: true }).includes('Sin completar'));
  assert.deepEqual(S.textBlocks('Hola\nmundo\n\n- a\n- b'), [{ type: 'p', text: 'Hola mundo' }, { type: 'ul', items: ['a', 'b'] }]);
  assert.equal(S.fontStack('Montserrat"; color: red'), '"Montserrat color red", var(--font-sans, system-ui), sans-serif');
});

test('demoApi: permisos, versiones, historial, vuelta a borrador y restaurar', async () => {
  const api = S.demoApi;
  setDemoPersona('m6');   // finanzas: clientes:view → ve pero no edita
  assert.ok((await api.list()).strategies.length >= 4);
  await rejects(api.save(null, 'c1', { summary: 'x' }), S.NO_EDIT, '42501');
  await rejects(api.setStatus(null, 'c1', 'draft'), S.NO_EDIT, '42501');
  setDemoPersona('m3');   // especialista: contenidos:* → edita
  const before = table('client_strategy').find(s => s.client_id === 'c1');
  assert.equal(before.status, 'approved');
  await rejects(api.save(null, 'c1', { brand_colors: [{ name: 'X', hex: 'zz' }] }), 'El color «X» tiene que ser un hex como #15803D.', '22023');
  await rejects(api.save(null, 'no-existe', { summary: 'x' }), 'El cliente no existe o no tenés acceso.', 'P0002');
  await rejects(api.save(null, 'c1', { summary: 'x' }, 'n'.repeat(501)), 'La nota puede tener hasta 500 caracteres.');
  // cambiar solo share_in_portal no versiona ni desaprueba
  let row = await api.save(null, 'c1', { share_in_portal: true, ...S.contentOf(before) });
  assert.equal(row.version, before.version); assert.equal(row.status, 'approved');
  // cambio de contenido: sube la versión, guarda la anterior y vuelve a borrador
  row = await api.save(null, 'c1', { tone_of_voice: '  Muy cercano.  ' }, 'Ajuste de tono');
  assert.equal(row.version, before.version + 1); assert.equal(row.status, 'draft'); assert.equal(row.approved_by_name, null);
  assert.equal(row.tone_of_voice, 'Muy cercano.'); assert.equal(row.updated_by, 'm3');
  const revs = await api.revisions(null, 'c1');
  assert.equal(revs[0].version, before.version); assert.equal(revs[0].note, 'Ajuste de tono'); assert.equal(revs[0].snapshot.tone_of_voice, before.tone_of_voice);
  // estados
  row = await api.setStatus(null, 'c1', 'approved');
  assert.equal(row.status, 'approved'); assert.equal(row.approved_by_name, 'Valentina Ruiz'); assert.equal(row.version, before.version + 1);
  await rejects(api.setStatus(null, 'c1', 'publicada'), 'Estado de estrategia inválido.');
  await rejects(api.setStatus(null, 'c5', 'draft'), 'El cliente todavía no tiene estrategia.', 'P0002');
  // restaurar: crea una versión nueva con el contenido viejo
  row = await api.restore(null, 'c1', before.version);
  assert.equal(row.version, before.version + 2); assert.equal(row.tone_of_voice, before.tone_of_voice); assert.equal(row.status, 'draft');
  assert.equal((await api.revisions(null, 'c1'))[0].note, 'Restaurada la versión ' + before.version);
  await rejects(api.restore(null, 'c1', 999), 'Esa versión no está en el historial.', 'P0002');
  // crear una estrategia nueva
  row = await api.save(null, 'c5', { summary: 'Estudio contable', share_in_portal: false });
  assert.equal(row.version, 1); assert.equal(row.status, 'draft'); assert.equal(row.share_in_portal, false); assert.deepEqual(row.brand_colors, []);
  await rejects(api.save(null, 'c0', { summary: 'x' }), 'El cliente interno no tiene estrategia.');
  setDemoPersona('m1');
});

test('portal: estrategia visible sin notas, y aprobación / comentario de c4 (en revisión)', async () => {
  _resetRate();
  const p1 = await demoPortalGet(demoDb.share_link.find(l => l.kind === 'portal' && l.client_id === 'c1').token);
  assert.ok(p1.strategy); assert.equal(p1.strategy.notes, undefined); assert.equal(p1.strategy.updated_by, undefined);
  assert.equal(portalStrategy({ share_in_portal: false }), null);
  assert.equal(portalStrategy({ status: 'draft', assets: [{ label: 'x', url: 'http://inseguro' }] }).assets.length, 0);
  // link del portal para c4 (la estrategia está enviada al cliente)
  demoDb.share_link.push({ id: 'sl-test-c4', tenant_id: 'demo', kind: 'portal', client_id: 'c4', proposal_id: null, token: 'test-portal-c4-zzzzzzzzzzzz', label: null,
    expires_at: null, revoked_at: null, last_viewed_at: null, view_count: 0, created_by: 'm1', created_at: new Date().toISOString() });
  const tok = 'test-portal-c4-zzzzzzzzzzzz';
  let d = await demoPortalGet(tok);
  assert.equal(d.strategy.status, 'in_review');
  assert.throws(() => validateAction('content', 'strategy_approve', { name: 'A' }), /no está disponible en este link/);
  await rejects(demoPortalAct(tok, 'strategy_approve', { name: '' }), 'Escribí tu nombre.');
  await rejects(demoPortalAct(tok, 'strategy_comment', { name: 'Marcos' }), 'Escribí tu comentario.');
  const acts = demoDb.activity.length;
  d = await demoPortalAct(tok, 'strategy_comment', { name: 'Marcos', comment: 'Sumen más testimonios.' });
  const a = demoDb.activity[acts];
  assert.equal(a.client_id, 'c4'); assert.equal(a.kind, 'note'); assert.equal(a.author_id, null);
  assert.equal(a.body, 'Comentario de Marcos sobre la estrategia: Sumen más testimonios.');
  d = await demoPortalAct(tok, 'strategy_approve', { name: 'Marcos Giménez' });
  assert.equal(d.strategy.status, 'approved');
  assert.equal(demoDb.client_strategy.find(s => s.client_id === 'c4').approved_by_name, 'Marcos Giménez');
  await rejects(demoPortalAct(tok, 'strategy_approve', { name: 'Marcos' }), 'Esta estrategia ya está aprobada.');
  // sin compartir: no aparece y no se puede actuar
  demoDb.client_strategy.find(s => s.client_id === 'c4').share_in_portal = false;
  assert.equal((await demoPortalGet(tok)).strategy, null);
  await rejects(demoPortalAct(tok, 'strategy_comment', { name: 'M', comment: 'x' }), 'Esta estrategia ya no está disponible. Recargá la página.', 'P0002');
  demoDb.client_strategy.find(s => s.client_id === 'c4').share_in_portal = true;
});

test('portalLink de la demo: solo cuenta un link de portal activo del cliente', async () => {
  setDemoPersona('m1');
  assert.equal(await S.demoApi.portalLink(null, 'c1'), true, 'c1 tiene portal en la demo');
  assert.equal(await S.demoApi.portalLink(null, 'c2'), false, 'c2 no tiene portal');
  const l = await S.demoApi.createPortalLink(null, 'c2', 'Portal de Clínica Sonrisa');
  assert.equal(await S.demoApi.portalLink(null, 'c2'), true);
  table('share_link').update(l.id, { revoked_at: new Date().toISOString() });
  assert.equal(await S.demoApi.portalLink(null, 'c2'), false, 'un link revocado no cuenta');
});

test('los placeholders del editor no son ejemplos de un cliente real', () => {
  const src = readFileSync(new URL('../js/modules/strategy.js', import.meta.url), 'utf8');
  assert.ok(!/Panadería|Villa Urquiza|medialunas/i.test(src.slice(src.indexOf('const TEXTS'), src.indexOf('const NEW_ROW'))));
});

test('docHtml: un tono por pilar, el mismo que el portal', () => {
  const html = S.docHtml({ content_pillars: Array.from({ length: 9 }, (_, i) => ({ name: 'P' + i, share_pct: 10 })) });
  const hues = [...html.matchAll(/--h:(\d+)/g)].map(m => Number(m[1]));
  assert.deepEqual(hues, [155, 262, 40, 300, 200, 85, 10, 230, 155]);
});
