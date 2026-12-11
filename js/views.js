// Una sola descarga por pantalla, incluso si coinciden el hash, un comando y la navegación.
// El rechazo no queda en caché: el botón Reintentar puede volver a pedir la plantilla.
export function viewLoader(mount, request = url => fetch(url, { signal: AbortSignal.timeout(20000) }), prepare = () => {}) {
  const pending = new Map();
  return function load(mod) {
    if (!pending.has(mod.id)) {
      const promise = (async () => {
        const [response, root] = await Promise.all([request(mod.template), prepare(mod)]);
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const html = await response.text();
        // Algunos servidores devuelven index.html con 200 si no existe un archivo.
        if (!html.trim() || /<!doctype|<html[\s>]|<script[\s>]/i.test(html)) throw new Error('Plantilla inválida');
        await mount(mod, html, root);
      })().catch(error => { pending.delete(mod.id); throw error; });
      pending.set(mod.id, promise);
    }
    return pending.get(mod.id);
  };
}

export function createViews(Alpine, modules) {
  const controllers = new Map(), attempts = new Map();
  const host = document.getElementById('views');
  async function init(m) {
    // Una importación fallida puede quedar en la caché de módulos del navegador.
    const n = attempts.get(m.id) || 0;
    const code = await import('./modules/' + m.id + '.js' + (n ? '?retry=' + n : ''));
    if (m.id === 'notifications') Alpine.data('notifyAgency', code.notifyAgency);
    if (!m.component) throw new Error('Falta el controlador de ' + m.label);
    Alpine.data(m.dataName || m.id, m.component);
    const root = document.createElement('div');
    root.dataset.controller = m.id;
    root.setAttribute('x-data', m.dataName || m.id);
    // Mantener estable el mapa de $refs desde los primeros avisos de sesión.
    const anchor = document.createElement('template');
    anchor.setAttribute('x-ref', 'anchor');
    root.append(anchor);
    Alpine.mutateDom(() => {
      host.append(root);
      try { Alpine.initTree(root); }
      catch (e) { Alpine.destroyTree(root); root.remove(); throw e; }
    });
    return root;
  }
  function controller(m) {
    if (!controllers.has(m.id)) controllers.set(m.id, init(m).catch(err => {
      controllers.delete(m.id);
      attempts.set(m.id, (attempts.get(m.id) || 0) + 1);
      throw err;
    }));
    return controllers.get(m.id);
  }
  const mount = viewLoader(async (m, html, root) => {
    if (m.id === 'agency') await controller(modules.find(mod => mod.id === 'notifications'));
    const template = document.createElement('template');
    template.innerHTML = html;
    if (!template.content.firstElementChild) throw new Error('Plantilla vacía');
    Alpine.mutateDom(() => {
      for (const el of root.children) Alpine.destroyTree(el);
      root.replaceChildren(template.content);
      try {
        for (const el of root.children) Alpine.initTree(el);
        root.dataset.module = m.id;
      } catch (e) {
        for (const el of root.children) Alpine.destroyTree(el);
        root.replaceChildren();
        throw e;
      }
    });
  }, undefined, controller);
  return {
    async load(m) {
      await mount(m);
      await Alpine.nextTick();
    },
    // La búsqueda y las insignias necesitan datos, pero nunca descargan las plantillas.
    warm(list, onReady) {
      for (const m of list) controller(m).then(onReady, () => { /* La ruta permite reintentar. */ });
    },
  };
}
