// El editor es dueño del texto sin guardar. Una respuesta de generación solo aporta el archivo.
const assetFields = ['image_url', 'storage_path', 'image_generation', 'image_committed'];
export function mergeImage(local, remote) {
  if (!remote || remote.item_id !== local.item_id || (remote.image_committed ?? 0) < (local.image_committed ?? 0)) return local;
  const merged = { ...local };
  for (const field of assetFields) if (field in remote) merged[field] = remote[field];
  return merged;
}

export function applyGeneratedImage(pack, saved, itemId) {
  if (!pack || pack.id !== saved?.id || !itemId) return;
  const idx = pack.items.findIndex(it => it.item_id === itemId);
  const image = saved.items.find(it => it.item_id === itemId);
  if (idx >= 0 && image) pack.items[idx] = mergeImage(pack.items[idx], image);
}

// Si la persona siguió escribiendo, conserva el texto y toma la versión recién confirmada.
export function acceptEdits(local, saved, keepText) {
  const items = local.items.map(it => {
    const row = saved.items.find(x => x.item_id === it.item_id);
    if (!row) return it;
    const latest = (it.image_committed ?? 0) > (row.image_committed ?? 0) ? it : row;
    return mergeImage(keepText ? { ...it, edit_version: row.edit_version } : row, latest);
  });
  return { ...saved, items };
}
