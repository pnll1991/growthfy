// Portal público: forma de portal_get desde los datos de la demo, reglas de las acciones y markdown seguro.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demoDb, demoToday } from '../js/demo/db.js';
import { demoPortalGet, demoPortalAct, _resetRate } from '../js/portal/demo.js';
import { buildPortal, hoursEnabled, portalDeliverables, GENERIC_ERROR, RATE_LIMIT, simpleMarkdown, validateAction, visibleContent, groupContent, kpiByChannel, linkUsable, nameKey, safeUrl } from '../js/portal/model.js';

const tok = kind => demoDb.share_link.find(l => l.kind === kind && !l.revoked_at).token;
const tokFor = (kind, client) => demoDb.share_link.find(l => l.kind === kind && l.client_id === client).token;
const rejects = async (p, msg) => { await assert.rejects(p, e => (assert.equal(e.message, msg), true)); };
const FORBIDDEN = /cost|margin|labor|member_id|bill_rate|paid_cents|^cae$|tenant_id/;
const keysDeep = (o, out = new Set()) => { if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { out.add(k); keysDeep(v, out); } return out; };

test('tokens desconocidos, revocados o vacíos → mismo error genérico', async () => {
  await rejects(demoPortalGet('no-existe'), GENERIC_ERROR);
  await rejects(demoPortalGet(''), GENERIC_ERROR);
  await rejects(demoPortalGet(null), GENERIC_ERROR);
  const revoked = demoDb.share_link.find(l => l.revoked_at).token;
  await rejects(demoPortalGet(revoked), GENERIC_ERROR);
  await rejects(demoPortalAct(revoked, 'content_comment', { item_id: 'x', name: 'A', comment: 'b' }), GENERIC_ERROR);
  assert.equal(linkUsable({ expires_at: '2000-01-01T00:00:00Z' }), false);
});

test('portal_get de una propuesta: forma, totales, vista y view_count', async () => {
  const link = demoDb.share_link.find(l => l.kind === 'proposal'), before = link.view_count;
  const d = await demoPortalGet(link.token);
  assert.equal(d.kind, 'proposal');
  assert.deepEqual(Object.keys(d.agency).sort(), ['contact_email', 'contact_phone', 'contact_whatsapp', 'cuit', 'document_footer', 'hours_enabled', 'legal_name', 'logo_url', 'name', 'payment_instructions', 'payment_link', 'website']);
  assert.equal(d.client.name, 'Andes Outdoor');
  assert.equal(d.proposal.monthly_cents, 150000); assert.equal(d.proposal.one_off_cents, 90000);
  assert.equal(d.proposal.items.length, 2);
  assert.equal(d.content, undefined); assert.equal(d.invoices, undefined);
  assert.equal(link.view_count, before + 1);
  for (const k of keysDeep(d)) assert.ok(!FORBIDDEN.test(k), 'campo interno: ' + k);
});

test('portal_get de un portal: contenidos, proyectos sin costos, facturas y KPIs del cliente', async () => {
  const d = await demoPortalGet(tokFor('portal', 'c1')), today = demoToday();
  assert.equal(d.kind, 'portal'); assert.equal(d.client.name, 'Panadería López');
  assert.ok(d.content.length && d.content.every(i => visibleContent({ ...i }, today)));
  assert.ok(d.content.every(i => demoDb.content_item.find(x => x.id === i.id).client_id === 'c1'));
  assert.ok(!d.content.some(i => ['idea', 'in_progress', 'internal_review'].includes(i.status)));
  assert.ok(d.projects.length && d.projects.every(p => ['id', 'name', 'kind', 'period', 'included', 'used', 'available', 'status'].every(k => k in p)));
  assert.ok(d.invoices.every(i => ['issued', 'overdue', 'partial', 'paid'].includes(i.status) && demoDb.invoice.find(x => x.id === i.id).client_id === 'c1'));
  assert.ok(d.kpis.length && d.kpis.every(k => k.period < today.slice(0, 7) + '-01'));
  for (const k of keysDeep(d)) assert.ok(!FORBIDDEN.test(k), 'campo interno: ' + k);
  assert.ok(d.kpis.every(k => 'sessions' in k && k.sessions === null), 'las filas de siempre no tienen sesiones');
  // una fila sincronizada de Google Analytics: el cliente ve las sesiones, no de dónde salió el dato
  const ga4 = { id: 'k-ga4-test', tenant_id: demoDb.kpi_snapshot[0].tenant_id, client_id: 'c1', period: d.kpis[d.kpis.length - 1].period, channel: 'web', currency: 'ARS', spend_cents: null, impressions: null, clicks: null,
    leads: null, sessions: 4200, conversions: 31, revenue_cents: 1250000, notes: null, source: 'ga4', synced_at: today + 'T09:00:00Z' };
  demoDb.kpi_snapshot.push(ga4);
  try {
    const w = (await demoPortalGet(tokFor('portal', 'c1'))).kpis.find(k => k.channel === 'web');
    assert.equal(w.sessions, 4200); assert.equal(w.conversions, 31); assert.equal(w.revenue_cents, 1250000);
    assert.ok(!('source' in w) && !('synced_at' in w), 'el origen no viaja al portal');
  } finally { demoDb.kpi_snapshot.splice(demoDb.kpi_snapshot.indexOf(ga4), 1); }
  const c = await demoPortalGet(tokFor('content', 'c1'));
  assert.equal(c.kind, 'content'); assert.equal(c.projects, undefined); assert.equal(c.kpis, undefined);
});

test('acciones de contenido: aprobar, pedir cambios, comentar y sus reglas', async () => {
  _resetRate();
  const t = tokFor('content', 'c4'), d = await demoPortalGet(t);
  const piece = d.content.find(i => i.status === 'client_review');
  await rejects(demoPortalAct(t, 'content_changes', { item_id: piece.id, name: 'Marcos' }), 'Contanos qué cambiarías.');
  await rejects(demoPortalAct(t, 'content_approve', { item_id: piece.id, name: '' }), 'Escribí tu nombre.');
  await rejects(demoPortalAct(t, 'content_comment', { item_id: piece.id, name: 'x'.repeat(121), comment: 'a' }), 'El nombre puede tener hasta 120 caracteres.');
  await rejects(demoPortalAct(t, 'content_comment', { item_id: piece.id, name: 'M', comment: 'x'.repeat(2001) }), 'El comentario puede tener hasta 2000 caracteres.');
  await rejects(demoPortalAct(t, 'proposal_accept', { name: 'M', email: 'm@x.com' }), 'Esta acción no está disponible en este link.');
  const other = demoDb.content_item.find(i => i.client_id === 'c1' && i.status === 'client_review');
  await rejects(demoPortalAct(t, 'content_approve', { item_id: other.id, name: 'M' }), 'No encontramos esa pieza. Recargá la página.');
  const r1 = await demoPortalAct(t, 'content_comment', { item_id: piece.id, name: 'Marcos', comment: '¿Se puede otra foto?' });
  assert.equal(r1.content.find(i => i.id === piece.id).comments.at(-1).body, '¿Se puede otra foto?');
  const r2 = await demoPortalAct(t, 'content_approve', { item_id: piece.id, name: 'Marcos Giménez' });
  const ap = r2.content.find(i => i.id === piece.id);
  assert.equal(ap.status, 'approved'); assert.equal(ap.approved_by_name, 'Marcos Giménez'); assert.equal(ap.comments.at(-1).kind, 'approval');
  await rejects(demoPortalAct(t, 'content_changes', { item_id: piece.id, name: 'M', comment: 'otra cosa' }), 'Esta pieza ya no está esperando tu revisión.');
});

test('límite de 30 acciones por hora por link', async () => {
  _resetRate();
  const t = tokFor('content', 'c1'), item = (await demoPortalGet(t)).content[0];
  for (let i = 0; i < RATE_LIMIT; i++) await demoPortalAct(t, 'content_comment', { item_id: item.id, name: 'Ana', comment: 'ok ' + i });
  await rejects(demoPortalAct(t, 'content_comment', { item_id: item.id, name: 'Ana', comment: 'una más' }), 'Hiciste muchas acciones seguidas. Esperá un rato y volvé a intentar.');
  _resetRate();
});

test('pedir cambios: no rechaza, deja constancia y valida el comentario', async () => {
  _resetRate();
  const t = tok('proposal');
  await rejects(demoPortalAct(t, 'proposal_changes', { comment: 'a' }), 'Contanos qué cambiarías (al menos 3 letras).');
  const d = await demoPortalAct(t, 'proposal_changes', { name: 'Lucía', comment: 'Bajar el alcance del primer mes' });
  assert.equal(d.proposal.status, 'viewed'); assert.ok(d.proposal.changes_requested_at);
  const p = demoDb.proposal.find(x => x.id === d.proposal.id);
  assert.ok(p.viewed_at);
  assert.ok(demoDb.activity.some(a => a.deal_id === p.deal_id && /Pidió cambios en la propuesta/.test(a.body)));
  assert.ok(d.proposal.items.every(i => 'rollover' in i && 'adjust_index' in i && 'adjust_every_months' in i));
});

test('aceptar una propuesta: conversión a cliente y proyectos, una sola vez', async () => {
  _resetRate();
  const t = tok('proposal');
  await rejects(demoPortalAct(t, 'proposal_accept', { name: 'Lucía', email: 'no-es-email' }), 'Revisá el email: tiene que ser como nombre@empresa.com.');
  const nClients = demoDb.clients.length, nProjects = demoDb.projects.length;
  const d = await demoPortalAct(t, 'proposal_accept', { name: 'Lucía Bravo', email: 'Lucia@AndesOutdoor.com' });
  assert.equal(d.proposal.status, 'accepted'); assert.equal(d.proposal.accepted_by_name, 'Lucía Bravo');
  assert.equal(demoDb.clients.length, nClients + 1); assert.equal(demoDb.projects.length, nProjects + 2);
  const p = demoDb.proposal.find(x => x.id === d.proposal.id), deal = demoDb.deal.find(x => x.id === p.deal_id);
  assert.equal(p.accepted_by_email, 'lucia@andesoutdoor.com'); assert.ok(p.converted_at);
  assert.equal(deal.stage, 'won'); assert.equal(deal.client_id, p.client_id);
  const ret = demoDb.projects.find(x => x.client_id === p.client_id && x.kind === 'retainer');
  assert.equal(ret.fee_cents, 150000); assert.equal(ret.start_on.slice(8), '01'); assert.ok(ret.end_on > ret.start_on);
  await rejects(demoPortalAct(t, 'proposal_accept', { name: 'Lucía', email: 'l@a.com' }), 'Esta propuesta ya fue aceptada.');
  await rejects(demoPortalAct(t, 'proposal_reject', {}), 'Esta propuesta ya fue aceptada.');
});

test('validateAction y helpers de vista', () => {
  assert.throws(() => validateAction('portal', 'borrar_todo', {}), /Esa acción no existe/);
  assert.deepEqual(validateAction('proposal', 'proposal_reject', { reason: '  ' }), { reason: null });
  assert.equal(simpleMarkdown('Hola <b>x</b>\n\n- uno\n- dos & tres\nfin'), '<p>Hola &lt;b&gt;x&lt;/b&gt;</p><ul><li>uno</li><li>dos &amp; tres</li></ul><p>fin</p>');
  assert.equal(simpleMarkdown('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  assert.equal(safeUrl('javascript:alert(1)'), ''); assert.equal(safeUrl('https://drive.google.com/x'), 'https://drive.google.com/x');
  const g = groupContent([{ status: 'client_review' }, { status: 'changes_requested' }, { status: 'published' }]);
  assert.equal(g.review.length, 1); assert.equal(g.waiting.length, 1); assert.equal(g.done.length, 1);
  const k = kpiByChannel([{ period: '2026-09-01', channel: 'meta', currency: 'ARS', spend_cents: 10000, clicks: 50, impressions: 1000, leads: null, conversions: 5, revenue_cents: 40000 }]);
  assert.equal(k[0].rows[0].ctr_pct, 5); assert.equal(k[0].rows[0].roas, 4); assert.equal(k[0].total.cpl_cents, null);
  assert.equal(k[0].total.sessions, null, 'un canal sin sesiones no las inventa');
  // el sitio web (Google Analytics): sesiones, conversiones y ventas; sin inversión no hay CTR, CPC, CPL, CPA ni ROAS que mostrar
  const web = kpiByChannel(['2026-08-01', '2026-09-01'].map((period, i) => ({ period, channel: 'web', currency: 'ARS', spend_cents: null, impressions: null, clicks: null, leads: null,
    sessions: 1000 * (i + 1), conversions: 10, revenue_cents: 50000 })))[0];
  assert.equal(web.channel, 'web'); assert.equal(web.total.sessions, 3000); assert.equal(web.total.conversions, 20); assert.equal(web.total.revenue_cents, 100000);
  for (const r of [...web.rows, web.total]) for (const d of ['spend_cents', 'impressions', 'clicks', 'ctr_pct', 'cpc_cents', 'leads', 'cpl_cents', 'cpa_cents', 'roas']) assert.equal(r[d] ?? null, null, d);
  assert.ok(!nameKey('demo-token-secreto').includes('secreto'));
});

test('facturas del portal: detalle, líneas y nunca borradores', async () => {
  const d = await demoPortalGet(tokFor('portal', 'c1'));
  assert.ok(d.invoices.length && d.invoices.every(i => Array.isArray(i.lines) && i.lines.length && 'subtotal_cents' in i && 'tax_pct' in i && 'tax_cents' in i && 'issue_date' in i && 'paid_at' in i));
  assert.ok(d.invoices.every(i => demoDb.invoice.find(x => x.id === i.id).status !== 'draft'));
});

test('clientLineText: sin jerga interna para el cliente', async () => {
  const { clientLineText } = await import('../js/data/brand.js');
  assert.equal(clientLineText('Re-facturación: Pauta Meta (tarjeta de la agencia)'), 'Pauta Meta (pagado por cuenta tuya, al costo)');
  assert.equal(clientLineText('Re-facturación: Pauta Meta (Meta Platforms)'), 'Pauta Meta (Meta Platforms) (pagado por cuenta tuya, al costo)');
  assert.equal(clientLineText('Social + contenido — 2026-11'), 'Social + contenido — noviembre 2026');
  assert.equal(clientLineText('Diseño de logo'), 'Diseño de logo');
});

test('portal sin horas: entregables por proyecto y ninguna hora para el cliente', async () => {
  const link = demoDb.share_link.find(l => l.kind === 'portal' && !l.revoked_at && demoDb.project_deliverable.some(d => demoDb.projects.find(p => p.id === d.project_id)?.client_id === l.client_id));
  const on = await demoPortalGet(link.token);
  assert.equal(on.agency.hours_enabled, true);
  const withDl = on.projects.find(p => p.deliverables);
  assert.ok(withDl && withDl.included != null, 'con Horas: horas como siempre y además entregables');
  assert.deepEqual(Object.keys(withDl.deliverables), ['planned', 'done', 'pct', 'items']);
  assert.deepEqual(Object.keys(withDl.deliverables.items[0]), ['name', 'quantity', 'done'], 'sin ritmo, ids ni personas');
  const saved = demoDb.settings.enabled_modules;
  try {
    demoDb.settings.enabled_modules = ['home', 'clients', 'projects', 'team', 'agency'];
    const off = await demoPortalGet(link.token);
    assert.equal(off.agency.hours_enabled, false);
    for (const p of off.projects) assert.deepEqual([p.included, p.used, p.available], [null, null, null], p.name);
    assert.deepEqual(off.projects.find(p => p.id === withDl.id).deliverables, withDl.deliverables);
    const prop = await demoPortalGet(tok('proposal'));
    assert.ok(prop.proposal.items.every(i => i.hours_minutes === null && i.rollover === null), 'la propuesta tampoco muestra horas');
  } finally { demoDb.settings.enabled_modules = saved; }
  assert.ok(hoursEnabled(null) && hoursEnabled({ enabled_modules: null }) && !hoursEnabled({ enabled_modules: ['home'] }));
  // mismos números que supabase/tests/38_portal_deliverables.test.sql
  const p = { id: 'p1', kind: 'retainer' }, dls = [{ id: 'd1', project_id: 'p1', name: 'Posteos', quantity: 12, position: 0 }, { id: 'd2', project_id: 'p1', name: 'Reporte mensual', quantity: 1, position: 1 }];
  const d = portalDeliverables(p, '2026-11-01', dls, [{ deliverable_id: 'd1', period: '2026-11-01', done: 6 }, { deliverable_id: 'd1', period: '2026-10-01', done: 14 }, { deliverable_id: 'otro', period: '2026-11-01', done: 9 }]);
  assert.deepEqual([d.planned, d.done, Number(d.pct.toFixed(2))], [13, 6, 46.15]);
  assert.equal(portalDeliverables({ id: 'sin', kind: 'one_off' }, '2026-11-01', dls, []), null);
});
