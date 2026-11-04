// Tema de la pantalla de autorización antes de pintar (archivo externo: la CSP no permite scripts en línea).
// Respeta el tema elegido en la app (clave «theme» del mismo origen) y, si no hay, sigue al sistema.
(function () {
  var pref = 'system';
  try { pref = localStorage.getItem('theme') || 'system'; } catch (e) { /* sin almacenamiento: sistema */ }
  var mq = window.matchMedia && matchMedia('(prefers-color-scheme: dark)');
  var apply = function () { document.documentElement.classList.toggle('dark', pref === 'dark' || (pref === 'system' && !!(mq && mq.matches))); };
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
})();
