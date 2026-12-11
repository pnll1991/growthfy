// CHROME=/usr/bin/chromium node tests/browser-check.mjs '#/facturacion' "$(cat tests/invoice-browser.js)"
(async () => {
  if (!new URLSearchParams(location.search).has('demo')) throw new Error('Esta prueba requiere la demo.');
  const until = async (condition, message) => {
    const end = performance.now() + 10000;
    while (!condition()) {
      if (performance.now() >= end) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const drawer = document.querySelector('#inv-drawer');
  const page = Alpine.$data(document.querySelector('[data-module=invoices]'));
  await page.ready();
  const client = page.clients.find(c => !c.archived_at && !c.is_internal && c.currency === 'ARS');
  await page.openCreate({ client_id: client.id });
  await Alpine.nextTick();
  await Promise.all(drawer.getAnimations().map(animation => animation.finished));
  const line = page.form.lines[0];
  Object.assign(line, { kind: 'fee', description: 'Revisión', unit: '40' });
  await Alpine.nextTick();
  const save = Array.from(drawer.querySelectorAll('button')).find(el => el.getAttribute('@click') === 'saveDraft()');
  save.click();
  const project = 'il-p-' + line.key, month = 'il-m-' + line.key;
  await until(() => document.activeElement.id === project, 'No se enfocó el proyecto.');
  const invalid = Array.from(drawer.querySelectorAll('[aria-invalid=true]'), el => el.id);
  if (page.form.id || invalid.join() !== [project, month].join()) throw new Error('Validación incompleta del fee.');
  line.kind = 'other';
  page.addLine();
  Object.assign(page.form.lines[1], { description: 'Diseño', unit: '5' });
  const id = await page.saveDraft();
  const first = page.current?.total_cents;
  if (!id || !first) throw new Error(page.formError || 'Falló el alta.');
  page.form.lines[0].unit = '100';
  const edited = await page.saveDraft();
  const detail = page.form.lines.map(l => l.description);
  if (edited !== id || page.current?.total_cents <= first || detail.join() !== 'Revisión,Diseño' || page.formError)
    throw new Error(page.formError || 'No se conservó el borrador editado.');
  // Una respuesta exitosa seguida de una falla de lectura no debe descartar lo que se acaba de escribir.
  const load = page.load;
  page.load = async () => { page.loadError = 'Error simulado de recarga'; };
  page.form.lines[0].unit = '200';
  try {
    if (await page.saveDraft({ quiet: true }) || !page.formError.includes('se guardó') || page.form.lines[0].unit !== '200')
      throw new Error('El editor perdió el cambio o permitió emitir sin verificar la recarga.');
  } finally { page.load = load; }
  await page.load();
  if (page.linesOf(id)[0]?.unit_cents !== 20000) throw new Error('No se recuperó el importe al recargar.');
  return { invalid, detail, edited: true, recovered: true };
})()
