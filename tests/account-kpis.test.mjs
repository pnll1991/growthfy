// Ambos puntos de entrada usan syncConnection. El proveedor y la RPC se simulan
// aquí, la proyección de PostgreSQL se prueba en 70_account_kpis.test.sql.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncConnection, SC_DRIVER, ASSIGNMENT_CONFLICT } from '../supabase/functions/connections-hook/search-console.js';
import { META_DRIVER } from '../supabase/functions/connections-hook/meta-ads.js';
import { GA4_DRIVER } from '../supabase/functions/connections-hook/ga4.js';
import { ADS_DRIVER } from '../supabase/functions/connections-hook/google-ads.js';

const examples = [
  [SC_DRIVER, 'totals', ['sc-domain:a.com', 'sc-domain:b.com'], { clicks: 3, impressions: 10 }],
  [GA4_DRIVER, 'report', ['properties/10', 'properties/20'], { sessions: 10, conversions: 8, revenue_cents: 500, currency: 'USD' }],
  [ADS_DRIVER, 'adsTotals', ['123@456', '789'], { clicks: 10, impressions: 100, conversions: 2, spend_cents: 50, revenue_cents: 500, currency: 'ARS' }],
  [META_DRIVER, 'metaTotals', ['act_111', 'act_222'], { clicks: 3, impressions: 45, leads: 2, conversions: 1, spend_cents: 500, revenue_cents: 1000, currency: 'USD' }],
];
for (const [driver, method, ids, totals] of examples) {
  test(method + ' entrega dos observaciones por mes al sincronizar dos cuentas del mismo cliente', async () => {
    const calls = [], accounts = ids.map(external_id => ({ external_id, client_id: 'c1' }));
    const svc = async (action, args) => {
      calls.push([action, args]);
      if (action === 'sync_targets') return { token_enc: 'mock', accounts, sync_revision: '10000000000000001' };
      if (action === 'put_kpis') return { written: 2, skipped_manual: 0 };
      return { connection: {} };
    };
    const google = { accessToken: async () => 'fake', [method]: async (_token, id) => ({ ...totals,
      // Un campo inesperado de la API no puede cambiar el destino.
      client_id: 'otro', period: '2020-01-01', external_id: 'otro', ...(id === ids[1] && totals.currency ? { currency: 'EUR' } : {}) }) };
    const result = await syncConnection({ svc, decrypt: async x => x, google }, { today: '2026-11-12', months: 1 }, driver);
    assert.equal(result.written, 2);
    assert.deepEqual(calls.map(([a]) => a), ['sync_targets', 'put_kpis', 'set_sync']);
    const { sync_revision, rows } = calls[1][1];
    assert.equal(sync_revision, '10000000000000001');
    assert.deepEqual(rows, ids.flatMap(external_id => ['2026-10-01', '2026-11-01'].map(period => ({
      ...totals, client_id: 'c1', external_id, period, ...(external_id === ids[1] && totals.currency ? { currency: 'EUR' } : {}),
    }))));
  });
}

test('se registran los meses incompletos, la mezcla de divisas y los conflictos de asignación', async () => {
  const sync = async put => {
    let saved;
    const svc = async (action, args) => {
      if (action === 'sync_targets') return { token_enc: 'test', accounts: [{ external_id: 'act_1', client_id: 'c1' }], sync_revision: '3' };
      if (action === 'put_kpis') return put;
      if (action === 'set_sync') saved = args;
    };
    const result = await syncConnection({ svc, decrypt: async x => x, google: { accessToken: async () => 'test',
      metaTotals: async () => ({ clicks: 5, impressions: 10, currency: 'USD' }) } }, { today: '2026-11-12', months: 1 }, META_DRIVER);
    assert.deepEqual(saved, { ok: result.ok, message: result.message });
    return result;
  };
  const partial = await sync({ pending: 1, written: 1, mixed_currency: 1 });
  assert.match(partial.message, /meses pendientes/);
  assert.match(partial.message, /monedas distintas/);
  const conflict = await sync({ assignment_conflict: true });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.message, ASSIGNMENT_CONFLICT);
});

test('la demo suma dos conexiones, deduplica la misma cuenta y detecta una asignación incompatible', async () => {
  globalThis.window ??= globalThis;
  globalThis.location ??= { search: '?demo', hash: '', pathname: '/' };
  const { demoApi, demoAdsTotals } = await import('../js/modules/connections.js');
  const { table, demoSettings } = await import('../js/demo/db.js');
  const connections = table('connection'), accounts = table('connection_account'), kpis = table('kpi_snapshot');
  const [c1, c2] = table('client').list(c => !c.archived_at && !c.is_internal);
  const a = connections.insert({ provider: 'google_ads', secret_set_at: 'ok' });
  const b = connections.insert({ provider: 'google_ads', secret_set_at: 'ok' });
  accounts.insert({ connection_id: a.id, client_id: c1.id, external_id: '123' });
  const alias = accounts.insert({ connection_id: b.id, client_id: c1.id, external_id: '123@456' });
  accounts.insert({ connection_id: b.id, client_id: c1.id, external_id: '789' });
  const partial = await demoApi.sync(a.id);
  assert.equal(partial.written, 0);
  assert.match(partial.message, /meses pendientes/);
  for (const id of [b.id, a.id]) {
    const result = await demoApi.sync(id);
    assert.equal(result.ok, true);
    const rows = kpis.list(k => k.source === 'google_ads' && k.client_id === c1.id);
    assert.ok(rows.length);
    for (const r of rows) {
      const total = ['123','789'].reduce((sum, ext) => sum + demoAdsTotals(ext, r.period, demoSettings().currency).spend_cents, 0);
      assert.equal(r.spend_cents, total);
    }
  }
  accounts.update(alias.id, { client_id: c2.id });
  const conflict = await demoApi.sync(a.id);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.message, ASSIGNMENT_CONFLICT);
});
