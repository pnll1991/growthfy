// Una intención tiene un único dueño del envío. Los reintentos solo leen el
// comprobante o reparan la escritura local, incluso si se perdió la respuesta.
const externalId = /^[0-9]{1,40}(_[0-9]{1,40})?$/;

async function rpc(admin, name, params) {
  const { data, error } = await admin.rpc(name, params);
  if (error || !data?.job?.id) throw new Error(error?.message || 'No se pudo verificar el registro de Meta.');
  return data;
}

export async function reconcilePublish(admin, scope, body) {
  if (!['verified', 'absent'].includes(body.outcome) || body.confirmed !== true)
    throw new Error('Confirmá el resultado después de revisar Meta.');
  const id = body.outcome === 'verified' ? String(body.external_id || '').trim() : null;
  if (id !== null && !externalId.test(id)) throw new Error('Ingresá el identificador de la publicación o campaña en Meta.');
  return rpc(admin, 'resolve_meta_publish', { ...scope, p_job: body.job_id, p_outcome: body.outcome, p_external_id: id });
}

/** prepare solo crea contenedores privados de Instagram. Solo send tiene efectos visibles o económicos. */
export async function dispatchPublish(admin, scope, request, { prepare = async () => null, send, link }) {
  const reservation = await rpc(admin, 'reserve_meta_publish', { ...scope, ...request });
  const { job } = reservation;
  async function settle(outcome, id = null, url = null, message = null) {
    const args = { ...scope, p_job: job.id, p_outcome: outcome, p_external_id: id, p_url: url, p_error: message };
    try {
      return await rpc(admin, 'resolve_meta_publish', args);
    } catch {
      // La primera transacción pudo haberse confirmado. Repetir solo la parte local.
      try { return await rpc(admin, 'resolve_meta_publish', args); }
      catch {
        // Aun sin base, la reserva previa a la llamada sigue impidiendo otro envío.
        return { job: { ...job, external_id: id, external_url: url,
          error: 'No se pudo confirmar el registro local. Revisá el resultado en Meta y conciliá el envío.' } };
      }
    }
  }
  if (reservation.send !== true) {
    if (job.status === 'uncertain' && job.external_id) return settle('remote', job.external_id, job.external_url);
    return { job, item: reservation.item, repeated: true };
  }
  let prepared;
  try { prepared = await prepare(); }
  catch (error) { return settle('rejected', null, null, error.message || 'No se pudo preparar el material.'); }
  let id;
  try {
    const result = await send(prepared);
    id = String(result?.id || '');
  } catch (error) {
    if (error.rejected) return settle('rejected', null, null, error.message);
    return settle('uncertain');
  }
  if (!externalId.test(id)) return settle('uncertain');
  let url = null;
  try { url = await link(id); } catch { /* el enlace es secundario al comprobante */ }
  return settle('remote', id, url);
}
