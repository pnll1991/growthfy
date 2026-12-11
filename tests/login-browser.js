// PAGE=/ CHROME=/usr/bin/chromium node tests/browser-check.mjs '' "$(cat tests/login-browser.js)"
(() => {
  const resources = performance.getEntriesByType('resource');
  const state = {
    view: Alpine.store('app').view,
    firstContentfulPaintMs: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime),
    elements: document.querySelectorAll('*').length,
    templates: resources.filter(r => r.name.includes('/views/')).length,
    controllers: resources.filter(r => r.name.includes('/js/modules/')).length,
  };
  if (!document.querySelector(".auth-box h1")?.getClientRects().length || state.view !== 'login' || state.templates || state.controllers) throw new Error(JSON.stringify(state));
  return state;
})()
