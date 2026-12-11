(async () => {
  const page = Alpine.$data(document.querySelector('[data-module=content]'));
  if (!Alpine.store('app').demo) throw new Error('Usá la demo');
  const item = page.items.find(i => i.status === 'approved' || i.status === 'scheduled');
  if (!item) throw new Error('No hay pieza aprobada entre ' + page.items.length + ' piezas');
  await page.openItem(item.id);
  await page.openPublishModal({client_id:item.client_id, content_item_id:item.id, item_status:item.status, channel:'facebook', copy: 'Prueba local'});
  await page.runPublishSocial();
  const job = page.pub.jobs[0];
  if (!job || page.draft.status !== 'published' || page.pub.item_status !== 'published' || !page.metaSocialBlocked || job.external_url !== page.draft.published_url)
    throw new Error('La pieza no quedó sincronizada. ' + page.pub.error);
  await page.runPublishSocial();
  if (page.pub.jobs.length !== 1) throw new Error('Se duplicó el registro');
  page.pub.jobs.unshift({...job, id:'simulado', external_id:null, status:'uncertain'});
  await Alpine.nextTick();
  const details = document.querySelector('.cc-pub-job details');
  if (!details || !details.querySelector('button').disabled) throw new Error('Falta el control manual');
  details.querySelector('input[type=checkbox]').click();
  await Alpine.nextTick();
  if (details.querySelectorAll('button')[1].disabled) throw new Error('No se habilitó la verificación');
  return {item:page.draft.status, url:page.draft.published_url, reconciliation: true};
})()
