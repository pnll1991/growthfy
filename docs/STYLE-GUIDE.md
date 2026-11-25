# Guía de estilo de Growthfy

Un solo lugar para las decisiones de formato, lenguaje y componentes. Nace de la auditoría UX de noviembre 2026: lo que antes cada módulo resolvía a su manera ahora se resuelve una vez.
Las reglas marcadas con 🧪 las verifica un test: `tests/style.test.mjs` (glosario y cifras) y `tests/visual.test.mjs` (la vara visual de §10). Los dos corren con `npm test`.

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
- **KPI strip:** tarjetas; si filtran, son `button` con `aria-pressed` y se ven como botones (embudo de `#filter` en la esquina; el chevron queda para la tarjeta que lleva a otra pantalla); si no hacen nada, se ven estáticas.
- **Toolbar de filtros:** búsqueda a la izquierda, filtros como **chips con popover** (no `<select>` nativos), segmentado de estado, contador de resultados a la derecha («7 de 8 clientes»). Un solo estado vacío por filtro, con «Limpiar filtros».
- **Pestañas:** semibold; la elegida en tinta con subrayado `--brand`; contadores en un círculo con borde fino (`.cl-tab-n`, `.tab-count`, números del menú).
- **Panel lateral (drawer):** encabezado (etiqueta chica + título), cuerpo, pie fijo. Pie: acciones secundarias/destructivas a la izquierda, **«Cancelar» + primario a la derecha** (ese orden). Todo según «Formularios y paneles» de `docs/MODULES.md`.
- **Solo lectura:** vista de documento (etiqueta/valor), badge «Solo lectura» con candado junto al título, un único «Cerrar». Nunca un formulario deshabilitado ni un aviso rojo.
- **Estados vacíos:** tres tipos distintos — *nunca hubo datos* (explica y ofrece crear), *el filtro no encontró* («Limpiar filtros»), *sin permiso* (qué falta y a quién pedirlo). Nunca el mismo texto para los tres.
- **Avisos en línea (`.alert`):** una sola implementación con cuatro severidades por `data-variant`: sin variante = info (azul), `warning` = atención (ámbar), `success` = bien (verde), `destructive` = error (rojo, con `role="alert"`). Estructura fija `svg.i + section > p` (el texto va en un `<p>`, nunca suelto: `section` es una grilla). Los enlaces son `button.link-btn` y toman el tono de la severidad. Prohibido crear variantes por módulo (`.xx-warn`, `.xx-ok`).
- **Toasts:** éxito (verde), error (rojo, más permanente), info (azul): se distinguen a simple vista.
- **Confirmaciones:** destructivas piden escribir el nombre; reversibles (archivar) piden confirmar y ofrecen deshacer.
- **Selectores de proyecto/cliente:** siempre «Cliente · Proyecto».
- **Íconos: una acción, un ícono** (sprite `ui/icons.svg`, sin `id` repetidos):

| Acción o significado | Ícono | No usar |
|---|---|---|
| Importar desde una planilla | `#import` | `#arrow-in` (queda para «dinero que entra») |
| Aprobar / aprobado | `#check` | `#thumbs-up` |
| Ganado · Perdido (oportunidades), Aceptadas | `#circle-check` · `#circle-x` | `#thumbs-up`, `#handshake` (ilegible a 14 px), «x» suelta |
| Filtros (el botón que abre el panel) | `#filter` | para un filtro puntual: su propio ícono (Tipo = `#tag`) |
| Mostrar contraseña | `#eye` | |
| Ver la demo | `#compass` | `#eye` |
| Cliente · Interno (proyectos) | `#building` · `#home` | el mismo para los dos |
| Entidades fiscales que emiten (Facturación) | `#landmark` | `#building` (es el de Cliente) |
| Información | `#info` | |
| Ordenar (chip de orden de Proyectos, encabezados ordenables de CRM y Contenidos) | `#sort` | `#filter` |
| Paso hecho (stepper) | `<svg class="i xs"><use href="#check">` | «✓» como texto |

## 5. Accesibilidad mínima
Campos con `<label>`; botones de ícono con `aria-label`; errores con `aria-invalid` y `aria-describedby`; foco visible (`--ring`); diálogos con `aria-labelledby`; un `h1` por pantalla; los gráficos tienen tabla o texto equivalente.

## 6. Componentes compartidos (tanda 4)
- `.empty-state[data-kind="never|filter|denied"]`: variante de estado vacío (nunca hubo datos · el filtro no encontró · sin permiso). Se combina con `.compact` / `.bare`.
- `.page-actions`: acciones del page-head, siempre a la derecha (la primaria al final). El último hijo de `.page-head` ya se alinea a la derecha solo.
- `.cl-tabs.page-tabs[role=tablist]` con `button[role=tab][aria-selected]` y `<span class="tab-count">`: las pestañas de una pantalla (Equipo, Configuración, Consola). El segmentado queda para filtros.
- Toasts: `app.toast('success' | 'error' | 'info', título, detalle)`. Cada categoría tiene color de borde e ícono propios; el error dura 10 s y usa `role="alert"`.
- Menú de la barra lateral: `BADGE_META` en `js/shell.js` decide qué módulos llevan número y qué cuenta (`data-tone="mine|alert|info"`, con `title`). Los inventarios no llevan número.
- `[role=menuitemradio][aria-checked=true]` muestra un check y fondo suave (tema y persona de la demo).
- `utilPace(pct)`, `UTIL_BANDS`, `UTIL_TEXT` y `UTIL_LEGEND` (`js/core.js`): el semáforo de utilización de Equipo e Inicio (verde 60–100 % «En rango», naranja < 60 % «Baja», rojo > 100 % «Sobrecarga»). La barra va con su `.state` (ícono + palabra).
- `.state[data-tone="ok|warn|over|info"]` (`ui/patterns.css`, `ui/portal.css`): estado con ícono y palabra junto a una barra, celda o KPI. Una cifra va en color solo si lleva ícono y texto; lo pendiente es `warning`, lo vencido o excedido `danger`.
- `figParts(texto)` (`js/core.js`): parte una cifra de KPI en moneda, número y unidad para achicar «US$» y «/mes» (`.cur`, `.unit`).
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
- **Inicio:** en escritorio el orden es franja «Mi semana» (`.home-week`, para quien ve las finanzas) → KPIs → «Para hoy» → proyectos mensuales a todo el ancho (una línea por proyecto) → gráficos (MRR a lo ancho; margen y utilización en dos columnas parejas). «Para hoy» son tarjetas de lista (`.home-card`: título de tarjeta (`--title-card-size` / `--title-card-weight` / `--title-card-track`) con contador, filas de borde a borde): «Necesitan atención» a la izquierda a todo el alto, «Mis tareas» y «Cobranzas vencidas» apiladas a la derecha. En el teléfono «Mis tareas» (con las horas de la semana) va primero.
- **Tipografía e íconos:** fuente **Inter** (la de shadcn/ui, con eje óptico) con `cv05` (l con cola) y `cv11` (a de un piso) para que no se confundan l / I / 1; Geist Mono para lo monoespaciado. Íconos **Lucide** (`ui/icons.svg`) con trazo **1,75**, más fino y prolijo que el 2 por defecto.

## 8. Terminación visual (noviembre 2026)
Vive en las capas compartidas de `ui/` (§11); los tokens están en `ui/tokens.css`. Sigue siendo Basecoat: solo se ajustan tokens, superficies y tipografía. Grises, radios y sombras siguen a Untitled UI (github.com/untitleduico/react, MIT): se tomaron sus tokens, no sus componentes React ni su violeta de marca.
- **Lienzo y tarjetas:** la app va sobre `--canvas` (blanco; **negro puro, OLED,** en oscuro) y las superficies (`.card`, `.viz-panel`, `.kpi`, `.list-wrap`, `.stats`, `.proj`…) se separan con borde fino (`--border`) y `--shadow-card` (sombra xs); en oscuro van en gris casi negro. Radio de 12 px en tarjetas (`--card-radius`) y de 8 px en botones, campos y chips. La barra lateral y la superior tienen el color del lienzo y llevan borde (`--border`).
- **Marca monocroma:** `--primary` y `--brand` son tinta (casi negro, texto blanco) en claro y blanco con texto negro en oscuro: la acción principal, los links, el foco y lo elegido no llevan color. El botón principal lleva borde interior, un hilo de luz y el filo inferior (`--skeu`). El color queda para los estados (verde, ámbar, rojo, azul de info y transferencias, violeta de «Pagado por cuenta del cliente» y «En revisión») y para los gráficos.
- **Botones secundarios:** `data-variant="outline"` y `"secondary"` son blancos con borde (`--border-strong`), sombra xs y el filo inferior. Los chips de filtro, igual; el filtro activo se marca en gris (`--brand-tint`, `--brand-edge`, `--brand-text`). Todos los botones van en semibold.
- **Bordes de campo:** siguen en `--input` (≥ 3:1, V21), más oscuros que los de Untitled UI.
- **Rótulos en mayúsculas espaciadas:** grupos del menú y `.section-title`. El nombre de la agencia en el menú también. La cabecera de las tablas (`.tbl thead th`) **no**: va en 12 px semibold sobre `--subtle`, sin mayúsculas.
- **Pestañas:** semibold; la elegida en violeta (`--brand-text`) con subrayado `--brand`; contadores en un círculo con borde fino (`.cl-tab-n`, `.tab-count`, números del menú).
- **Segmentado:** riel gris muy claro (`--subtle`) con borde y la opción elegida en blanco, levantada.
- **Badges:** píldoras. Las de tono (`.ok`, `.warn`, `.danger`, `.info`, `.accent`) con fondo suave y borde del mismo tono.
- **Gráficos:** la serie principal (`--viz-c1`: MRR, ingresos, expansión) va en naranja (`--chart-accent`, #d97757) en claro y en oscuro; la segunda serie (`--viz-c2`: costo) en azul. Positivo / negativo siguen en azul / rojo para no confundir el naranja con el rojo.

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

## 10. Vara visual (lo que miran los jueces)
Cada criterio pasa o no pasa, y quien revisa cita el número (V1…V25) en vez de opinar. Un defecto que no viola ningún criterio ni otra regla de esta guía es, como mucho, «bajo».
La guía manda sobre la opinión de quien revisa: lo que acá está decidido no es un defecto (por ejemplo, horas en decimal en resúmenes y KPIs y `h:mm` en tablas, y decimal en toda la grilla de Capacidad, §2).
🧪 = lo vigila `tests/visual.test.mjs`; «🧪 en parte» = el test cubre el caso típico y el resto se mira en la captura (1280 y 390 px, claro y oscuro). Las excepciones están en el test, cada una con su motivo.

**Tipografía y escala**
- **V1** 🧪 El h1 de pantalla es más grande que cualquier cifra de KPI (`--h1-size` > `--kpi-size`, también en el teléfono), y `.stat-value`, `.kpi-value`, `.rp-kpi-value` y `.bo-kpi-value` usan solo `var(--kpi-size)` (salvo la 2.ª cifra de un par, ver V9).
- **V2** 🧪 Los títulos de tarjeta (`.viz-head h2`, `.ag-card > header h2`, `.imp-h`, `.bo-h`, `.pt-*-title`, `.home-card-head h2`) usan `--title-card-size` / `--title-card-weight`; ninguna regla les pone otro tamaño ni peso.
- **V3** 🧪 Todo rótulo en mayúsculas usa `--eyebrow-size` y `--eyebrow-track`: no hay otro tamaño ni otro tracking (las hojas para imprimir tienen su tipografía de papel).
- **V4** 🧪 La monoespaciada solo aparece en código: claves y tokens, URLs y hosts, hex, hashtags, número fiscal y CAE, logs de la Consola de desarrollo. Cifras, montos, horas y contadores usan `.tnum`.
- **V5** 🧪 Ningún `font-weight` pide un peso que la fuente no carga (Inter 400–700, Geist Mono 400 y 500): no hay negritas sintéticas.
- **V6** 🧪 El subtítulo del page-head (`.page-head p`) tiene `max-width` ≤ 80ch y `text-wrap: pretty`.

**KPIs**
- **V7** En una fila de KPIs las cifras comparten línea base y los pies la misma línea inferior (±2 px), también en el 2×2 del teléfono.
- **V8** 🧪 en parte. Un pie de KPI es una línea de contexto: sin `<br>`, sin abreviaturas («Exp.», «Contr.», «pond.») y sin repetir el rótulo.
- **V9** La unidad («h», «%», «/mes», moneda) va más chica y en gris que la cifra (`.unit`, `.cur`); la 2.ª línea de un par (`.money-pair`, «única vez») va en 13 px/500 gris. Ninguna cifra se corta con «…».

**Controles y layout**
- **V10** 🧪 Todo control de la toolbar y del page-head (buscador, selects, chips, segmentado, botones chicos y de ícono) mide `var(--control-h)` (32 px). En pantallas táctiles crece a 40 px.
- **V11** Las acciones del page-head arrancan a la altura del h1, a la derecha; en el teléfono ocupan todo el ancho, la primaria al final, nada cortado.
- **V12** 🧪 Nada se desplaza de costado sin pista: toda tira con `scrollbar-width: none` se funde en el borde (`mask-image` con `.has-more`, que pone `js/scroll-fade.js`).
- **V13** Ningún dato clave (persona, cifra, monto, título de pieza o proyecto) se recorta con «…» a 1280 ni a 390 px; el placeholder del buscador se lee entero.
- **V14** 🧪 en parte. Los contadores en 0 no se muestran en pestañas, cabeceras ni menú; en un segmentado de filtros van todos o ninguno (el 0 con `data-zero`, sin pastilla). Un ícono de riesgo con valor 0 pasa a neutro. En las columnas de un tablero el 0 sí se muestra.
- **V15** 🧪 La pista de atajos se oculta entera: todo `<kbd>` del page-head está en un botón o dentro de `.kbd-hint`.

**Tablas**
- **V16** 🧪 `.tbl td` va con `vertical-align: top`, y los `th` de `tbody`/`tfoot` no llevan el fondo ni las versalitas de la cabecera.
- **V17** 🧪 en parte. Una celda sin dato muestra «—» en gris (`.nil`): ningún `x-text` ni `placeholder` usa «·» o «–» como vacío.
- **V18** 🧪 en parte. Ningún renglón empieza con «·» ni lo deja solo: el separador va pegado al dato anterior con espacio duro (`"\00a0· "` en CSS) y nunca dentro de un span `.mono`.
- **V19** En cada fila, el dato que responde a la pantalla (saldo, total, título) pesa más que el contexto (`.key`, `.ctx`), y un total pesa al menos como sus partes (`.agg`).

**Color, estado y contraste**
- **V20** 🧪 Texto e íconos de estado sobre fondo suave usan el par `--X-soft` / `--X-on-soft` (danger, warning, success, info, accent-2): nada de `color-mix(…)` propio ni de `currentColor` para esos fondos.
- **V21** 🧪 Contraste de tokens, en claro y en oscuro: `--X-on-soft` sobre `--X-soft` (compuesto sobre `--card`) ≥ 4,5:1; `--muted-foreground` sobre `--card` y sobre `--muted` ≥ 4,5:1; `--primary-foreground` sobre `--primary` ≥ 4,5:1; `--input` contra `--card` ≥ 3:1; el relleno de las barras (`--pace-ok/warn/over`) sobre `--burn-track` ≥ 3:1.
- **V22** 🧪 en parte. Un estado nunca va solo por color: toda `.burn`, `.cap-bar`, `.pace-dot` y `.pt-bar` lleva en la misma fila un `.state`, un `.pace-text` o la palabra del estado.
- **V23** 🧪 Íconos: ninguno mide menos de 12 px; un aviso info (`.alert` sin `data-variant`) no usa el triángulo `#alert`; cada acción usa su ícono de la tabla de §4 («Importar» = `#import`).
- **V24** 🧪 Avisos con la estructura `svg.i + section > p`: ningún texto, `<strong>` ni `<span>` suelto como hijo de `.alert > section`, y nunca `x-text` en la `section`.
- **V25** 🧪 en parte. Una sola acción primaria rellena visible por pantalla en el page-head y su toolbar; las demás van en `outline` o `ghost` (dos primarias solo si se excluyen con `x-show`).
- **V26** 🧪 La cifra de un KPI (`.stat-value`, `.kpi-value`, `.rp-kpi-value`, `.bo-kpi-value`) va en el color del texto. Solo pasa a rojo (`.danger` / `.neg`) cuando la cifra misma es un problema para atender (vencidas, en riesgo, sobreasignadas, churn, margen negativo), y entonces el ícono del rótulo la acompaña (regla compartida en `patterns.css`). Nunca va en verde ni en naranja: lo bueno («cobrado», «ganado») y los avisos van en el pie.
- **V27** 🧪 En el teléfono (≤ 40rem) hay una barra de accesos fija abajo (`.app-tabbar`): Inicio, Tareas, Horas y Clientes —o las siguientes que la persona pueda abrir— y «Más», que abre el menú entero (por eso ahí no está el botón del menú en la barra superior). Lo que va fijo o pegado al borde inferior (la barra de guardado, el «¿Terminada?» de Tareas) suma `var(--tabbar-h)` a su `bottom`; el token vale 0 donde no hay barra.
- **V28** 🧪 El subtítulo de una pantalla la resume en un renglón: qué hay y, si hace falta, qué se puede hacer («Facturas de fees y gastos, cobros y saldos por cliente.»). Hasta 80 caracteres por variante; con las acciones al lado, a 1024 px quedan ~300 px. La explicación larga va en el estado vacío o en la ayuda, no acá. La pista de atajos (`.kbd-hint`) no cuenta: se oculta debajo de 75rem.

## 11. Estructura del CSS
El CSS se carga siempre en este orden, después de Basecoat:

| Archivo | Qué va |
|---|---|
| `ui/tokens.css` | Colores, escala, radios y sombras, en claro y oscuro |
| `ui/base.css` | Elementos HTML, utilidades y escalas |
| `ui/components.css` | Botones, campos, badges, avisos, tablas, tonos e íconos |
| `ui/shell.css` | Login, menú, barra superior, página, paleta y campana |
| `ui/patterns.css` | KPI, filtros, tablero, lista, Gantt y gráficos |
| `ui/states.css` | Vacío, carga y sin permiso |
| `ui/responsive.css` | Móvil, tablet y táctil de lo compartido |
| `ui/modules/*.css`, `ui/admin.css` | Solo lo propio de cada pantalla |
| `ui/motion.css` | Movimiento, siempre al final |

- Tres superficies: `--surface-sunken` (menú y columnas), `--canvas` (fondo de la pantalla) y `--card` (tarjetas).
- Densidad: los controles de las barras y el menú miden `--control-h` (32 px; 40 px en pantallas táctiles). Los filtros en reposo van sin borde ni relleno.
- Color de cliente: sale de `hue(id)`, sin datos nuevos, y siempre acompaña al nombre.
- Un módulo no cambia la forma ni el tamaño de un componente compartido (botón, chip, badge, campo, select, avatar, segmentado, tabla, diálogo): nada de `height`, `padding`, `font-size`, `font-weight`, `line-height`, `gap`, radios ni grosor de borde en un selector cuyo sujeto sea el componente. Sí puede ubicarlo (ancho, márgenes, orden, grilla, posición) y darle color u opacidad según el contexto. Si hace falta otro tamaño, se usa o se crea una variante en `components.css` o `patterns.css`:
  - Badges: `.badge.sm` (tarjetas y listas densas) y `.badge.xs` (títulos de tabla, comentarios).
  - Campos: `.input.sm` / `.select.sm` (32 px), `.input.xs` (28 px).
  - Botones: `data-size` de Basecoat; `sm` e `icon-sm` ya siguen `--control-h`.
  - Chips: `.chip-btn.xs` para opciones rápidas dentro de un formulario.
  - Avatares: `.av.xxs` (chips), `.av.xs`, `.av.lg`.
  - Piezas de campo: `.field-icon` (ícono adelante), `.input-unit` (unidad flotante a la derecha; `.wide` para códigos de moneda), `.input-addon` (prefijo o sufijo pegado, `.suffix`).
  - Un segmentado `[role="radiogroup"]` dentro de `.field` ya es una fila (Basecoat lo ponía en columna).
- Medidas con nombre 🧪: todo tamaño de letra que está en la escala se escribe con su token, `--fs-3xs` … `--fs-3xl` (10 · 11 · 12 · 13 · 14 · 15 · 16 · 18 · 20 px, en `tokens.css`). Las cifras y los títulos grandes tienen el suyo (`--kpi-size`, `--h1-size`, `--figure-card-size`). Los radios tampoco se calculan a mano: `--radius-sm` (6 px), `--radius-md` (8 px, botones y campos), `--card-radius` (12 px, tarjetas y paneles), `--radius-xl` (14 px) y `--radius-pill`. Fuera de la escala quedan solo los tamaños relativos (`em`), los de exhibición (comprobantes impresos, título del editor de Estrategia, h1 de las páginas legales), el texto de los gráficos SVG y la letra del avatar mínimo; la prueba falla con cualquier otro tamaño fijo fuera de la escala (el portal y los títulos de 17 px ya pasaron al escalón más cercano).
- Espaciado con nombre 🧪: `gap`, `padding` y `margin` usan `--space-N`, donde N son los píxeles: 2 · 4 · 6 · 8 · 10 · 12 · 14 · 16 · 20 · 24 · 32 · 40 · 48 (`tokens.css`). Lo que queda fuera de la escala es un ajuste óptico puntual (1 px, 5 px, 0,6rem en el portal) o un valor negativo para compensar un relleno; la prueba falla si un valor de la escala se escribe en rem.
- `!important` solo para ganarle a todo 🧪: ocultar (`[x-cloak]`, `.hide-sm`, `.hide-md`), el modo de impresión, «reducir movimiento», el cambio de tema, el cursor mientras se arrastra y los 16 px de los campos táctiles (con menos, iOS hace zoom). Basecoat va en `@layer`, así que cualquier regla nuestra ya le gana; contra otra regla nuestra se gana con un selector más específico (`.btn.crm-wa`, `.badge.tm-flag[data-variant]`), acotando con `@media` la regla que pelea (las ubicaciones de escritorio de Inicio) o con una variable que la regla base lee (`--drawer-w` para el ancho de un panel lateral, `--h-c` para el color de la salud de una agencia).
- KPI: las dos formas, `.stat` (celda de una franja `.stats`) y `.kpi` (tarjeta de Inicio), comparten una sola anatomía en `patterns.css`: tamaño, peso, color y aire del rótulo, la cifra y el pie. Cada forma agrega solo lo suyo (borde de celda o de tarjeta, el «?», el enlace). Ningún otro archivo le vuelve a declarar fuente, tamaño, peso ni interletrado a `.stat-label`, `.kpi-value` y demás 🧪.
- Al mover una regla entre capas, revisá que no compita con otra de igual especificidad: el orden de carga decide cuál gana. Si una regla tiene que quedar en una capa posterior para ganar, dejá un comentario que diga contra cuál (por ejemplo, `.tnum` en patterns.css).
