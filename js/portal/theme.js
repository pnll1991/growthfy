// Tema del portal antes de pintar (archivo externo: la CSP no permite scripts en línea). Sigue al sistema y cambia en vivo.
(function () {
  var mq = window.matchMedia && matchMedia('(prefers-color-scheme: dark)');
  var apply = function () { document.documentElement.classList.toggle('dark', !!(mq && mq.matches)); };
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
})();
