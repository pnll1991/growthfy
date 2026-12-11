# Cómo se escribe un módulo de Growthfy

Growthfy usa módulos registrados, vistas HTML y un modo demo: Basecoat 1.1.0 + Alpine 3.17.5 por CDN, sin build,
Supabase con RLS y un modo demo (`?demo`) que funciona sin backend. Antes de escribir un módulo leé:

- `docs/DATA-MODEL.md`: tablas, columnas, enums, RPC, métricas y alertas. **Es el contrato**: usá exactamente esos nombres.
- `js/core.js` (helpers, `LABELS`, `register`, `instanceOf`), `js/rbac.js` (permisos), `js/shell.js` (store `app`).
- `js/data/agency.js`: todos los cálculos (consumo, rollover, ingreso, margen, MRR, utilización, facturas, CUIT). **No reimplementes cálculos**: usá estas funciones. Si falta una, escribila en tu módulo como función pura y avisá en tu reporte.
- `js/demo/db.js` y `js/demo/seed.js`: la base en memoria de la demo y sus datos.
- Un módulo ya hecho como referencia de estilo (p. ej. `js/modules/projects.js` + `views/projects.html`, `tasks.js`, `team.js`, `reports.js`).

## Archivos de un módulo

| archivo | qué va |
|---|---|
| `js/routes.js` | catálogo de rutas, permisos, orden, etiquetas, insignias y nombre de Alpine si difiere del id |
| `js/modules/<id>.js` | `realApi`, `demoApi`, el componente de Alpine y `register({...})` |
| `views/<id>.html` | la vista (se monta dentro de `<div data-module="<id>" x-data="<id>">`) |
| `ui/modules/<archivo>.css` | estilos propios (ya enlazado en `index.html`; ver la lista) |
| `tests/<id>.test.mjs` | tests de funciones puras del módulo (opcional, recomendado) |

Hojas de estilo ya enlazadas: `import.css`, `connections.css`, `home.css`, `clients.css`, `projects.css`, `tasks.css`, `time.css`, `billing.css` (facturación + gastos), `team.css` (equipo + configuración), `crm.css` (oportunidades), `proposals.css`, `content.css`, `capacity.css`, `reports.css`, `strategy.css`. El portal público (`portal.html`) usa `ui/portal.css`.

**Cada módulo se queda en sus archivos.** No edites `index.html`, `js/core.js`, `js/shell.js`, `js/main.js`, `js/rbac.js`, `js/alerts.js`, `js/data/*`, `js/demo/*`, las capas compartidas de `ui/` (`tokens`, `base`, `components`, `shell`, `patterns`, `states`, `responsive`),
`ui/icons.svg` ni `docs/*`: los comparten todos. Si necesitás un cambio ahí (un ícono, un dato de demo, una columna),
no lo cambies dentro del módulo: proponelo como un cambio aparte, con el diff exacto, para que lo revise quien mantiene esos archivos.
Mientras tanto, resolvelo dentro de tu módulo (por ejemplo, datos extra de demo creados en tu `demoApi`).

## Patrón

```js
import { app, emitChange, cfg, demo, db, check, helpers, register, instanceOf, PERM } from '../core.js';
import { demoDb, table, requirePerm, delay, clone, fail, uid, demoMeId, demoToday } from '../demo/db.js';
import * as A from '../data/agency.js';

const realApi = { async list(tid) { return check(await db.from('client').select('*').eq('tenant_id', tid).order('name')); }, /* … */ };
const demoApi = { async list() { await delay(); return table('client').list(); }, /* misma interfaz y mismos errores */ };
const api = () => (demo ? demoApi : realApi);

function clientsPage() {
  return {
    ...helpers, loaded: false, loading: false,
    init() {
      const maybeLoad = () => { if (app().view === 'app' && app().page === 'clients' && !this.loaded) this.load(); };
      this.$watch('$store.app.page', maybeLoad); this.$watch('$store.app.view', maybeLoad);
      window.addEventListener('gf:context', () => { this.loaded = false; maybeLoad(); });      // cambió la sesión o la persona de la demo
      window.addEventListener('gf:data-changed', e => { /* recargar si te afecta: e.detail.table */ });
      window.addEventListener('gf:key', e => this.onKey(e.detail));                          // atajos (solo si app().page es el tuyo)
      window.addEventListener('gf:refresh', e => { if (e.detail?.page === 'clients' && this.loaded) this.load(true); });   // refresco automático (ver abajo)
      maybeLoad();
    },
    // …
  };
}
register({ id: 'clients', component: clientsPage,
  search: q => instanceOf('clients')?.search(q) || [], commands: () => instanceOf('clients')?.commands() || [] });
```

- Declarar `id`, `path`, `label`, `icon`, `group`, `order` y `permission` en `js/routes.js`. Para un id reservado como `import`, usar también `dataName: 'importPage'`. El id identifica los archivos `js/modules/<id>.js` y `views/<id>.html`.
- `js/views.js` puede iniciar un controlador para contadores o búsquedas antes de montar su HTML. Durante `init` los elementos de `$refs` pueden faltar. Para un panel sin navegación, usar `await app().readyView(id, true)`.
- `realApi` habla con Supabase (tablas y RPC de `DATA-MODEL.md`; filtrá siempre por `tenant_id = app().tenant.id`). Las personas se leen de
  `db.from(app().memberTable)`: la vista `member_public` (sin costos) o `member` si la persona ve tarifas (`app().canSeeRates`).
- `demoApi` tiene **la misma interfaz** y aplica las **mismas reglas y mensajes** que la base (permisos con `requirePerm`, validaciones con `fail('…')`).
  Las operaciones de varios pasos (emitir factura, registrar cobro) se hacen enteras o no se hacen.
- Después de escribir, avisá: `emitChange('client', 'clients')` (tabla y id de tu módulo; emite `gf:data-changed`, recalcula las alertas y refresca otros módulos).
- Utilidades compartidas, antes de escribir la tuya: dinero en campos `A.toCents` / `A.centsToInput` y fechas en `js/data/agency.js`; `esc`, `toCsv`/`csvCell`
  (neutraliza fórmulas), `waLink`, `telHref`, `cap` y `textOrNull` en `js/data/text.js`; `tid()`, `pick`, `pickCols`, `isDenied`, `functionError` (Edge Functions),
  `downloadFile`, `shortcutBlocked` (atajos de una tecla), `tabFromKey` y los helpers `time(ts)`/`when(ts)` en `core.js`; arrastre con `dragCard`/`trackPointer` (`js/drag.js`);
  Alpine con `loadAlpine()` (`js/alpine.js`);
  `minutesAgo` y `vfail` para la demo en `js/demo/db.js`; «falta la migración» con `this.missingFeature(e, migración)` o `isMissing(e)` (`js/data/errors.js`).
- Respuestas viejas: si una carga puede pisarse con otra (cambiar de cliente rápido), usá un contador de generación y descartá las respuestas viejas.
- Fechas de negocio con `app().today` (zona horaria de la agencia). Nunca `new Date().toISOString().slice(0,10)`.
- Dinero: en la base y en memoria **centavos enteros** + moneda. Para mostrar: `fmtCents(c, cur)` / `fmtCentsShort(c, cur)`. Para leer un input: `A.toCents(v)`.
  Nunca sumes montos de monedas distintas: convertí con `A.convert(...)` y las cotizaciones de `fx_rate` (si falta una, mostralo: «falta el tipo de cambio de …»).
- Horas: **minutos enteros**. Para mostrar `fmtHours(min)` («12:30») o `hoursText(min)` («12,5 h»); para leer `A.parseDuration('1:30')`.
- Textos de enums: `lbl('clientStatus', c.status)` (ver `LABELS` en `core.js`).
- Permisos (solo para mostrar u ocultar; la base valida de nuevo): `app().has('clientes:manage')`.
- El cliente interno (`client.is_internal`) no aparece en listas de clientes ni en métricas de ingresos; sus proyectos sí aparecen al cargar horas.

## Comunicación entre módulos

Para abrir otra pantalla usá `if (await app().go(id)) instanceOf(id)?.metodo(...)`. La promesa espera a que se monte la vista y devuelve `false` si se cancela la navegación, falla la descarga o ya cambió la pantalla. Cada método del módulo sigue siendo responsable de esperar sus datos. Métodos públicos que **cada módulo tiene que exponer**:

| módulo | métodos |
|---|---|
| clients | `openClient(id, { tab })` (`tab`: pestaña con la que abre, p. ej. `'estrategia'`), `openCreate()` |
| projects | `openProject(id)`, `openCreate({ client_id })` |
| tasks | `openTask(id)`, `openCreate({ project_id })`, `filterBy({ client_id, project_id })` |
| time | `openLog({ project_id, task_id })` (abre el formulario de carga con eso elegido), `startTimer({ project_id, task_id })`, `openTeam(range)` (Horas → Equipo con `'week_todate' \| 'month_todate' \| 'last30'`), `openTimesheet(id)` (abre la semana de una fila de `timesheet`), `quickLog({ member_id, project_id, task_id, minutes, date, note })` (carga una entrada con las reglas de siempre; lanza el error de la base) |
| invoices | `openInvoice(id)`, `openCreate({ client_id, project_id, period })` |
| expenses | `openCreate({ client_id, project_id })` |
| team | `openMember(id)` |
| crm | `openDeal(id)`, `openCreate({ client_id })` |
| proposals | `openProposal(id)`, `openCreate({ deal_id, client_id })` |
| content | `openItem(id)`, `openCreate({ client_id, publish_on })`, `filterBy({ client_id })` |
| capacity | `focusMember(member_id)` |
| reports | `openKpis({ client_id })` |
| strategy | `openStrategy(client_id, { from })` (`from: 'clients'` = «volver» lleva a la ficha del cliente); además exporta la función pura `brandGuide(strategy)` (resumen para la «Guía de marca» de Contenidos) |
| connections | `openConnection(id)`, `openCreate()` |
| import | `openImport(kind)` con `kind` ∈ `clients`, `projects`, `time`, `invoices` (abre el paso 1 con ese tipo). Desde una vista también: `$dispatch('gf:import', { kind: 'clients' })` |

Links públicos para el cliente: `js/data/share.js` → `shareUrl(token)` arma `<origen>/portal.html#t=<token>` (usalo siempre, no armes la URL a mano).

Las alertas (`js/alerts.js`) usan `openProject`, `openClient`, `openInvoice`, `openTask`, `openDeal`, `openProposal`, `openItem`, `focusMember` y `openTimesheet`.

## Menú lateral

- Un módulo con `menu: false` no aparece en el menú lateral pero sigue en ⌘K («Ir a …», sus `search` y `commands`) y por URL. Con `parent: '<id>'` el menú marca ese otro ítem mientras está abierto (`app().navActive`).
  Así vive **Estrategia**: es la pestaña «Estrategia» de la ficha del cliente (resumen y guía de marca); el editor completo sigue en `#/estrategia/<client_id>` y `openStrategy(client_id)` (portal, Contenidos y enlaces viejos).
  La lista de todas las estrategias se abre desde ⌘K («Ir a Estrategia», «Abrir estrategia de…») o desde la pestaña de la ficha.
- `hidden: true` es otra cosa: el módulo no se ve en ningún lado (ni en Configuración → módulos), como «Conectar con IA».
- «Reportar un error» está en el menú de la persona (abajo a la izquierda), no en el pie del menú lateral.

## Refresco automático (`gf:refresh`)

Las pantallas no tienen botón «Actualizar» en el page-head (los «Reintentar» de un error se quedan). El shell (`js/shell.js` → `startAutoRefresh`) dispara
`window` → `gf:refresh` con `{ page, reason }` para el módulo activo:

- `reason: 'back'`: al volver a la pestaña o a la ventana después de 60 s o más (`visibilitychange` / `focus`, `REFRESH_AWAY_MS`);
- `reason: 'interval'`: cada 3 minutos mientras la pestaña está visible (`REFRESH_EVERY_MS`).

No se dispara si hay un `<dialog>` abierto (panel, confirmación, ⌘K), si la pantalla tiene cambios sin guardar (`registerPageGuard`) o si el foco está en un campo de edición
dentro de la vista (la búsqueda no cuenta): queda pendiente y sale apenas se pueda (se revisa cada 15 s). Cada módulo lo atiende con **su carga silenciosa de siempre**
(`load(true)`, `refresh(true)`…, la misma que usa para `gf:data-changed`): no muestra esqueletos si ya hay datos, no toca filtros, pestañas ni scroll, y descarta respuestas viejas con su contador.
Las alertas de la campana se recalculan solas cada minuto y además con `reason: 'back'`.

## Utilización (una sola definición, un lugar para el detalle)

- **Utilización real** = horas cargadas ÷ capacidad, con `A.utilization` (en producción `agency_metrics`, la misma definición). El detalle por persona está en **Horas → Equipo** (`openTeam(range)`).
  Inicio («Utilización facturable» y «Utilización del equipo», últimos 30 días en el mes en curso) y Reportes enlazan ahí con `app().openUtilization(range)` y el mismo período (`last30`). Equipo muestra la columna de los últimos 30 días.
- **Capacidad** muestra lo **planificado** ÷ capacidad (no es utilización: lo dice en el KPI) y enlaza a Horas → Equipo para ver lo cargado; Horas → Equipo enlaza a Capacidad para ver lo planificado.
- **Reportes → Equipo** muestra «Facturable de lo cargado» (facturables ÷ horas cargadas) y la realización: otra cosa, rotulada así, con enlace a la utilización.

## Sin horas (`app().hoursOn`)

Horas es un módulo opcional. `app().hoursOn` (en vistas `$store.app.hoursOn`; en un componente conviene un getter `get hoursOn() { return app().hoursOn; }`) dice si la agencia carga horas.
Con `hoursOn === false` un módulo **no muestra nada que dependa de horas cargadas**: consumo y rollover, utilización, realización, sobreservicio, tarifa efectiva, costo y tarifa por hora, estimaciones, cronómetro ni accesos a Horas. No alcanza con esconder el enlace a la pantalla.

- El proyecto se mide por **entregables**: `A.deliverableProgress(project, period, deliverables, logs, { today })` con las filas de `project_deliverable` y `deliverable_log` (docs/DATA-MODEL.md → «Entregables»). Textos de ritmo: «Atrasado / Al día / Completo»; sin entregables, «Sin entregables definidos». Referencia: `js/modules/projects.js` (`showDl`, `dlTone`) y su pestaña «Entregables».
- Leé esas tablas tolerando que no existan (migración sin aplicar) o que falte `proyectos:view`: listas vacías.
- Los valores guardados que solo sirven con horas (horas incluidas, rollover, umbrales de consumo) se ocultan pero no se borran: al volver a encender Horas reaparecen.
- `openImport('time')` y los métodos públicos de `time` se ignoran con el módulo apagado.

## Campana de alertas

`js/alerts.js` agrupa las alertas por cliente con `js/data/alert-groups.js` (funciones puras: de qué cliente es cada alerta por su entidad; si no tiene cliente, por la empresa de la oportunidad o por la entidad).
El índice de clientes se arma con lecturas mínimas de `project`, `invoice`, `task`, `deal`, `proposal`, `content_item` y `client` solo de los ids que faltan (en la demo, de la base en memoria). Las reglas y sus textos no cambian (`js/data/alerts.js` / `current_alerts`).
Inicio muestra los mismos grupos (`$store.alerts.groups`) y al tocar uno de varias alertas abre la campana con ese grupo desplegado (`openGroup`).

## UI (las clases están en las capas compartidas de `ui/`, ver `docs/STYLE-GUIDE.md` §11)

- Página: `<section class="page" x-show="$store.app.page === '<id>'">` → `.page-head` (h1 + `p.muted.small` + acciones) → `.toolbar` (`.search-field`, `.segmented`, filtros) → contenido.
- Métricas: `.stat` / franjas de KPI (`.kpi-*`), estados vacíos `.empty-state` (con ícono, `strong` y una pista de qué hacer), carga con `.skeleton`.
- Crear/editar: `<dialog class="drawer" data-side="right">` con `article > header / section.drawer-body / footer`. Confirmaciones destructivas: `.alert-dialog`.
- Botones Basecoat 1.1.0: `class="btn" data-variant="outline|ghost|destructive|secondary" data-size="sm|xs|icon-sm|icon-xs"`; badges `class="badge" data-variant="outline|secondary|destructive"`.
- Errores: `<div class="alert" data-variant="destructive" role="alert"><svg class="i"><use href="/ui/icons.svg#alert"/></svg><section>…</section></div>`. Avisos en línea: `.alert` con `data-variant="warning|success|destructive"` (sin variante = info), ver STYLE-GUIDE §4. Avisos efímeros: `app().toast('success'|'error'|'info', título, detalle)`.
- Íconos: `<svg class="i"><use href="/ui/icons.svg#nombre"/></svg>`. Los disponibles están en `ui/icons.svg` (`grep -o 'symbol id="[^"]*"' ui/icons.svg`).
- Consumo de horas: `<div class="burn pace-warn"><span :style="'width:' + pct + '%'"></span><i :style="'left:' + elapsed + '%'"></i></div>` y `.pace-dot`/`.pace-text` con `pace-ok|warn|over`.
- Montos: `<span class="money">`; positivos/negativos `.pos`/`.neg`.
- Gráficos: `js/charts.js` (`curve`, `columns`, `hbars`, `stack100`, `heatmap`, `lanes`), SVG propio, sin librerías (ver su uso en `js/modules/home.js` y `js/modules/reports.js`).
  `hbars` acepta `clip: [min, max]` para que un valor extremo no aplaste a los demás (la barra llega al borde con una marca de corte y el rótulo muestra el valor real; lo usa «Margen por cliente» con ±100 %).
- Móvil primero: tiene que verse bien a 375 px (tablas → tarjetas). Atajos de teclado con `<kbd>` (`/` busca, `c` crea).
- Textos en español rioplatense (voseo: «Creá», «Elegí»), cortos y concretos. Los errores dicen qué pasó y qué hacer.

## Cómo probar

1. `node --check js/modules/<id>.js` y `npm test` (tests puros + smoke del servidor).
2. En navegador real (Chrome headless, levanta su propio servidor en un puerto libre; **usá puertos libres, no fijos**):
   ```sh
   node tests/browser-check.mjs '#/clientes'                                  # texto visible + errores de consola
   node tests/browser-check.mjs '#/clientes' 'Alpine.$data(document.querySelector("[data-module=clients]")).clients.length'   # evalúa una expresión
   node tests/browser-check.mjs '#/clientes' --shot /tmp/clientes.png         # captura de pantalla
   WIDTH=375 node tests/browser-check.mjs '#/clientes' --shot /tmp/clientes-m.png
   ```
   Para probar con otra persona de la demo: `Alpine.store('app').switchPersona('m3')` en la expresión (m1 dueña, m2 account, m3 especialista, m6 finanzas).
   Para interactuar: la expresión puede hacer clicks y esperar: `(async () => { document.querySelector('…').click(); await new Promise(r => setTimeout(r, 400)); return …; })()`.
3. No dejes servidores ni Chrome corriendo (`browser-check` los cierra solo).

## Reglas

- Sin dependencias nuevas, sin build, sin frameworks.
- Nada de secretos en el repo. El registro de accesos (`client_access`) guarda referencias de cuentas, **nunca contraseñas**.


## Formularios y paneles (patrón único, desde la auditoría UX de noviembre 2026)

Todos los paneles (`<dialog class="drawer">` y diálogos con formulario) siguen **la misma receta**. El modelo es Estrategia.

1. **Errores en el campo, no solo al pie.** Cada campo con error lleva `data-invalid="true"` en su `.field` y `aria-invalid="true"` en el control, más un `<p class="field-error" id="…" role="alert">` debajo con el texto (qué pasó y qué hacer). Guardar con errores:
   marca todos los campos, **lleva la vista al primero y le da el foco** (`focusFirstError(this.$el)` de `js/core.js`, después de `$nextTick`), y muestra un resumen en el pie. Nada de un único `.alert` al final de un panel largo.
2. **Pie del panel** (`footer`): a la izquierda las acciones secundarias/destructivas (Archivar, Eliminar), a la derecha **«Cancelar» + botón primario** en ese orden. El primario dice «Guardar» (editar) o «Crear <cosa>» (alta). Si no se puede guardar, **el botón no se deshabilita en silencio**:
   queda al lado un `<span class="form-summary muted">` que dice por qué («Falta el nombre», «Sin cambios»). Un error de guardado va en `<div class="form-summary" role="alert">` en el mismo pie, con un botón «Ver» que llama a `focusFirstError`.
3. **Cambios sin guardar.** Cada panel con formulario llama a `guardDialog(dialog, () => this.dirty)` al abrirse. Esc, clic en el fondo, «Cancelar», ✕ y «Cerrar» usan `await closeGuarded(dialog)`: si hay cambios, pregunta «¿Descartar los cambios?». El shell hace lo mismo antes de cambiar de pantalla.
4. **Navegar desde un panel.** `app().go()` ahora es asíncrono y cierra los paneles abiertos (preguntando si hay cambios). Los botones que van a otro módulo escriben `if (await app().go('x')) instanceOf('x')?.openAlgo(...)`.
   Nunca descartes un borrador en silencio: si el panel tiene cambios y el botón navega, el usuario confirma o se queda.
5. **Solo lectura = vista de documento**, no un formulario deshabilitado: texto plano (valores con su etiqueta), badge «Solo lectura» con ícono de candado **junto al título**, y sin botones de guardar. Pie: un único «Cerrar».
   Si la persona edita una parte y otra no (Proyectos con `proyectos:edit`: lo operativo sí, la plata no), el candado dice qué queda bloqueado
   («Edición sin montos» / «Montos: solo lectura»), el formulario trae solo lo editable y lo demás va como texto debajo.
6. **Errores de guardado en la red/base** (lo que no es validación de un campo): toast de error **y** resumen en el pie. Nunca solo uno de los dos.
7. **Pestañas de un panel:** siempre el mismo componente (subrayadas, `role="tablist"`, con contador cuando sirve); si no entran en una fila, se pasan a un menú «Más».

## Números del mes en curso y definiciones que se muestran

- **Mes en curso:** todo KPI o gráfico que incluya el mes actual lo marca («en curso», con un patrón rayado o un rótulo) y **no** lo compara de igual a igual con meses cerrados. El margen del mes en curso es **«a la fecha»**: `A.profitabilityToDate` prorratea el ingreso fijo por la fracción de mes transcurrida (ver DATA-MODEL → «Mes en curso»).
- **Mensual y puntual no se suman** (pipeline, propuestas, oportunidades): siempre dos cifras («US$ 1.500/mes + US$ 900 por única vez»). `A.pipelineStats` ya las devuelve separadas.
- **Cuentas «a fin de mes»:** Por cobrar y Vencido de un mes pasado se calculan a la fecha de cierre de ese mes (`as_of`), no a hoy.
- **Capacidad:** las personas con la invitación pendiente (`auth_user_id` null) no cuentan (`A.capacityMembers`, `A.isPendingMember`).
- Mismo número, misma definición, en todas las pantallas: si una métrica aparece en dos lugares, usan la misma función de `js/data/agency.js` y el mismo período, y el período está escrito en pantalla.
