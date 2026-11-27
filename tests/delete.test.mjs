// node --test tests/  — eliminar oportunidades y propuestas (js/data/delete.js): las mismas reglas y conteos que
// deal_delete_preview / proposal_delete_preview (supabase/migrations/20261223000100_deal_proposal_delete.sql) y la demo de Oportunidades.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.window ??= {};
globalThis.location ??= { search: '?demo', hash: '' };
const D = await import('../js/data/delete.js');
const DEMO = await import('../js/demo/db.js');
const CRM = await import('../js/modules/crm.js');
const PROPS = await import('../js/modules/proposals.js');

const deal = { id: 'd1', title: 'Web Bodegon', stage: 'proposal', archived_at: '2026-11-20T10:00:00Z' };
const rows = {
  activity: [{ id: 'a1', deal_id: 'd1', client_id: null }, { id: 'a2', deal_id: 'd1', client_id: 'c1' }, { id: 'a3', deal_id: 'otra', client_id: null }],
  proposal: [{ id: 'p1', deal_id: 'd1', status: 'draft' }, { id: 'p2', deal_id: 'd1', status: 'sent' }, { id: 'p3', deal_id: 'd1', status: 'accepted', converted_at: '2026-11-01' },
    { id: 'p4', deal_id: 'd1', status: 'viewed', duplicated_from: 'p2' }],
  proposal_item: [{ proposal_id: 'p1' }, { proposal_id: 'p2' }, { proposal_id: 'p2' }, { proposal_id: 'p3' }],
  share_link: [{ proposal_id: 'p2' }, { proposal_id: 'p3' }],
};

test('dealDeleteImpact: se van la actividad sin cliente y las propuestas no aceptadas; quedan la del cliente y las aceptadas', () => {
  const imp = D.dealDeleteImpact(deal, rows);
  assert.deepEqual(imp.deletes, { activities: 1, proposals: 3, proposal_items: 3, share_links: 1 });
  assert.deepEqual(imp.unlinks, { client_activities: 1, accepted_proposals: 1 });
  assert.equal(imp.can_delete, true);
  assert.equal(imp.deal.archived, true, 'archivada también se elimina');
  assert.equal(imp.confirm_required, true);
  assert.deepEqual(D.dealDeleteText(imp), {
    deletes: ['1 nota de actividad', '3 propuestas', '1 link compartido'],
    unlinks: ['1 nota de actividad en el historial del cliente', '1 propuesta aceptada'] });
});

test('dealDeleteImpact: sin nada colgando no pide el nombre; ganada no se puede', () => {
  const bare = D.dealDeleteImpact({ id: 'x', title: 'Sola', stage: 'lead' }, rows);
  assert.equal(bare.confirm_required, false);
  assert.deepEqual(D.dealDeleteText(bare), { deletes: [], unlinks: [] });
  const won = D.dealDeleteImpact({ ...deal, stage: 'won' }, rows);
  assert.equal(won.can_delete, false);
  assert.equal(won.blockers.won, 1);
  assert.match(D.dealBlockedText(won), /ya se ganó.*Archivala/);
});

test('proposalDeleteImpact: borrador sin links no pide título; enviada con link sí; aceptada no se borra', () => {
  const draft = D.proposalDeleteImpact({ id: 'p1', number: 1, title: 'B', status: 'draft' }, rows);
  assert.deepEqual([draft.can_delete, draft.needs_admin, draft.confirm_required, draft.deletes.items], [true, false, false, 1]);
  const sent = D.proposalDeleteImpact({ id: 'p2', number: 2, title: 'Web completa', status: 'sent' }, rows);
  assert.deepEqual([sent.can_delete, sent.needs_admin, sent.confirm_required], [true, true, true]);
  assert.deepEqual(D.proposalDeleteText(sent), { deletes: ['2 ítems', '1 link compartido'], unlinks: ['1 versión que salió de esta'] });
  const acc = D.proposalDeleteImpact({ id: 'p3', number: 3, title: 'Aceptada', status: 'accepted', converted_at: 'x' }, rows);
  assert.equal(acc.can_delete, false);
  assert.match(D.proposalBlockedText(acc), /#3 «Aceptada»: el cliente la aceptó/);
});

test('permisos: oportunidades dueño o dirección; propuestas, borrador con crm:manage y lo demás con agencia:manage', () => {
  const has = list => p => list.includes(p);
  assert.equal(D.isCrmAdmin(has(['crm:manage', 'agencia:manage'])), true);
  assert.equal(D.isCrmAdmin(has(['crm:manage'])), false, 'account manager no');
  assert.equal(D.isCrmAdmin(has(['agencia:manage'])), false, 'hacen falta los dos');
  assert.equal(D.canDeleteProposal({ status: 'draft' }, has(['crm:manage'])), true);
  assert.equal(D.canDeleteProposal({ status: 'sent' }, has(['crm:manage'])), false);
  assert.equal(D.canDeleteProposal({ status: 'rejected' }, has(['crm:manage', 'agencia:manage'])), true);
  assert.equal(D.canDeleteProposal({ status: 'draft' }, has(['crm:view'])), false);
});

test('confirmsName: sin distinguir mayúsculas ni espacios, y nunca con un nombre vacío', () => {
  assert.equal(D.confirmsName('  web bodegon ', 'Web Bodegon'), true);
  assert.equal(D.confirmsName('Web', 'Web Bodegon'), false);
  assert.equal(D.confirmsName('', ''), false);
});

test('los textos de la interfaz son los mismos que los de la base', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261223000100_deal_proposal_delete.sql', import.meta.url), 'utf8');
  for (const s of [D.NO_DEAL_DELETE, D.NO_PROPOSAL_ADMIN, 'ya se ganó (se convirtió en cliente o en proyectos y cuenta en las ventas). Archivala para sacarla del pipeline sin perder ese historial.',
    'el cliente la aceptó y de ahí salieron sus proyectos. Queda como constancia de lo aceptado.', 'Para eliminarla, escribí el nombre de la oportunidad tal cual: «',
    'Para eliminarla, escribí el título de la propuesta tal cual: «']) assert.ok(sql.includes(s), s);
});

test('nada en el front borra oportunidades ni propuestas con un DELETE directo', () => {
  for (const f of ['../js/modules/crm.js', '../js/modules/proposals.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\('(deal|proposal)'\)\.delete\(/, f);
  }
  assert.ok(CRM && PROPS && DEMO);
});
