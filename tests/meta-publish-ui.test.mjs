// Componente en modo real con el transporte de Supabase simulado. No se llama a Meta.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const app = { tenant: { id: 'agencia' }, has: () => true, toast() {} };
const db = { functions: {} };
globalThis.window = {
  APP_CONFIG: { SUPABASE_URL: 'https://example.invalid', SUPABASE_ANON_KEY: 'test' },
  supabase: { createClient: () => db }, Alpine: { store: () => app },
};
globalThis.location = { search: '', hash: '', pathname: '/' };
await import('../js/modules/content.js');
const { modules } = await import('../js/core.js');
const page = () => {
  const p = modules.find(m => m.id === 'content').component();
  Object.assign(p.pub, {
    client_id: 'c', connection_id: 'a', caption: 'Novedades', media_url: 'https://example.org/foto.jpg',
    accounts: [{ connection_id: 'a', external_id: 'act_123' }], campaign_name: 'Prueba',
  });
  return p;
};
const targets = {
  pages: [{ id: '10', name: 'Página' }],
  ig_accounts: [{ id: '20', page_id: '30', name: 'Otra página' }],
};

test('publicación real requiere elección explícita y respeta la página de la cuenta elegida', async () => {
  const p = page(), sent = [];
  db.functions.invoke = async (_, { body }) => {
    if (body.action === 'list_targets') return { data: targets };
    sent.push(body);
    return { data: { job: { id: 'job', client_id: 'c', status: 'published' } } };
  };
  await p.loadMetaTargets();
  assert.deepEqual([p.pub.page_id, p.pub.ig_user_id], ['', '']);
  await p.runPublishSocial();
  p.pub.ig_user_id = '999';
  await p.runPublishSocial();
  p.pub.ad_account_id = 'act_123';
  await p.runCreateMetaCampaign();
  assert.deepEqual(sent, []);
  p.pub.page_id = '10';
  p.pub.ig_user_id = '20';
  await p.runPublishSocial();
  p.pub.target = 'facebook_post';
  await p.runPublishSocial();
  assert.deepEqual(sent.map(b => [b.page_id, b.ig_user_id]), [['30', '20'], ['10', null]]);
});

test('un error de Meta muestra su motivo y descarta los destinos y permisos anteriores', async () => {
  const p = page();
  db.functions.invoke = async () => ({ data: { ...targets, campaigns_enabled: true } });
  await p.loadMetaTargets();
  assert.ok(p.pub.campaignsEnabled);
  p.pub.ig_user_id = '20';
  db.functions.invoke = async () => ({ error: { context: Response.json({ error: 'Volvé a conectar Meta.' }, { status: 403 }) } });
  await p.changeMetaConnection('b');
  assert.equal(p.pub.targetsError, 'Volvé a conectar Meta.');
  assert.deepEqual([p.pub.igAccounts, p.pub.pages, p.pub.ig_user_id, p.pub.campaignsEnabled], [[], [], '', false]);
  assert.equal(p.metaDestination, null);
});

test('una respuesta tardía no restaura permisos ni destinos después de cambiar de conexión', async () => {
  const p = page();
  let finish;
  db.functions.invoke = () => new Promise(resolve => { finish = resolve; });
  const old = p.loadMetaTargets();
  await p.changeMetaConnection('');
  db.functions.invoke = async () => ({ data: { pages: [], ig_accounts: [] } });
  await p.changeMetaConnection('a');
  finish({ data: { ...targets, campaigns_enabled: true } });
  await old;
  assert.deepEqual([p.pub.pages, p.pub.igAccounts, p.pub.campaignsEnabled, p.pub.targetsLoading], [[], [], false, false]);
});
