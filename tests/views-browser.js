// CHROME=/usr/bin/chromium node tests/browser-check.mjs '#/inicio' "$(cat tests/views-browser.js)"
(async () => {
  const app = Alpine.store('app');
  if (!app.demo) throw new Error('Usá la demo');
  const check = (condition, text) => { if (!condition) throw new Error(text); };
  const views = () => Array.from(document.querySelectorAll('[data-module]'), el => el.dataset.module);
  const requested = () => performance.getEntriesByType('resource').filter(e => e.name.includes('/views/')).length;
  const initial = { views: views(), requests: requested(), elements: document.querySelectorAll('*').length };
  check(initial.views.join() === 'home' && initial.requests === 1, 'Se descargaron vistas de más');
  const realFetch = window.fetch;
  let failed = 0;
  window.fetch = async (url, opts) => {
    if (String(url).includes('/views/content.html')) { failed++; return new Response('Sin red', { status: 503 }); }
    return realFetch(url, opts);
  };
  try {
    check(!await app.go('content'), 'Se aceptó una respuesta con error');
    check(app.pageError && !views().includes('content'), 'Falta la recuperación de Contenidos');
    check(await app.go('clients'), 'No se pudo navegar a Clientes');
    check(!app.pageError && views().includes('clients'), 'Clientes no se montó correctamente');
  } finally { window.fetch = realFetch; }
  check(await app.go('content') && views().includes('content'), 'No se pudo reintentar');
  const count = requested();
  await app.go('home');
  check(await app.go('content') && requested() === count, 'Volvió a descargar la vista');
  await app.openNotifications();
  const dialog = document.querySelector('[data-module=notifications] dialog[open]');
  check(dialog, 'Falta el panel de notificaciones');
  dialog.close();
  // El enlace de una notificación puede llegar antes que la vista y los datos.
  const { table } = await import('/js/demo/db.js');
  const id = crypto.randomUUID();
  table('task').insert({ ...table('task').list()[0], id });
  window.fetch = async (url, opts) => {
    if (String(url).includes('/views/tasks.html')) await new Promise(r => setTimeout(r, 250));
    return realFetch(url, opts);
  };
  try {
    location.hash = '#/tareas/' + id;
    for (let n = 0; n < 200 && !document.querySelector('[data-module=tasks] dialog[open]'); n++)
      await new Promise(r => setTimeout(r, 50));
  } finally { window.fetch = realFetch; }
  check(app.page === 'tasks' && views().includes('tasks'), 'Falta Tareas');
  const t = Alpine.$data(document.querySelector('[data-module=tasks]'));
  check(location.hash === '#/tareas' && t.original.id === id && t.$refs.drawer.open, 'Se perdió el enlace directo');
  t.$refs.drawer.close();
  await t.openCreate();
  check(t.$refs.drawer.open, 'No se abrió el panel después de cargar la plantilla');
  t.$refs.drawer.close();
  return { initial, failed, views: views(), retry: true, deepLink: true };
})()
