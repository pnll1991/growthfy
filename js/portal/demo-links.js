// Solo demo: la base de la demo vive en memoria por pestaña, así que «Abrir como lo ve el cliente» (otra pestaña) no vería un link
// recién creado en la app. Los links del portal creados o revocados en la demo se copian a localStorage y el portal de la demo los
// suma a su base al arrancar. En producción no se usa: los links están en la base.
const KEY = 'gf-demo-portal-links';
const COLS = ['id', 'kind', 'client_id', 'proposal_id', 'token', 'label', 'expires_at', 'revoked_at', 'created_at', 'created_by'];
export function saveDemoLinks(rows) {
  try { localStorage.setItem(KEY, JSON.stringify(rows.filter(l => l.kind === 'portal').map(l => Object.fromEntries(COLS.map(k => [k, l[k] ?? null]))))); } catch {}
}
/** Suma (o actualiza por id) los links guardados en `list` (demoDb.share_link). */
export function mergeDemoLinks(list) {
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch {}
  for (const s of Array.isArray(saved) ? saved : []) {
    if (!s || s.kind !== 'portal' || typeof s.token !== 'string') continue;
    const cur = list.find(l => l.id === s.id);
    if (cur) Object.assign(cur, { token: s.token, revoked_at: s.revoked_at, expires_at: s.expires_at });
    else list.push({ ...s, tenant_id: 'demo', last_viewed_at: null, view_count: 0 });
  }
}
