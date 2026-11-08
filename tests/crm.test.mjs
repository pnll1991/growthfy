// node --test tests/  — funciones puras del módulo Oportunidades (js/modules/crm.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= {};
globalThis.location ??= { search: '?demo', hash: '' };
const C = await import('../js/modules/crm.js');
const X = await import('../js/data/text.js');

const TODAY = '2026-11-03';
const deal = x => ({ id: 'd', title: 'Retainer', stage: 'lead', probability: 10, value_cents: 100000, currency: 'USD', value_kind: 'monthly', position: 0,
  archived_at: null, won_at: null, lost_at: null, created_at: '2026-10-01T12:00:00Z', last_activity_at: null, ...x });

test('positionBetween: entre dos, al principio, al final y en columna vacía', () => {
  assert.equal(C.positionBetween({ position: 1 }, { position: 2 }), 1.5);
  assert.equal(C.positionBetween(null, { position: 0 }), -1);
  assert.equal(C.positionBetween({ position: 3 }, null), 4);
  assert.equal(C.positionBetween(undefined, undefined), 0);
});

test('probabilityFor: default por etapa si no se tocó; ganado 100 y perdido 0 siempre', () => {
  assert.equal(C.probabilityFor(deal({ stage: 'lead', probability: 10 }), 'proposal'), 50);
  assert.equal(C.probabilityFor(deal({ stage: 'lead', probability: 40 }), 'proposal'), 40);
  assert.equal(C.probabilityFor(deal({ probability: 40 }), 'won'), 100);
  assert.equal(C.probabilityFor(deal({ probability: 40 }), 'lost'), 0);
});

test('motivo de pérdida: se arma y se lee', () => {
  assert.equal(C.composeLostReason('precio', ''), 'precio');
  assert.equal(C.composeLostReason('precio', ' más barato '), 'precio: más barato');
  assert.equal(C.parseLostReason('precio').label, 'Precio');
  assert.equal(C.parseLostReason('sin respuesta: tres mails').label, 'Dejó de responder · tres mails');
  assert.equal(C.parseLostReason('algo raro').code, 'otro');
  assert.equal(C.parseLostReason(null).label, '');
});

test('validateMove y movePatch: perdido exige motivo; fechas de cierre', () => {
  assert.match(C.validateMove(deal(), 'lost', ''), /motivo/);
  assert.match(C.validateMove(deal(), 'nope'), /etapa/);
  assert.match(C.validateMove(deal({ archived_at: 'x' }), 'qualified'), /archivada/);
  assert.equal(C.validateMove(deal(), 'lost', 'precio'), '');
  const now = '2026-11-03T10:00:00Z';
  const w = C.movePatch(deal(), 'won', 5, null, now);
  assert.deepEqual([w.stage, w.position, w.probability, w.won_at, w.lost_at, w.lost_reason], ['won', 5, 100, now, null, null]);
  const l = C.movePatch(deal(), 'lost', 1, ' precio ', now);
  assert.deepEqual([l.lost_at, l.lost_reason, l.won_at, l.probability], [now, 'precio', null, 0]);
  const re = C.movePatch(deal({ stage: 'lost', lost_at: now, lost_reason: 'precio', probability: 0 }), 'negotiation', 2, null, now);
  assert.deepEqual([re.lost_at, re.lost_reason, re.probability], [null, null, 75]);
});

test('normalizeDeal + validateDeal', () => {
  const ok = C.normalizeDeal({ title: ' Retainer ', company_name: 'Acme', value: '1.500,50', currency: 'usd', value_kind: 'monthly', source: 'web', probability: 25, contact_email: 'A@B.COM' });
  assert.equal(ok.title, 'Retainer'); assert.equal(ok.value_cents, 150050); assert.equal(ok.currency, 'USD'); assert.equal(ok.contact_email, 'a@b.com');
  assert.equal(C.validateDeal(ok), null);
  assert.equal(C.validateDeal({ ...ok, title: 'x' }).field, 'title');
  assert.equal(C.validateDeal({ ...ok, company_name: null }).field, 'company_name');
  assert.equal(C.validateDeal({ ...ok, company_name: null, client_id: 'c1' }), null);
  assert.equal(C.validateDeal({ ...ok, contact_email: 'nope' }).field, 'contact_email');
  assert.equal(C.validateDeal({ ...ok, probability: 120 }).field, 'probability');
  assert.equal(C.validateDeal({ ...ok, probability: null }).field, 'probability');
  assert.equal(C.validateDeal({ ...ok, value_cents: -1 }).field, 'value');
  assert.equal(C.validateDeal({ ...ok, source: 'tv' }).field, 'source');
});

test('validateDealActivity', () => {
  const now = Date.parse('2026-11-03T12:00:00Z');
  assert.equal(C.validateDealActivity({ kind: 'call', body: 'Hablamos', happened_at: '2026-11-03T11:00:00Z' }, now), '');
  assert.match(C.validateDealActivity({ kind: 'call', body: ' ', happened_at: '2026-11-03T11:00:00Z' }, now), /qué pasó/);
  assert.match(C.validateDealActivity({ kind: 'call', body: 'x', happened_at: '2026-11-04T11:00:00Z' }, now), /futura/);
  assert.match(C.validateDealActivity({ kind: 'fax', body: 'x', happened_at: '2026-11-03T11:00:00Z' }, now), /tipo/);
});

test('sin actividad (> 14 días) y cierre vencido', () => {
  assert.equal(C.idleDays(deal({ last_activity_at: '2026-10-20T10:00:00Z' }), TODAY), 14);
  assert.equal(C.isStale(deal({ last_activity_at: '2026-10-20T10:00:00Z' }), TODAY), false);
  assert.equal(C.isStale(deal({ last_activity_at: '2026-10-19T10:00:00Z' }), TODAY), true);
  assert.equal(C.isStale(deal({ created_at: '2026-10-01T00:00:00Z' }), TODAY), true);
  assert.equal(C.isStale(deal({ stage: 'won', created_at: '2026-01-01' }), TODAY), false);
  assert.equal(C.isCloseOverdue(deal({ expected_close_on: '2026-11-02' }), TODAY), true);
  assert.equal(C.isCloseOverdue(deal({ expected_close_on: '2026-11-03' }), TODAY), false);
});

test('matchDeal: título, empresa, cliente y contacto, sin tildes', () => {
  const d = deal({ title: 'Lanzamiento', company_name: 'Óptica Visión', contact_name: 'Gabriela', contact_email: 'gabi@x.com' });
  assert.ok(C.matchDeal(d, 'optica')); assert.ok(C.matchDeal(d, 'GABI')); assert.ok(C.matchDeal(d, 'lanza'));
  assert.ok(C.matchDeal(deal({ title: 'x' }), 'panaderia', 'Panadería López'));
  assert.ok(!C.matchDeal(d, 'zzz')); assert.ok(C.matchDeal(d, ''));
});

test('KPIs y columnas en moneda de reporte, con faltantes de cotización', () => {
  const rates = [{ currency: 'USD', on_date: '2026-10-01', rate: 1000 }];
  const ctx = { rates, base: 'ARS', today: TODAY };
  const deals = [
    deal({ id: 'a', stage: 'proposal', probability: 50, value_cents: 200000 }),                                    // USD 2000 → 1000 ponderado
    deal({ id: 'b', stage: 'lead', probability: 10, value_cents: 100000000, currency: 'ARS', value_kind: 'one_off' }), // ARS 1.000.000 = USD 1000
    deal({ id: 'c', stage: 'won', won_at: '2026-11-01T10:00:00Z', created_at: '2026-10-22T10:00:00Z', value_cents: 50000 }),
    deal({ id: 'd', stage: 'lost', lost_at: '2026-10-10T10:00:00Z', created_at: '2026-10-01T10:00:00Z', lost_reason: 'precio' }),
    deal({ id: 'e', stage: 'negotiation', archived_at: '2026-10-01' }),
  ];
  const k = C.pipelineKpis(deals, 'USD', ctx);
  // mensual y puntual NUNCA se suman: el pipeline abierto tiene US$ 2.000/mes (a) y US$ 1.000 puntual (b)
  assert.equal(k.open_count, 2); assert.equal(k.open_monthly_cents, 200000); assert.equal(k.open_one_off_cents, 100000);
  assert.equal(k.open_cents, undefined); assert.equal(k.weighted_cents, undefined);
  assert.equal(k.weighted_monthly_cents, 100000); assert.equal(k.weighted_one_off_cents, 10000);
  assert.equal(k.won_month_monthly_cents, 50000); assert.equal(k.won_month_one_off_cents, 0); assert.equal(k.won_month_count, 1);
  assert.equal(k.win_rate_pct, 50); assert.equal(k.closed_90, 2); assert.equal(k.avg_days_to_close, 10); assert.equal(k.window_days, 90);
  assert.equal(k.missing_fx, false);
  const col = C.columnStats(deals.filter(d => d.stage === 'proposal'), 'proposal', 'USD', ctx);
  assert.deepEqual([col.count, col.monthly_cents, col.one_off_cents, col.weighted_monthly_cents], [1, 200000, 0, 100000]);
  const won = C.columnStats(deals.filter(d => d.stage === 'won'), 'won', 'USD', ctx);
  assert.deepEqual([won.monthly_cents, won.one_off_cents, won.weighted_monthly_cents, won.approx], [50000, 0, null, false]);
  assert.equal(C.columnStats([deals[1]], 'lead', 'USD', ctx).approx, true);   // en pesos: el total está convertido
  const eur = [deal({ currency: 'EUR' })];
  assert.equal(C.columnStats(eur, 'lead', 'USD', ctx).missing_fx, true);
  assert.deepEqual(C.missingCurrencies([...deals, ...eur], 'USD', { rates, base: 'ARS', date: TODAY }), ['EUR']);
});

test('clientFromDeal y enlaces de contacto', () => {
  const c = C.clientFromDeal(deal({ company_name: ' Sushi Club ', currency: 'ARS', owner_id: 'm2' }));
  assert.deepEqual([c.name, c.status, c.currency, c.owner_id], ['Sushi Club', 'onboarding', 'ARS', 'm2']);
  assert.equal(X.waLink('+54 9 11 6666-1010'), 'https://wa.me/5491166661010');
  assert.equal(X.waLink('12'), '');
  assert.equal(X.telHref('+54 9 11 6666-1010'), 'tel:+5491166661010');
});

test('win rate: las ganadas y perdidas archivadas cuentan (la misma regla que Reportes) y la ventana es de 90 días', () => {
  const ctx = { rates: [], base: 'USD', today: TODAY };
  const deals = [
    deal({ id: 'w', stage: 'won', won_at: '2026-10-20T10:00:00Z', created_at: '2026-10-10T10:00:00Z' }),
    deal({ id: 'a', stage: 'won', won_at: '2026-09-01T10:00:00Z', created_at: '2026-08-01T10:00:00Z', archived_at: '2026-09-02' }),
    deal({ id: 'l', stage: 'lost', lost_at: '2026-10-01T10:00:00Z', lost_reason: 'precio' }),
    deal({ id: 'old', stage: 'won', won_at: '2026-06-01T10:00:00Z' }),   // fuera de la ventana
  ];
  const k = C.pipelineKpis(deals, 'USD', ctx);
  assert.deepEqual([k.won_90, k.closed_90, Math.round(k.win_rate_pct)], [2, 3, 67]);
  assert.equal(k.window_from, '2026-08-05');
});

test('dealIssues devuelve todos los problemas, en el orden de la pantalla', () => {
  const r = C.normalizeDeal({ title: '', value: '-5', currency: 'usd', source: 'web', probability: 500, contact_email: 'mal' });
  assert.deepEqual(C.dealIssues(r).map(x => x.field), ['title', 'company_name', 'contact_email', 'value', 'probability']);
  assert.equal(C.validateDeal(r).field, 'title');
});

test('valor de la oportunidad vs. su propuesta: avisa si difieren y propone el mensual', () => {
  const d = deal({ id: 'd9', stage: 'proposal', value_cents: 180000 });
  const p = (x = {}) => ({ id: 'p1', deal_id: 'd9', number: 2, status: 'sent', currency: 'USD', monthly_cents: 150000, one_off_cents: 90000, valid_until: '2026-12-01', ...x });
  const x = C.proposalValueDiff(d, [p()], TODAY);
  assert.deepEqual([x.value_cents, x.value_kind, x.currency, x.drops_one_off], [150000, 'monthly', 'USD', true]);
  assert.equal(C.proposalValueDiff(d, [p({ monthly_cents: 180000, one_off_cents: 0 })], TODAY), null);          // coincide
  assert.equal(C.proposalValueDiff(d, [p({ status: 'rejected' })], TODAY), null);                                 // rechazada: no cuenta
  assert.equal(C.proposalValueDiff(d, [p({ valid_until: '2026-10-01' })], TODAY), null);                          // vencida
  assert.equal(C.proposalValueDiff(deal({ stage: 'lost' }), [p({ deal_id: 'd' })], TODAY), null);                 // cerrada perdida
  assert.deepEqual(C.proposalValueDiff(d, [p({ monthly_cents: 0, one_off_cents: 50000 })], TODAY).value_kind, 'one_off');
});
test('foreignTotals agrupa por moneda original lo que se convirtió', () => {
  const l = [deal({ currency: 'ARS', value_cents: 100 }), deal({ currency: 'ARS', value_cents: 50 }), deal({ currency: 'ARS', value_kind: 'one_off', value_cents: 7 }), deal({ currency: 'USD' })];
  assert.deepEqual(C.foreignTotals(l, 'USD'), [{ currency: 'ARS', monthly_cents: 150, one_off_cents: 7 }]);
});
