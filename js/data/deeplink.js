// Links directos a una entidad: «#/<pantalla>/<uuid>» (los arman los avisos de Growthfy Watch, docs/WEBHOOKS.md). Sin DOM: probado con Node.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** { path, id } si el hash es «#/<pantalla>/<uuid>» (con o sin «?…» al final); si no, null. */
export function deepLink(hash) {
  const [path, id, extra] = String(hash || '').replace(/^#\/?/, '').split('?')[0].split('/');
  return path && id && extra === undefined && UUID.test(id) ? { path, id: id.toLowerCase() } : null;
}
