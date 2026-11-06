# Guía de estilo de Growthfy

Un solo lugar para las decisiones de formato, lenguaje y componentes. Nace de la auditoría UX de noviembre 2026: lo que antes cada módulo resolvía a su manera ahora se resuelve una vez.
Las reglas marcadas con 🧪 las verifica `tests/style.test.mjs` (corre con `npm test`).

## 1. Lenguaje

Español rioplatense, voseo, corto y concreto. Los errores dicen qué pasó y qué hacer. En pantallas de escritorio no se usa «tocá» (es «hacé clic» o «elegí»).

### Glosario (una sola palabra por cosa)
| Usar | No usar | Notas |
|---|---|---|
| **Mensual** / **proyecto mensual** | Retainer 🧪 | El tipo de proyecto con fee recurrente. Puntual = el otro tipo. |
| **Sin asignar** 🧪 | Sin responsable | Tareas, contenidos, oportunidades. |
| **Pagado por cuenta del cliente** | Pass-through 🧪 | Pauta u otro gasto que se paga en nombre del cliente y no cuenta como costo ni ingreso. |
| **Configuración** | Agencia (como nombre de pantalla) | La ruta es `#/agencia` pero la pantalla se llama Configuración en menú, título, pestañas y avisos. |
| **Consola de desarrollo** | Consola dev | |
| **Imprimir / PDF** | «PDF» o «Imprimir» sueltos | Un solo botón con ese texto. |
| **Cancelar** (cierra sin guardar) · **Cerrar** (solo lectura) | «Cancelar proyecto» como cierre | Si la acción destructiva se llama distinto («Cancelar proyecto»), el botón de cierre dice **Cerrar**. |
| **Guardar** (edición) · **Crear <cosa>** (alta) | «Aceptar», «OK» | |
| **Archivar** → siempre confirma | | Archivar no borra: la confirmación lo dice y ofrece «Restaurar». |
| **Va bien · Consume rápido · Se pasó** | A ritmo · Atención · Excedido | Ritmo de consumo de horas (`PACE_TEXT` en `core.js`). |
| **Crítica · Aviso · Info** | Atención, Warning | Severidad de alertas, en la campana, Inicio y portal (`SEV_LABELS`). |
| **a la fecha** | «del mes» para el mes en curso | El mes en curso se rotula así en KPIs y gráficos. |
| **única vez** | Puntual (en importes) | «US$ 1.500/mes + US$ 900 única vez». Para el tipo de proyecto se sigue diciendo Puntual. |

Prohibido en cualquier texto visible 🧪: `pass-through`, `retainer(s)`, `sin responsable`. (Los identificadores del código —`kind: 'retainer'`, `pass_through`, clases CSS— no cuentan: el test mira solo lo que se muestra.)

## 2. Formatos

### Horas
- **Tablas y planillas:** `h:mm` («38:45»). **KPIs, barras y resúmenes:** decimal con coma y unidad («12,5 h»). **Nunca mezclar los dos dentro de la misma tarjeta o fila.**
- **Capacidad (planificación):** excepción deliberada: decimal con coma y «h» en **toda** la grilla («28,5 h»), porque se planifica en horas y no se registran minutos.
- **Cronómetro:** `h:mm:ss` («0:42:01») para que no se confunda con una duración.
- Helpers: `fmtHours(min)` (`h:mm`), `hoursText(min)` («12,5 h»).

### Dinero
- **Siempre con símbolo de moneda:** «$» (ARS) y «US$» (USD), «€»; nunca el código ISO pegado al número («1.467 ARS»). El código solo en una columna o etiqueta de «Moneda».
- **Resúmenes, KPIs, tarjetas, gráficos:** sin decimales (`fmtCentsShort`). **Documentos, movimientos, facturas, cobros, gastos:** con 2 decimales (`fmtCents`).
- **Convertidos a la moneda de reporte:** con «≈» delante y, cuando no es obvio, la moneda original al lado. Nunca sumar monedas distintas sin avisar.
- **Mensual y única vez** se muestran siempre como dos cifras.
- Números en tablas: alineados a la derecha, `tabular-nums`.

### Fechas y porcentajes
- «2 nov» (año actual), «2 nov 2025» (otro año), «noviembre 2026» (mes completo). Nunca ISO (`2026-11`) ni formato de EE. UU.
- Porcentajes «39,4 %» (coma y espacio fino antes del %). Días: «15 días», «1 día».
- Rangos de semana: «2 – 8 nov».

## 3. Color y estado

Un estado nunca se distingue solo por color: lleva ícono o texto.

| Significado | Token | Dónde |
|---|---|---|
| Bien / dentro de lo previsto | `--pace-ok` / `--success` (verde) | «Va bien», cobrado, aprobado |
| Atención / vence pronto | `--pace-warn` / `--warning` (ámbar) | «Consume rápido», por vencer |
| Excedido / vencido / error | `--pace-over` / `--destructive` (rojo) | «Se pasó», vencida, error |
| Información | azul `--transfer` | avisos neutros |
| Terminado / publicado | gris (atenuado, tachado cuando corresponde) | |
| Completo (capacidad) | azul, **nunca naranja** | el naranja significa atención en todo el sistema |

Contraste mínimo 4,5:1 en tema claro y oscuro; objetivos táctiles/clic ≥ 32 px en escritorio.

## 4. Componentes (una sola implementación de cada uno)

- **Page-head:** título + subtítulo a la izquierda, **acciones a la derecha** (primaria al final), estable con cualquier ancho ≥ 1024 px y con o sin cronómetro. Una sola fila de acciones.
- **KPI strip:** tarjetas; si filtran, son `button` con `aria-pressed` y se ven como botones; si no filtran, se ven estáticas.
- **Toolbar de filtros:** búsqueda a la izquierda, filtros como **chips con popover** (no `<select>` nativos), segmentado de estado, contador de resultados a la derecha («7 de 8 clientes»). Un solo estado vacío por filtro, con «Limpiar filtros».
- **Pestañas:** subrayadas (`.cl-tabs`, `role="tablist"`), con contador cuando sirve. Un segmentado es un filtro, no una navegación.
- **Panel lateral (drawer):** encabezado (etiqueta chica + título), cuerpo, pie fijo. Pie: acciones secundarias/destructivas a la izquierda, **«Cancelar» + primario a la derecha** (ese orden). Todo según «Formularios y paneles» de `docs/MODULES.md`.
- **Solo lectura:** vista de documento (etiqueta/valor), badge «Solo lectura» con candado junto al título, un único «Cerrar». Nunca un formulario deshabilitado ni un aviso rojo.
- **Estados vacíos:** tres tipos distintos — *nunca hubo datos* (explica y ofrece crear), *el filtro no encontró* («Limpiar filtros»), *sin permiso* (qué falta y a quién pedirlo). Nunca el mismo texto para los tres.
- **Avisos en línea (`.alert`):** una sola implementación con cuatro severidades por `data-variant`: sin variante = info (azul), `warning` = atención (ámbar), `success` = bien (verde), `destructive` = error (rojo, con `role="alert"`). Estructura fija `svg.i + section > p` (el texto va en un `<p>`, nunca suelto: `section` es una grilla). Los enlaces son `button.link-btn` y toman el tono de la severidad. Prohibido crear variantes por módulo (`.xx-warn`, `.xx-ok`).
- **Toasts:** éxito (verde), error (rojo, más permanente), info (azul): se distinguen a simple vista.
- **Confirmaciones:** destructivas piden escribir el nombre; reversibles (archivar) piden confirmar y ofrecen deshacer.
- **Selectores de proyecto/cliente:** siempre «Cliente · Proyecto».

## 5. Accesibilidad mínima
Campos con `<label>`; botones de ícono con `aria-label`; errores con `aria-invalid` y `aria-describedby`; foco visible (`--ring`); diálogos con `aria-labelledby`; un `h1` por pantalla; los gráficos tienen tabla o texto equivalente.

## 6. Componentes compartidos (tanda 4)
- `.empty-state[data-kind="never|filter|denied"]`: variante de estado vacío (nunca hubo datos · el filtro no encontró · sin permiso). Se combina con `.compact` / `.bare`.
- `.page-actions`: acciones del page-head, siempre a la derecha (la primaria al final). El último hijo de `.page-head` ya se alinea a la derecha solo.
- `.cl-tabs.page-tabs[role=tablist]` con `button[role=tab][aria-selected]` y `<span class="tab-count">`: las pestañas de una pantalla (Equipo, Configuración, Consola). El segmentado queda para filtros.
- Toasts: `app.toast('success' | 'error' | 'info', título, detalle)`. Cada categoría tiene color de borde e ícono propios; el error dura 10 s y usa `role="alert"`.
- Menú de la barra lateral: `BADGE_META` en `js/shell.js` decide qué módulos llevan número y qué cuenta (`data-tone="mine|alert|info"`, con `title`). Los inventarios no llevan número.
- `[role=menuitemradio][aria-checked=true]` muestra un check y fondo suave (tema y persona de la demo).
- `utilPace(pct)`, `UTIL_BANDS` y `UTIL_LEGEND` (`js/core.js`): el semáforo de utilización de Equipo e Inicio (verde 60–100 %, naranja < 60 %, rojo > 100 %).
- `.pw-field` + `.pw-toggle`: campo de contraseña con «mostrar». `.tnum`: números tabulares sin pasar a monoespaciada.
- **Primeros pasos** (Inicio): `setupSteps(counts, can, { sample, hasImport })` en `js/modules/home.js` arma la guía de una agencia nueva (cliente → proyecto → equipo → horas → factura), solo con los pasos que la persona puede hacer. Se oculta sola al completarse o con «Ocultar esta guía», que se guarda **en la persona** (`set_ui_pref('home.setup_hidden', true)`: vale en cualquier dispositivo; si la base no lo tiene, en el navegador).
  Dos pasos **opcionales** (badge «Opcional», no cuentan para el progreso): «Probá con datos de ejemplo» (con `agencia:manage`) y «Importá tus datos desde una planilla» (solo si el registro de módulos tiene `import` y todavía no hay clientes; abre `openImport('clients')`). Los datos de ejemplo no cuentan como pasos hechos.
- **Datos de ejemplo:** mientras haya, Inicio muestra el aviso info «Estás viendo datos de ejemplo · Borrarlos» y los clientes llevan el badge `secondary` «Ejemplo». Si el borrado encuentra cosas reales colgando, el diálogo lo explica y el botón pasa a «Borrar el resto y quedarme con eso».
- **Alta:** las preguntas del perfil (servicios con `.chip-btn` + ✓, tamaño con `.segmented`) son opcionales y dicen «Opcional»; nunca frenan el alta.
- **Guardar es idempotente:** todo `save`/`saveDraft` empieza con `if (this.busy) return` para que un segundo clic o un Ctrl+Enter mantenido no duplique el registro.
- **Acciones del page-head en móvil:** pasan a otra línea (nunca se cortan) y los atajos de teclado (`kbd`) no se muestran donde no hay teclado.

## 7. Ajustes de interfaz (noviembre 2026)
- **Campana:** las alertas se agrupan por cliente (o por la entidad si no tiene cliente) en un grupo plegable con la más grave sin leer arriba. **El número rojo cuenta solo las críticas sin leer**; si hay otras sin leer, la campana lleva un punto neutro (`.bell-dot`) y el panel dice «N sin leer» en gris (`.notif-n`). Cada grupo ofrece «Marcar leídas», «Posponer un día» y «Silenciar <categoría>» (solo las no críticas: las críticas se ven siempre). Inicio muestra los mismos grupos.
- **Sin botón «Actualizar»:** las pantallas se refrescan solas al volver a la pestaña y cada pocos minutos (`gf:refresh`, ver `docs/MODULES.md`). Los «Reintentar» de un error se quedan.
- **Menú:** Estrategia vive en la ficha del cliente (pestaña «Estrategia»; módulo con `menu: false`). «Reportar un error» está en el menú de la persona.
- **Gráficos con un valor extremo:** escala recortada (`hbars` con `clip`), barra con marca de corte y el valor real en el rótulo, más una nota que lo explica debajo del gráfico.
- **Inicio:** en escritorio el orden es franja «Mi semana» (`.home-week`, para quien ve las finanzas) → KPIs → «Para hoy» → proyectos mensuales a todo el ancho (una línea por proyecto) → gráficos (MRR a lo ancho; margen y utilización en dos columnas parejas). «Para hoy» son tarjetas de lista (`.home-card`: cabecera en mayúsculas con contador, filas de borde a borde): «Necesitan atención» a la izquierda a todo el alto, «Mis tareas» y «Cobranzas vencidas» apiladas a la derecha. En el teléfono «Mis tareas» (con las horas de la semana) va primero.
- **Tipografía e íconos:** fuente **Inter** (la de shadcn/ui, con eje óptico) con `cv05` (l con cola) y `cv11` (a de un piso) para que no se confundan l / I / 1; Geist Mono para lo monoespaciado. Íconos **Lucide** (`ui/icons.svg`) con trazo **1,75**, más fino y prolijo que el 2 por defecto.

## 8. Terminación visual (noviembre 2026)
Vive en `ui/refine.css`, que se carga **después** del CSS de cada módulo; los tokens nuevos están en `ui/theme.css`. Sigue siendo Basecoat: solo se ajustan tokens, superficies y tipografía.
- **Lienzo y tarjetas:** la app va sobre `--canvas` (gris muy claro; casi negro en oscuro) y las superficies (`.card`, `.viz-panel`, `.kpi`, `.list-wrap`, `.stats`, `.proj`…) en blanco, con borde fino (`--border`) y `--shadow-card`. Paneles, diálogos y menús siguen en `--background`. La barra lateral y la superior tienen el color del lienzo y no llevan borde.
- **Azul de acción:** `--primary` y `--brand` son azules (texto blanco ≥ 4,5:1). El botón principal lleva un brillo arriba y un borde apenas más oscuro. El verde queda para el logo, el dinero y «Va bien».
- **Botones secundarios:** `data-variant="outline"` y `"secondary"` son grises (`--secondary`), sin borde ni sombra. Los chips de filtro, igual; el filtro activo toma un tinte azul.
- **Rótulos en mayúsculas espaciadas:** grupos del menú, `.section-title` y la cabecera de las tablas (`.tbl thead th`, nunca los encabezados de fila). El nombre de la agencia en el menú también.
- **Pestañas:** subrayado en tinta (`--foreground`), no en color; contadores en un círculo con borde fino (`.cl-tab-n`, `.tab-count`, números del menú).
- **Segmentado:** riel gris y la opción elegida en blanco, levantada.
- **Badges:** píldoras. Las de tono (`.ok`, `.warn`, `.danger`, `.info`, `.accent`) sin borde y con fondo suave.

## 9. Movimiento (noviembre 2026)
Vive en `ui/motion.css` (se carga último en la app, el backoffice, el portal y la pantalla de OAuth) y `js/motion.js`. El movimiento confirma, orienta o da continuidad; nunca decora.
- **Tokens:** `--ease-out` (entradas y respuestas), `--ease-spring` (rebote mínimo: insignias, interruptores, íconos de avisos), `--dur-1` 120 ms (hover, color), `--dur-2` 180 ms (presionar, popovers), `--dur-3` 260 ms (pantallas, diálogos). Nada pasa de 400 ms salvo la entrada de un gráfico.
- **Solo se animan** opacity, translate, scale, rotate, colores y sombras. Las entradas usan `animation-fill-mode: backwards` para no dejar un transform puesto (rompería los `fixed`/`sticky` de adentro).
- **Regla de oro: se anima lo que llega o cambia, nunca lo que solo se vuelve a mostrar.** Las animaciones CSS se reinician cada vez que `x-show` muestra una sección; por eso en CSS solo va la entrada de la pantalla, y todo el contenido lo anima `js/motion.js` con Web Animations (`element.animate`), que corren una vez.
- **Cambio de sección:** la pantalla entera aparece con un solo fundido de 200 ms (sube 4 px), sin cascada. Al volver a una sección ya cargada no se repite nada más: un ítem que ya se mostró y vuelve en el primer 1,5 s (la vista vació y rellenó su lista al recargar) no entra otra vez.
- **Contenido que llega:** lo que inserta un `x-for`/`x-if` entra en cascada de 28 ms (las filas de tabla solo con fundido); vuelve a pasar al filtrar y al mover una tarjeta de columna. Un bloque que `x-show` muestra dentro de una pantalla abierta (pestaña, lista que terminó de cargar, estado vacío) sube y aparece; las barras de progreso que llegan crecen desde cero. Sin cascada en menús, segmentados, `select`, diálogos ni paneles.
- **Esqueletos:** aparecen con 150 ms de demora (si los datos llegan rápido no hay parpadeo) y brillan en vez de parpadear.
- **Cifras** (`.stat-value`, `.kpi-value`, `.rp-kpi-value`, `.bo-kpi-value`, contadores de columnas y pestañas, valores escritos en los gráficos): cuentan hasta su valor en 700 ms cuando llegan y cuando cambian (de la anterior a la nueva), con el formato de la vista. No se animan horas con «:» ni fracciones. Dígitos de ancho fijo.
- **Gráficos** (`js/charts.js`, `enterChart`): solo con datos nuevos (`dataChanged`: primer dibujo, otro período u otro filtro; no al redibujar por ancho). Grilla y ejes se funden; las barras crecen desde la base en cascada (`bar()` marca cada una con su origen); las líneas se dibujan; los puntos y los recuadros aparecen al final. Al señalar una categoría o fila, las demás se apagan al 40 %.
- **Botones:** se hunden al 97 % al presionar (90 % los de ícono). Los íconos anticipan la acción al pasar el mouse: la flecha avanza, el «+» y la «×» giran, «Actualizar» da media vuelta, descargar baja.
- **Ocupado:** un botón deshabilitado cuyo texto termina en «…» («Guardando…») recibe `aria-busy="true"` (`js/motion.js`, sin tocar las vistas) y muestra un indicador giratorio.
- **Superficies con acción** (proyectos, tareas, KPIs que llevan a otra pantalla) se levantan 1 px al pasar el mouse. Avatares apilados: el señalado se adelanta 2 px. Completar: la marca salta apenas y el título se apaga con fundido.
- **Campos:** el borde y el anillo de foco se encienden con fundido; un campo con `aria-invalid="true"` se sacude una vez.
- **Capas:** diálogos que escalan desde 95 % con fondo apenas desenfocado; paneles laterales en 340 ms con el contenido entrando 80 ms después; popovers que nacen desde el lado del botón; tooltips con 250 ms de demora; avisos que suben con un leve resorte.
- **Tema:** el cambio claro/oscuro es un fundido cruzado (View Transitions, si el navegador las tiene).
- **Reducir movimiento:** con la preferencia del sistema todo pasa a instantáneo y no hay animaciones en bucle.
