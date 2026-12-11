// CHROME=/usr/bin/chromium WIDTH=375 node tests/browser-check.mjs '#/clientes' "$(cat tests/profitability-browser.js)"
// El cliente c3 de la demo tiene un solo proyecto y ningún gasto sin asignar.
(async () => {
  if (!new URLSearchParams(location.search).has('demo')) throw new Error('Esta prueba requiere la demo.');
  const until = async predicate => {
    const end = Date.now() + 15000;
    while (!predicate()) {
      if (Date.now() > end) throw new Error('Sin respuesta de ' + predicate);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const app = Alpine.store('app');
  const page = id => Alpine.$data(document.querySelector('[data-module=' + id + ']'));
  const clients = page('clients');
  await until(() => clients.clients.length > 0);
  const client = clients.clients.find(x => x.id === 'c3');
  const project = clients.projects.find(p => p.client_id === client.id);
  await clients.openClient(client.id, { tab: 'rentabilidad' });
  await until(() => clients.profit?.rows?.length === 4);
  await Alpine.nextTick();
  if (!document.querySelector('#cl-panel-rentabilidad').innerText.includes('a la fecha')) throw new Error('Falta el corte del cliente.');
  const result = { cliente: clients.profit.rows[0].margin_to_date };
  await app.go('projects');
  const projects = page('projects');
  await projects.openProject(project.id);
  projects.setTab('rentabilidad');
  await until(() => projects.det.profit?.length === 4);
  await Alpine.nextTick();
  if (!document.querySelector('#pj-panel-rentabilidad').innerText.includes('a la fecha')) throw new Error('Falta el corte del proyecto.');
  result.proyecto = projects.det.profit[0].margin;
  await app.go('reports');
  const reports = page('reports');
  await until(() => reports.clientRows.length > 0);
  const month = app.today.slice(0, 7);
  reports.preset = 'custom';
  reports.custom = { from: month, to: month };
  await reports.loadReports();
  result.reporte = reports.clientRows.find(x => x.client_id === client.id)?.margin_cents;
  await app.go('home');
  const home = page('home');
  await until(() => home.d?.clients?.length);
  result.inicio = home.d.clients.find(x => x.client_id === client.id)?.margin_to_date_cents;
  if (!Number.isInteger(result.inicio) || new Set(Object.values(result)).size !== 1) throw new Error(JSON.stringify(result));
  return result;
})()
