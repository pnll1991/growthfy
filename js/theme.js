// Tema antes de pintar del portal y el backoffice (archivo externo: la CSP no permite scripts en línea).
// Respeta el tema elegido en la app (clave «theme» del mismo origen) y, si no hay, sigue al sistema y cambia en vivo.
(function () {
  var pref = 'system';
  try { pref = localStorage.getItem('theme') || 'system'; } catch (e) { /* sin almacenamiento: sistema */ }
  var mq = window.matchMedia && matchMedia('(prefers-color-scheme: dark)');
  var apply = function () {
    var dark = pref === 'dark' || (pref === 'system' && !!(mq && mq.matches));
    document.documentElement.classList.toggle('dark', dark);
    // Controles nativos (calendario, barras de desplazamiento) en el mismo tema que la página.
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = dark ? 'dark' : 'light';
  };
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
})();
