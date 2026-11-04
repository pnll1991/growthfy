// node --test tests/  — funciones puras de Propuestas (js/modules/proposals.js), sobre todo la conversión en cliente + proyectos.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= { APP_CONFIG: { LOCALE: 'es-AR', CURRENCY: 'ARS' } };
globalThis.location ??= { search: '?demo', hash: '', pathname: '/', origin: 'http://x' };
const P = await import('../js/modules/proposals.js');

const sent = (extra = {}) => ({ id: 'p1', number: 7, title: 'Performance para Andes', status: 'sent', currency: 'USD', valid_until: '2026-11-20', deal_id: 'd1', client_id: null, ...extra });
const items = [
  { position: 0, kind: 'retainer', title: 'Performance Google + Meta', quantity: 1, unit_cents: 150000, amount_cents: 150000, hours_minutes: 2400, rollover: 'next_month', adjust_index: 'usd', adjust_every_months: null, duration_months: 3 },
  { position: 1, kind: 'one_off', title: 'Setup y auditoría', quantity: 1, unit_cents: 90000, amount_cents: 90000, hours_minutes: 960, rollover: 'none', adjust_index: 'none', adjust_every_months: null, duration_months: null },
];
const deal = { id: 'd1', company_name: 'Andes Outdoor', client_id: null, owner_id: 'm1', stage: 'proposal' };

test('inicio de los retainers: este mes antes del día 10, si no el siguiente', () => {
  assert.equal(P.startOnFor('2026-11-03'), '2026-11-01');
  assert.equal(P.startOnFor('2026-11-09'), '2026-11-01');
  assert.equal(P.startOnFor('2026-11-10'), '2026-12-01');
  assert.equal(P.startOnFor('2026-12-28'), '2027-01-01');
  assert.equal(P.endOnFor('2026-12-01', 3), '2027-02-28');
  assert.equal(P.endOnFor('2026-11-01', 12), '2027-10-31');
  assert.equal(P.endOnFor('2026-11-01', null), null);
});

test('conversión de un prospecto: cliente nuevo + un proyecto por ítem', () => {
  const c = P.buildConversion({ proposal: sent(), items, deal, today: '2026-11-15', now: 'T', name: 'Lucía', email: 'l@a.com' });
  assert.equal(c.client_id, null);
  assert.equal(c.client.name, 'Andes Outdoor');
  assert.equal(c.client.status, 'onboarding');
  assert.equal(c.client.currency, 'USD');
  assert.equal(c.client.owner_id, 'm1');
  assert.equal(c.projects.length, 2);
  const [r, o] = c.projects;
  assert.deepEqual([r.row.kind, r.row.fee_cents, r.row.hours_budget_minutes, r.row.rollover, r.row.adjust_index, r.row.pricing], ['retainer', 150000, 2400, 'next_month', 'usd', 'fixed']);
  assert.equal(r.row.start_on, '2026-12-01');
  assert.equal(r.row.end_on, '2027-02-28');
  assert.equal(r.row.adjust_every_months, 3);            // sin dato: trimestral
  assert.equal(r.row.next_adjust_on, '2027-03-01');
  assert.deepEqual(r.fee, { effective_on: '2026-12-01', fee_cents: 150000, reason: 'alta' });
  assert.deepEqual([o.row.kind, o.row.pricing, o.row.fee_cents, o.row.hours_budget_minutes, o.row.start_on, o.row.end_on], ['one_off', 'fixed', 90000, 960, '2026-11-15', null]);
  assert.equal(o.fee, null);
  assert.equal(c.deal_patch.stage, 'won');
  assert.equal(c.deal_patch.won_at, 'T');
  assert.deepEqual([c.proposal_patch.status, c.proposal_patch.converted_at, c.proposal_patch.accepted_by_name], ['accepted', 'T', 'Lucía']);
});

test('conversión de un cliente existente: no crea cliente; rollover con tope usa las horas del mes', () => {
  const c = P.buildConversion({ proposal: sent({ client_id: 'c7' }), items: [{ ...items[0], rollover: 'capped', adjust_index: 'none', duration_months: null }], deal: null, today: '2026-11-03', now: 'T' });
  assert.equal(c.client, null);
  assert.equal(c.client_id, 'c7');
  assert.equal(c.deal_patch, null);
  assert.equal(c.projects[0].row.client_id, 'c7');
  assert.equal(c.projects[0].row.start_on, '2026-11-01');
  assert.equal(c.projects[0].row.end_on, null);
  assert.equal(c.projects[0].row.rollover_cap_minutes, 2400);
  assert.equal(c.projects[0].row.next_adjust_on, null);
  // el cliente del deal también vale
  assert.equal(P.buildConversion({ proposal: sent(), items, deal: { ...deal, client_id: 'c3' }, today: '2026-11-03', now: 'T' }).client_id, 'c3');
});

test('no se acepta dos veces, ni vencida, ni rechazada, ni borrador', () => {
  const today = '2026-11-15';
  assert.equal(P.acceptError(sent({ status: 'accepted' }), today), 'Esta propuesta ya fue aceptada.');
  assert.equal(P.acceptError(sent({ valid_until: '2026-11-14' }), today), 'La propuesta está vencida: duplicala con una fecha nueva.');
  assert.equal(P.acceptError(sent({ status: 'expired' }), today), 'La propuesta está vencida: duplicala con una fecha nueva.');
  assert.match(P.acceptError(sent({ status: 'rejected' }), today), /rechazada/);
  assert.match(P.acceptError(sent({ status: 'draft' }), today), /borrador/);
  assert.equal(P.acceptError(sent({ status: 'viewed' }), today), '');
  assert.throws(() => P.buildConversion({ proposal: sent({ status: 'accepted' }), items, deal, today, now: 'T' }), /ya fue aceptada/);
  assert.throws(() => P.buildConversion({ proposal: sent(), items: [], deal, today, now: 'T' }), /no tiene ítems/);
  assert.match(P.rejectError(sent(), '', today), /motivo/);
  assert.equal(P.rejectError(sent(), 'precio', today), '');
});

test('validación del borrador y del envío', () => {
  const it = { kind: 'retainer', title: 'Fee', quantity: 1, unit_cents: 100, hours_minutes: null, rollover: 'none', adjust_index: 'none', adjust_every_months: null, duration_months: null };
  const f = { title: 'Propuesta', currency: 'USD', tax_pct: 0, items: [it] };
  assert.equal(P.proposalError(f), '');
  assert.match(P.proposalError({ ...f, title: 'x' }), /título/);
  assert.match(P.proposalError({ ...f, tax_pct: 120 }), /IVA/);
  assert.match(P.proposalError({ ...f, items: [{ ...it, quantity: 0 }] }), /Ítem 1: la cantidad/);
  assert.match(P.proposalError({ ...f, items: [{ ...it, unit_cents: NaN }] }), /precio/);
  assert.match(P.proposalError({ ...f, items: [{ ...it, hours_minutes: NaN }] }), /horas/);
  assert.match(P.proposalError({ ...f, items: [{ ...it, rollover: 'next_month' }] }), /horas incluidas/);
  assert.match(P.proposalError({ ...f, items: [{ ...it, adjust_index: 'ipc' }] }), /cada cuántos meses/);
  assert.match(P.proposalError({ ...f, items: [] }, { sending: true }), /al menos un ítem/);
  assert.match(P.proposalError({ ...f, items: [{ ...it, unit_cents: 0 }] }, { sending: true }), /mayor a cero/);
  assert.match(P.proposalError({ ...f, valid_until: '2026-01-01' }, { sending: true, today: '2026-11-03' }), /ya pasó/);
  const n = P.normalizeItem({ ...it, kind: 'one_off', rollover: 'next_month', adjust_index: 'ipc', adjust_every_months: 3, duration_months: 6, quantity: 2, unit_cents: 150 }, 4);
  assert.deepEqual([n.position, n.rollover, n.adjust_index, n.adjust_every_months, n.duration_months, n.amount_cents], [4, 'none', 'none', null, null, 300]);
});

test('markdown simple: párrafos y listas, sin HTML', () => {
  assert.deepEqual(P.mdBlocks('Hola Lucía,\ncomo hablamos.\n\n- Uno\n- <b>Dos</b>\nCierre'), [
    { type: 'p', text: 'Hola Lucía, como hablamos.' }, { type: 'ul', items: ['Uno', '<b>Dos</b>'] }, { type: 'p', text: 'Cierre' }]);
  assert.deepEqual(P.mdBlocks(''), []);
  assert.deepEqual(P.mdBlocks(null), []);
});

test('totales en texto, duplicado, número y KPIs', () => {
  const t = P.totalsText({ monthly_cents: 150000, one_off_cents: 90000 }, 'USD');
  assert.match(t, /1\.500\/mes \+ .*900 por única vez/);
  assert.match(P.totalsText({ monthly_cents: 0, one_off_cents: 12345 }, 'USD'), /123,45 por única vez/);
  assert.equal(P.withTax(100000, 21), 121000);
  assert.equal(P.nextNumber([{ number: 3 }, { number: 9 }]), 10);
  assert.equal(P.nextNumber([]), 1);
  const d = P.duplicateOf(sent({ status: 'accepted', accepted_at: 'x' }), [{ id: 'i2', proposal_id: 'p1', position: 1, title: 'B' }, { id: 'i1', proposal_id: 'p1', position: 0, title: 'A' }, { id: 'z', proposal_id: 'p9', position: 0 }], 11);
  assert.deepEqual([d.head.status, d.head.number, d.head.accepted_at, d.head.valid_until], ['draft', 11, null, null]);
  assert.deepEqual(d.items.map(i => [i.title, i.position, i.id]), [['A', 0, undefined], ['B', 1, undefined]]);
  const today = '2026-11-15';
  const k = P.proposalKpis([
    sent({ id: 'a', monthly_cents: 100000, one_off_cents: 0 }),
    sent({ id: 'b', status: 'viewed', currency: 'ARS', monthly_cents: 500, one_off_cents: 0 }),
    sent({ id: 'c', valid_until: '2026-11-01' }),                                                           // vencida
    { id: 'd', status: 'accepted', sent_at: '2026-11-01T12:00:00Z', accepted_at: '2026-11-05T12:00:00Z', currency: 'USD' },
    { id: 'e', status: 'rejected', sent_at: '2026-10-20T12:00:00Z', rejected_at: '2026-10-30T12:00:00Z', currency: 'USD' },
    { id: 'f', status: 'accepted', sent_at: '2025-01-01T12:00:00Z', accepted_at: '2025-01-02T12:00:00Z', currency: 'USD' },   // fuera de los 90 días
  ], today);
  assert.equal(k.open, 2);
  assert.deepEqual(k.openByCurrency.map(g => [g.currency, g.monthly]), [['USD', 100000], ['ARS', 500]]);
  assert.equal(k.decided, 3);
  assert.ok(Math.abs(k.acceptance_pct - 100 / 3) < 1e-9);
  assert.equal(k.avg_days, 7);
  assert.equal(P.validText('2026-11-16', today), 'Vence mañana');
  assert.equal(P.validText('2026-11-10', today), 'Venció hace 5 días');
  assert.equal(P.agoText(3), 'hace 3 días');
  const links = [{ kind: 'proposal', proposal_id: 'p1', revoked_at: 'x', created_at: '2' }, { kind: 'proposal', proposal_id: 'p1', revoked_at: null, expires_at: '2999-01-01', created_at: '1', id: 'ok' }];
  assert.equal(P.activeLink(links, 'p1').id, 'ok');
  assert.equal(P.activeLink(links, 'p2'), null);
});

test('proposalIssues: todos los problemas con su campo, en el orden de la pantalla', () => {
  const it = (x = {}) => ({ kind: 'retainer', title: 'Servicio', quantity: 1, unit_cents: 1000, hours_minutes: null, rollover: 'none', adjust_index: 'none', adjust_every_months: null, duration_months: null, ...x });
  const list = P.proposalIssues({ title: '', currency: 'USD', tax_pct: 0, items: [it({ title: '' }), it({ unit_cents: NaN })] });
  assert.deepEqual(list.map(x => [x.field, x.index ?? null]), [['title', null], ['title', 0], ['unit', 1]]);
  assert.equal(P.proposalError({ title: '', currency: 'USD', tax_pct: 0, items: [] }), 'Escribí el título de la propuesta (al menos 2 caracteres).');
  const send = P.proposalIssues({ title: 'Ok', currency: 'USD', tax_pct: 0, items: [] }, { sending: true, today: '2026-11-03' });
  assert.deepEqual(send.map(x => x.field), ['items']);
  assert.equal(P.proposalIssues({ title: 'Ok', currency: 'USD', tax_pct: 0, valid_until: '2026-01-01', items: [it()] }, { sending: true, today: '2026-11-03' })[0].field, 'valid_until');
  assert.equal(P.proposalIssues({ title: 'Ok', currency: 'USD', tax_pct: 0, items: [it()] }).length, 0);
});

test('rechazo: motivo fijo + detalle (obligatorio con «otro») y qué hacer con la oportunidad', () => {
  const today = '2026-11-03', p = sent();
  assert.equal(P.rejectInputError(p, { code: '', detail: '' }, today).field, 'code');
  assert.equal(P.rejectInputError(p, { code: 'otro', detail: ' ' }, today).field, 'detail');
  assert.equal(P.rejectInputError(p, { code: 'precio', detail: '' }, today), null);
  assert.equal(P.rejectInputError(p, { code: 'inventado', detail: 'x' }, today).field, 'code');
  assert.equal(P.rejectInputError(sent({ status: 'draft' }), { code: 'precio' }, today).field, 'form');
});

test('buildRejection: la oportunidad vuelve a Negociación o se pierde, salvo que haya otra propuesta vigente', () => {
  const today = '2026-11-03', now = '2026-11-03T12:00:00Z', labels = { precio: 'Precio' };
  const d = { id: 'd1', stage: 'proposal', probability: 50, archived_at: null };
  const base = { proposal: sent(), deal: d, proposals: [sent()], code: 'precio', today, now, position: 4, labels };
  const neg = P.buildRejection({ ...base, detail: '' });
  assert.equal(neg.effect, 'negotiation');
  assert.deepEqual(neg.proposal_patch, { status: 'rejected', rejected_at: now, reject_reason: 'Precio', reject_reason_code: 'precio' });
  assert.deepEqual([neg.deal_patch.stage, neg.deal_patch.probability, neg.deal_patch.position, neg.deal_patch.lost_reason], ['negotiation', 75, 4, null]);
  const lost = P.buildRejection({ ...base, detail: 'eligieron un freelancer', action: 'lost' });
  assert.equal(lost.proposal_patch.reject_reason, 'eligieron un freelancer');
  assert.deepEqual([lost.deal_patch.stage, lost.deal_patch.probability, lost.deal_patch.lost_at, lost.deal_patch.lost_reason], ['lost', 0, now, 'precio: eligieron un freelancer']);
  // otra propuesta vigente en la misma oportunidad: no se toca
  const other = sent({ id: 'p2', number: 8, status: 'viewed' });
  const kept = P.buildRejection({ ...base, proposals: [sent(), other], action: 'lost' });
  assert.equal(kept.effect, 'kept'); assert.equal(kept.deal_patch, null);
  // una vencida no cuenta como vigente
  assert.equal(P.buildRejection({ ...base, proposals: [sent(), sent({ id: 'p3', valid_until: '2026-10-01' })] }).effect, 'negotiation');
  // sin oportunidad o ya cerrada: nada
  assert.equal(P.buildRejection({ ...base, deal: null, proposal: sent({ deal_id: null }) }).deal_patch, null);
  assert.equal(P.buildRejection({ ...base, deal: { ...d, stage: 'won' } }).effect, 'none');
  // probabilidad tocada a mano: se respeta; ya en Negociación: sin cambios
  assert.equal(P.buildRejection({ ...base, deal: { ...d, probability: 40 } }).deal_patch.probability, 40);
  assert.equal(P.buildRejection({ ...base, deal: { ...d, stage: 'negotiation', probability: 75 } }).deal_patch, null);
});

test('docAgency, pageFooterCss y cssString: datos comunes de los documentos impresos', async () => {
  const D = await import('../js/data/proposals.js');
  const a = D.docAgency({ name: 'Impulso', logo_url: 'https://x/l.png' }, { legal_name: 'Impulso SRL', address: 'Calle 1', city: 'CABA', contact_email: 'a@b.c' });
  assert.equal(a.name, 'Impulso'); assert.equal(a.address, 'Calle 1, CABA'); assert.equal(a.logo_url, 'https://x/l.png'); assert.equal(a.contact_email, 'a@b.c');
  assert.equal(D.docAgency(null, null).name, '');
  assert.equal(D.cssString('a"b\\c\nd'), '"a b c d"', 'sin comillas, barras ni saltos que rompan la regla');
  const css = D.pageFooterCss('Impulso · Propuesta N.º 2');
  assert.ok(css.includes('@bottom-right') && css.includes('counter(pages)') && css.includes('"Impulso · Propuesta N.º 2"'));
});

test('totalRows: el IVA se suma y las palabras son las del portal', () => {
  const t = { monthly_cents: 150000, one_off_cents: 90000 };
  const sin = P.totalRows(t, 0, 'USD');
  assert.deepEqual(sin.map(r => r.l), ['Total mensual', 'Total por única vez']);
  const con = P.totalRows(t, 21, 'USD');
  assert.deepEqual(con.map(r => r.l.replace(/\u00a0/g, ' ')), ['Subtotal mensual', 'IVA 21 %', 'Total mensual con IVA', 'Subtotal por única vez', 'IVA 21 %', 'Total por única vez con IVA']);
  assert.ok(con[2].v.includes('1.815') && con[2].v.endsWith('/mes') && con[5].v.includes('1.089'));
  assert.ok(con.every(r => !/incluid/i.test(r.l)));
  assert.equal(P.totalRows({ monthly_cents: 0, one_off_cents: 0 }, 0, 'USD').length, 1);
});

test('versiones: «Versión N», reemplaza a / reemplazada por, derivados de duplicated_from', () => {
  const a = { id: 'a', number: 2 }, b = { id: 'b', number: 4, duplicated_from: 'a' }, c = { id: 'c', number: 5, duplicated_from: 'b' }, list = [a, b, c];
  assert.deepEqual([P.versionInfo(a, list).n, P.versionInfo(a, list).from, P.versionInfo(a, list).by?.id], [1, null, 'b']);
  assert.deepEqual([P.versionInfo(c, list).n, P.versionInfo(c, list).from.id, P.versionInfo(c, list).by], [3, 'b', null]);
  assert.equal(P.versionInfo({ id: 'x', number: 9 }, list).n, 1);
  const d = P.duplicateOf({ id: 'a', deal_id: null, status: 'sent' }, [{ id: 'i', proposal_id: 'a', position: 0, adjust_index: 'ipc', adjust_every_months: null }], 5);
  assert.equal(d.head.duplicated_from, 'a'); assert.equal(d.items[0].adjust_every_months, 3);
});
