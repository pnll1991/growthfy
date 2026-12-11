// CHROME=/usr/bin/chromium node tests/browser-check.mjs '#/inicio' "$(cat tests/routes-browser.js)"
(async () => {
  const app = Alpine.store('app');
  if (!app.demo) throw new Error('Usá la demo');
  const { modules, instanceOf } = await import('/js/core.js');
  const tested = [];
  const until = async cond => {
    for (let i = 0; i < 200; i++) {
      if (cond()) return;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('No se cumplió ' + cond);
  };
  const start = performance.now();
  app.openCommand();
  app.cmdQ = 'crear tarea';
  const create = () => app.cmdGroups.flatMap(g => g.items).find(it => it.label === 'Crear tarea');
  await until(create);
  app.runCmd(create());
  await until(() => instanceOf('tasks')?.$refs?.drawer?.open);
  const firstActionMs = Math.round(performance.now() - start);
  instanceOf('tasks').$refs.drawer.close();
  for (const m of modules) {
    if (m.hidden || !app.canOpen(m)) continue;
    if (!await app.go(m.id)) throw new Error('Navegación a ' + m.id + ' ' + app.pageError);
    if (!document.querySelector('[data-module=' + m.id + '] .page')) throw new Error('Falta la plantilla de ' + m.id);
    tested.push(m.id);
  }
  await app.openAssistant();
  await until(() => instanceOf('assistant')?.$refs?.dlg?.open);
  instanceOf('assistant').$refs.dlg.close();
  await app.go('clients');
  window.dispatchEvent(new CustomEvent('gf:import', { detail: { kind: 'clients' } }));
  await until(() => app.page === 'import' && instanceOf('import')?.kind === 'clients');
  return { routes: tested.length, tested, firstActionMs, command: true, importer: true };
})()
