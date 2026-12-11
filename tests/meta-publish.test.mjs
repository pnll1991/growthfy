import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchPublish, reconcilePublish } from '../supabase/functions/meta-publish/dispatch.js';

const scope = { p_tenant: 'agencia', p_client: 'cliente', p_member: 'persona' };
const request = { p_connection: 'conexion', p_item: 'pieza', p_target: 'facebook_post', p_payload: { page_id: '11', caption: 'Anuncio' } };

// Transporte en memoria. Las restricciones y transacciones de las RPC se prueban en 69_meta_publish.
function ledger() {
  let job, item = { id: 'pieza', status: 'approved' };
  const calls = [];
  return {
    calls,
    async rpc(name, args) {
      calls.push([name, args]);
      if (name === 'reserve_meta_publish') {
        const send = !job || job.status === 'error';
        if (send) job = { id: 'operacion', client_id: args.p_client, status: 'sending' };
        return { data: { send, job, item } };
      }
      assert.equal(name, 'resolve_meta_publish');
      assert.equal(args.p_job, job.id);
      if (!['sending', 'uncertain'].includes(job.status)) return { data: { job, item } };
      if (args.p_outcome === 'uncertain') job = { ...job, status: 'uncertain' };
      else if (['absent', 'rejected'].includes(args.p_outcome)) job = { ...job, status: 'error' };
      else {
        job = { ...job, status: 'published', external_id: args.p_external_id, external_url: args.p_url };
        item = { ...item, status: 'published', published_url: args.p_url };
      }
      return { data: { job, item } };
    },
  };
}

test('Meta confirma, falla el registro y se repite la operación. Se envía una vez y se recupera la misma pieza', async () => {
  for (const commit of [false, true]) {
    const db = ledger(), rpc = db.rpc;
    let effects = 0, saves = 0;
    db.rpc = async (name, args) => {
      if (name === 'resolve_meta_publish' && !saves++) {
        if (commit) await rpc(name, args);
        throw new Error('respuesta perdida');
      }
      return rpc(name, args);
    };
    const send = async () => {
      assert.equal(db.calls[0][0], 'reserve_meta_publish');
      effects++; return { id: '11_22' };
    };
    const run = () => dispatchPublish(db, scope, request, { send, link: id => 'https://www.facebook.com/' + id });
    const [a, b] = await Promise.all([run(), run()]);
    assert.equal(a.job.status, 'published');
    assert.equal(b.job.id, a.job.id);
    const replay = await run();
    assert.equal(replay.repeated, true);
    assert.equal(replay.item.status, 'published');
    assert.equal(replay.item.published_url, 'https://www.facebook.com/11_22');
    assert.deepEqual(replay.item, a.item);
    assert.equal(effects, 1);
  }
});

test('un corte de red o una respuesta sin id obliga a conciliar y nunca dispara otro POST', async () => {
  for (const result of [null, {}, { id: 'inválido' }]) {
    const db = ledger();
    let effects = 0;
    const send = () => { effects++; if (result === null) throw new Error('timeout'); return result; };
    const run = () => dispatchPublish(db, scope, request, { send });
    const { job } = await run();
    assert.equal(job.status, 'uncertain');
    assert.equal((await run()).job.status, 'uncertain');
    const resolution = { job_id: job.id, external_id: '11_33', outcome: 'verified', confirmed: true };
    await assert.rejects(reconcilePublish(db, scope, { ...resolution, confirmed: false }), /Confirmá/);
    await assert.rejects(reconcilePublish(db, scope, { ...resolution, external_id: '' }), /identificador/);
    const repaired = await reconcilePublish(db, scope, resolution);
    assert.equal(repaired.item.status, 'published');
    assert.equal((await run()).job.external_id, '11_33');
    assert.equal(effects, 1);
  }
});

test('si ni siquiera se puede guardar la respuesta, la reserva impide duplicar el envío', async () => {
  const db = ledger(), rpc = db.rpc;
  db.rpc = (name, args) => name === 'resolve_meta_publish' ? { error: { message: 'sin conexión' } } : rpc(name, args);
  let attempts = 0;
  const run = () => dispatchPublish(db, scope, request, { send: () => { attempts++; return { id: '11_22' }; } });
  const { job } = await run();
  assert.equal(job.external_id, '11_22');
  assert.equal(job.status, 'sending');
  db.rpc = rpc;
  assert.equal((await run()).job.status, 'sending');
  assert.equal(attempts, 1);
});

test('sin reserva o con contenedores incompletos nunca se hace el envío final', async () => {
  let effects = 0;
  const send = () => { effects++; return { id: '33' }; };
  const unavailable = { rpc: async () => ({ error: { message: 'sin reserva' } }) };
  await assert.rejects(dispatchPublish(unavailable, scope, request, { send }), /sin reserva/);
  const db = ledger();
  const failed = await dispatchPublish(db, scope, request, { send, prepare: () => { throw new Error('sin imagen'); } });
  assert.equal(failed.job.status, 'error');
  assert.equal(effects, 0);
  const success = await dispatchPublish(db, scope, request, { send, link: () => { throw new Error('sin enlace'); } });
  assert.equal(success.job.external_id, '33');
  assert.equal(effects, 1);
});
