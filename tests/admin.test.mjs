import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agencyStatus, pctDelta, filterAgencies, filterUsers, sortRows, chartGeom, toCsv, total, attentionItems, daysSince, norm } from '../js/admin/model.js';

const NOW = Date.parse('2026-11-13T12:00:00Z');
const ago = d => new Date(NOW - d * 864e5).toISOString();

test('estado de una agencia según su último ingreso', () => {
  assert.equal(agencyStatus({ created_at: ago(3), last_login_at: ago(1) }, NOW), 'new');
  assert.equal(agencyStatus({ created_at: ago(60), last_login_at: ago(14) }, NOW), 'active');
  assert.equal(agencyStatus({ created_at: ago(60), last_login_at: ago(15) }, NOW), 'at_risk');
  assert.equal(agencyStatus({ created_at: ago(60), last_login_at: ago(45) }, NOW), 'at_risk');
  assert.equal(agencyStatus({ created_at: ago(120), last_login_at: ago(46) }, NOW), 'inactive');
  assert.equal(agencyStatus({ created_at: ago(120), last_login_at: null }, NOW), 'never');
});
test('variación porcentual', () => {
  assert.equal(pctDelta(12, 10), 20);
  assert.equal(pctDelta(5, 10), -50);
  assert.equal(pctDelta(5, 0), null);
  assert.equal(pctDelta(0, 0), null);
  assert.equal(pctDelta(null, 4), -100);
});
test('buscar ignora acentos y mayúsculas; filtra por estado', () => {
  const list = [{ name: 'Impulso Digital', owner_name: 'Martina Cosa', owner_email: 'm@impulso.digital', created_at: ago(90), last_login_at: ago(2) },
    { name: 'Océano Ads', owner_name: 'Nico', owner_email: 'n@oceano.com', created_at: ago(90), last_login_at: ago(30) }];
  assert.equal(filterAgencies(list, { q: 'oceano' }, NOW).length, 1);
  assert.equal(filterAgencies(list, { q: 'MARTINA' }, NOW)[0].name, 'Impulso Digital');
  assert.equal(filterAgencies(list, { status: 'at_risk' }, NOW)[0].name, 'Océano Ads');
  assert.equal(filterAgencies(list, { status: 'all', q: '' }, NOW).length, 2);
  assert.equal(norm('Ñandú'), 'nandu');
});
test('filtro de usuarios', () => {
  const us = [{ email: 'a@x.com', confirmed: true, tenant_id: 't', is_owner: true, last_sign_in_at: ago(1) }, { email: 'b@x.com', confirmed: false, tenant_id: null, last_sign_in_at: null }, { email: 'c@x.com', confirmed: true, tenant_id: 't', is_admin: true }];
  assert.deepEqual(filterUsers(us, { kind: 'unconfirmed' }).map(u => u.email), ['b@x.com']);
  assert.deepEqual(filterUsers(us, { kind: 'no_agency' }).map(u => u.email), ['b@x.com']);
  assert.deepEqual(filterUsers(us, { kind: 'owners' }).map(u => u.email), ['a@x.com']);
  assert.deepEqual(filterUsers(us, { kind: 'admins' }).map(u => u.email), ['c@x.com']);
  assert.deepEqual(filterUsers(us, { kind: 'never' }).map(u => u.email), ['b@x.com', 'c@x.com']);
  assert.deepEqual(filterUsers(us, { q: 'B@X' }).map(u => u.email), ['b@x.com']);
});
test('ordenar: texto sin acentos, fechas, números y vacíos al final', () => {
  const rows = [{ n: 'zeta', c: 2, d: '2026-01-01T00:00:00Z' }, { n: 'Álamo', c: null, d: null }, { n: 'beta', c: 10, d: '2026-03-01T00:00:00Z' }];
  assert.deepEqual(sortRows(rows, 'n', 'asc').map(r => r.n), ['Álamo', 'beta', 'zeta']);
  assert.deepEqual(sortRows(rows, 'c', 'desc').map(r => r.n), ['beta', 'zeta', 'Álamo']);
  assert.deepEqual(sortRows(rows, 'c', 'asc').map(r => r.n), ['zeta', 'beta', 'Álamo']);
  assert.deepEqual(sortRows(rows, 'd', 'desc').map(r => r.n), ['beta', 'zeta', 'Álamo']);
  assert.equal(rows[0].n, 'zeta', 'no modifica la lista original');
});
test('geometría del gráfico', () => {
  const g = chartGeom([{ d: 'a', n: 0 }, { d: 'b', n: 5 }, { d: 'c', n: 10 }], { w: 300, h: 80 });
  assert.equal(g.max, 10);
  assert.equal(g.bars.length, 3);
  assert.equal(g.bars[0].h, 0);
  assert.ok(g.bars[2].h > g.bars[1].h);
  assert.ok(g.bars.every(b => b.x >= 0 && b.x + b.w <= 300 && b.y + b.h <= 80.01));
  assert.match(g.line, /^M[\d. ]+( L[\d. ]+)+$/);
  assert.ok(g.area.endsWith('Z'));
  const empty = chartGeom([]);
  assert.equal(empty.line, ''); assert.equal(empty.bars.length, 0);
  assert.equal(chartGeom([{ d: 'a', n: 0 }]).max, 1, 'sin datos no divide por cero');
  assert.equal(total([{ n: 2 }, { n: 3 }, { n: null }]), 5);
});
test('CSV: comillas, saltos, acentos, BOM y fórmulas neutralizadas', () => {
  const csv = toCsv([{ a: 'Hola, "mundo"', b: '=SUM(A1)', c: 'línea\n2', d: null }], [['a', 'Nombre'], ['b', 'Fórmula'], ['c', 'Texto'], ['d', 'Vacío']]);
  assert.ok(csv.startsWith('﻿Nombre,Fórmula,Texto,Vacío\r\n'));
  assert.ok(csv.includes('"Hola, ""mundo"""'));
  assert.ok(csv.includes("'=SUM(A1)"));
  assert.ok(csv.includes('"línea\n2"'));
  assert.ok(csv.endsWith(',\r\n'));
  assert.equal(toCsv([{ x: 1 }], [['x', 'X', r => r.x * 2]]), '﻿X\r\n2\r\n');
});
test('qué mirar hoy', () => {
  const ov = { support: { bugs_new: 2, errors_24h: 1, users_with_errors_24h: 1 }, totals: { accounts_unconfirmed: 3, accounts_without_agency: 0 } };
  const ag = [{ created_at: ago(90), last_login_at: ago(20), clients: 4, time_entries: 9 }, { created_at: ago(3), last_login_at: ago(3), clients: 0, time_entries: 0 }];
  const items = attentionItems(ov, ag, NOW);
  assert.deepEqual(items.map(i => i.go), ['bugs', 'logs', 'agencies', 'agencies', 'users']);
  assert.match(items[0].text, /^2 reportes nuevos/);
  assert.match(items[1].text, /^1 error en las últimas 24 h \(1 persona afectada\)/);
  assert.deepEqual(attentionItems({}, [], NOW), []);
  assert.equal(daysSince(null, NOW), null);
});
test('SVG del gráfico: escapa los textos y trae un título por punto', async () => {
  const { chartSvg } = await import('../js/admin/model.js');
  const s = [{ d: '2026-11-01', n: 3 }, { d: '2026-11-02', n: 0 }];
  const bars = chartSvg(s, { fmtDay: d => '<' + d + '>' });
  assert.equal((bars.match(/<rect/g) || []).length, 2);
  assert.ok(bars.includes('&lt;2026-11-01&gt;: 3') && !bars.includes('<2026'));
  const line = chartSvg(s, { kind: 'line', unit: ' visitas' });
  assert.ok(line.includes('class="line"') && line.includes('3 visitas'));
});
