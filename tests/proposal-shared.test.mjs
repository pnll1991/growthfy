// Textos y cuentas compartidos por el portal, el PDF y la impresión de propuestas (js/data/proposals.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serviceDetails, taxBreakdown } from '../js/data/proposals.js';
import { computeAlerts } from '../js/data/alerts.js';

test('serviceDetails: mismas frases para el portal y el PDF', () => {
  assert.deepEqual(serviceDetails({ kind: 'retainer', hours_minutes: 2400, rollover: 'next_month', adjust_index: 'usd', adjust_every_months: 3, duration_months: 3 }),
    ['40 h por mes incluidas', 'Las horas que no se usan pasan al mes siguiente', 'Ajuste por el dólar cada 3 meses', 'Permanencia mínima: 3 meses']);
  assert.deepEqual(serviceDetails({ kind: 'retainer', hours_minutes: 1200, rollover: 'none', duration_months: 1 }), ['20 h por mes incluidas', 'Las horas que no se usan no se acumulan', 'Permanencia mínima: 1 mes']);
  assert.deepEqual(serviceDetails({ kind: 'one_off', hours_minutes: 960 }), ['16 h estimadas']);
  assert.deepEqual(serviceDetails({ kind: 'one_off' }), []);
});

test('taxBreakdown: el IVA se suma al precio, nunca «incluido»', () => {
  const t = taxBreakdown({ monthly_cents: 150000, one_off_cents: 90000 }, 21);
  assert.equal(t.mode, 'added'); assert.deepEqual(t.monthly, { net: 150000, tax: 31500, total: 181500 }); assert.deepEqual(t.one_off, { net: 90000, tax: 18900, total: 108900 });
  assert.match(t.note, /no incluyen IVA/);
  const n = taxBreakdown({ monthly_cents: 150000, one_off_cents: 0 }, 0);
  assert.equal(n.mode, 'none'); assert.equal(n.monthly.total, 150000); assert.match(n.note, /se suma al facturar/);
});

test('alertas: propuesta aceptada (7 días) y cambios pedidos desde el portal', () => {
  const data = { deal: [{ id: 'd', owner_id: 'u1', company_name: 'Andes' }], clients: [], proposal: [
    { id: 'a', number: 2, deal_id: 'd', status: 'accepted', accepted_at: '2026-11-03T12:00:00Z', accepted_by_name: 'Lucía', converted_at: '2026-11-03T12:00:00Z' },
    { id: 'b', number: 3, deal_id: 'd', status: 'viewed', changes_requested_at: '2026-11-03T12:00:00Z' },
    { id: 'c', number: 1, deal_id: 'd', status: 'accepted', accepted_at: '2026-10-01T12:00:00Z' } ] };
  const al = computeAlerts(data, { id: 'u1', permissions: ['crm:view'] }, { today: '2026-11-04' });
  assert.deepEqual(al.map(a => a.rule).sort(), ['proposal_accepted', 'proposal_changes']);
  assert.match(al.find(a => a.rule === 'proposal_accepted').title, /Andes aceptó la propuesta #2/);
});

test('alertas: una propuesta reemplazada no genera avisos de seguimiento', () => {
  const data = { deal: [{ id: 'd', owner_id: 'u1', company_name: 'Andes' }], clients: [], proposal: [
    { id: 'a', number: 2, deal_id: 'd', status: 'viewed', valid_until: '2026-11-05', viewed_at: '2026-10-20T12:00:00Z', changes_requested_at: '2026-11-03T12:00:00Z', superseded_at: '2026-11-03T13:00:00Z' } ] };
  assert.deepEqual(computeAlerts(data, { id: 'u1', permissions: ['crm:view'] }, { today: '2026-11-04' }), []);
});
