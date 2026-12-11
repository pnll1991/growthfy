# Growthfy · Auditoría de producto y arquitectura

## Integración y resolución de los siete riesgos

El 11 de diciembre de 2026 se incorporaron por avance directo `fe7b51d` (protecciones de base, funciones y CI), `325af09` (README en inglés) y `d7c3222` (capturas). La rama local `main` quedó en la misma revisión que `origin/main`. Se conservaron el trabajo en curso, la validación de operaciones permitidas y la migración de borradores. Las correcciones que siguen están en el árbol de trabajo local. No se desplegó en producción.

| Riesgo | Comportamiento verificado | Evidencia |
|---|---|---|
| 1. Duplicados en Meta | La función reserva el envío antes de salir a la red. Una repetición recupera el comprobante y la pieza, o repara la escritura local. Dos solicitudes simultáneas generaron un solo carrusel y una sola campaña en pausa. La pérdida de respuesta bloqueó el reenvío. | [Envío](../supabase/functions/meta-publish/dispatch.js) y [prueba con PostgreSQL](../supabase/tests/local/meta-publish-e2e.mjs) |
| 2. Indicadores por cuenta | Meta Ads, Google Ads, GA4 y Search Console guardan cada cuenta externa una vez por mes y agencia. USD 100 y USD 200 suman USD 300, incluso al repetir o invertir las sincronizaciones. Se respetan las cargas manuales. Ante monedas incompatibles se omiten los importes y se conservan los conteos. | [Contrato SQL](../supabase/tests/70_account_kpis.test.sql) y [adaptadores](../tests/account-kpis.test.mjs) |
| 3. Margen entre pantallas | El costo se convierte y redondea por registro en su fecha. Los ingresos mensuales se reconocen al cierre y se muestra el corte a la fecha. Se identifica cada cotización faltante. En el caso de demo con un único proyecto, Inicio, Clientes, Proyectos y Reportes dieron 44.124 centavos de margen. | [Cálculo](../supabase/migrations/20261224001200_daily_profitability.sql) y [recorrido](../tests/profitability-browser.js) |
| 4. Ediciones durante la generación | Cada lámina tiene id y versión. Se guarda el texto antes de reservar la imagen y se adjunta únicamente el archivo de la última solicitud. Una respuesta tardía conserva las ediciones y respeta el nuevo orden de las láminas. | [Reglas de edición](../supabase/tests/72_creative_images.test.sql) y [prueba de dos generaciones](../supabase/tests/local/creative-image-e2e.mjs) |
| 5. Pedir cambios | La base comprueba la versión de la revisión, mueve la tarea y guarda las instrucciones en una transacción. Si falla el comentario, la tarea sigue en revisión. La pantalla conserva el texto, muestra el error en Revisión y devuelve el foco. | [Transacción](../supabase/tests/73_task_review.test.sql) y [editor](../tests/queries.test.mjs) |
| 6. Agentes | Equipo mantiene la administración real. Bots se reserva para la demo. El panel atribuye la actividad al agente asignado solo si existe la ejecución. La base impide que un agente apruebe o termine una tarea, aun con permisos de gestión. Dos agencias probaron aislamiento, entrega, devolución, segunda entrega, aprobación humana y revocación. | [40 verificaciones del ciclo completo](../supabase/tests/74_agent_lifecycle.test.sql) y [alcance del prototipo](BOTS.md) |
| 7. Carga inicial | La sesión inicia con el catálogo de rutas. Cada plantilla se carga al abrirla. La búsqueda y los contadores pueden preparar controladores con sesión. Se verificaron 18 pantallas de demo, comandos, paneles, un enlace directo con carga lenta y la recuperación de Contenidos tras un error HTTP 503 sin impedir abrir Clientes. | [Carga](../js/views.js), [recuperación](../tests/views-browser.js) y [navegación](../tests/routes-browser.js) |

**Medición local en Chromium.** Sin sesión, el acceso pasó de 21 plantillas y 6.841 elementos a cero plantillas, cero controladores de pantalla y 458 elementos. La primera pintura con contenido llegó a los 784 ms a 375 px. En la demo, Inicio pidió una plantilla. La primera acción desde la paleta hasta abrir Crear tarea tardó 811 ms a 1280 px con la plantilla de Tareas aún sin descargar. Son muestras individuales de perfiles nuevos sobre el servidor local. El tiempo de la acción se mide desde la apertura de la paleta, una vez cargado Inicio.

**Resultado local.** Pasaron 585 pruebas de Node y 7 comprobaciones de servidor. PostgreSQL completó 5.281 verificaciones en 146 ejecuciones de suites, con sesiones concurrentes, reversión y reaplicación. Pasaron además 19 controles MCP, 11 de webhooks, 4 escenarios de publicación y 3 de generación de imagen. Los dos últimos grupos ejecutan las funciones de la aplicación con PostgreSQL local y proveedores simulados. Ambos se incorporaron a [CI](../.github/workflows/ci.yml). Se generaron los paquetes normal y demo con configuración de prueba.

## Despliegue y recuperación

1. **Antes del cambio** guardar una copia de la base, revisar envíos previos sin comprobante y detener temporalmente las publicaciones, generaciones y sincronizaciones. Dejar que terminen las operaciones activas. La función anterior de Meta puede publicar sin reservar.
2. **Base de datos** aplicar las [migraciones pendientes](../supabase/migrations/) en orden, incluida `20261224000800_security_hardening` si falta. Siguen `20261224000900_invoice_draft`, `20261224001000_meta_publish`, `20261224001100_account_kpis`, `20261224001200_daily_profitability`, `20261224001300_creative_images` y `20261224001400_task_review`.
3. **Funciones y cliente** desplegar `meta-publish` con `dispatch.js`, `connections`, `connections-hook` y `creative-studio`. Si se parte de la versión anterior a `fe7b51d`, incluir también `fx-sync`, `invite-member`, `notify` y `webhook-dispatch` con su configuración. Publicar juntos los archivos de la aplicación, recargar las sesiones abiertas y comprobar acceso, permisos y lectura del historial antes de reanudar las operaciones.
4. **Datos anteriores** sincronizar manualmente cada conexión asignada. La primera actualización de cada mes espera observaciones de todas las cuentas. La sincronización manual cubre el mes actual y los doce anteriores, la diaria cubre el actual y los dos anteriores. Los totales más antiguos quedan como estaban hasta reconstruirlos con datos de origen. Los importes manuales mantienen prioridad.
5. **Envíos inciertos** revisar la cuenta de destino en Meta. En el historial, confirmar el identificador externo si existe. Si no aparece, esperar al menos tres minutos desde la reserva y confirmar la ausencia solo con evidencia suficiente. Si queda duda, mantener el bloqueo. Una caída de red no permite asegurar qué hizo el proveedor. La migración no deshace publicaciones previas.
6. **Si hay que volver atrás** detener operaciones, conciliar las pendientes y respaldar el historial y las observaciones por cuenta antes de retirar el cliente y las funciones nuevas. Aplicar las [reversiones](../supabase/rollback/) necesarias en orden inverso. Se pierde el detalle por cuenta y la información de deduplicación al retirar esas migraciones. Mantener la publicación detenida hasta verificar los comprobantes externos.

## Cómo repetir las pruebas

Desde la raíz, con Node 22.15 o posterior, Chromium y las dependencias de `supabase/tests/local` instaladas, ejecutar los siguientes controles locales.

```sh
set -e
npm test
node supabase/tests/local/run.mjs
for suite in mcp webhook meta-publish creative-image
do
  node "supabase/tests/local/$suite-e2e.mjs"
done
export CHROME=/usr/bin/chromium WAIT=6000
WIDTH=375 PAGE=/ node tests/browser-check.mjs '' "$(cat tests/login-browser.js)"
WIDTH=375 node tests/browser-check.mjs '#/inicio' "$(cat tests/views-browser.js)"
WIDTH=1280 node tests/browser-check.mjs '#/inicio' "$(cat tests/routes-browser.js)"
WIDTH=375 node tests/browser-check.mjs '#/clientes' "$(cat tests/profitability-browser.js)"
WIDTH=375 node tests/browser-check.mjs '#/contenidos' "$(cat tests/meta-publish-browser.js)"
WIDTH=375 node tests/browser-check.mjs '#/facturacion' "$(cat tests/invoice-browser.js)"
```


## Auditoría original

11 de diciembre de 2026 · Diagnóstico de `aadc7b4`, los cambios de Bots en curso y la referencia local `origin/main` en `d7c3222`, previo a la integración descrita arriba.

**Decisión recomendada.** Organizar Growthfy alrededor del cierre mensual de cada cliente. La agencia tiene que poder explicar qué vendió, qué entregó, cuánto le costó, qué facturó y cuánto falta cobrar. Hoy es posible tener una pantalla con datos razonables y otra con una respuesta incompatible. La prioridad es hacer verificable esa cadena antes de ampliar las acciones autónomas.

El código permite reproducir defectos, pero no atribuir intención ni autoría a un proveedor. La revisión abarcó recorridos de alto impacto, sus adaptadores y la base local. No incluyó tráfico de producción, entrevistas, homologación fiscal ni publicaciones reales. Los ejemplos son casos construidos para verificar el código. No estiman frecuencia ni pérdidas de agencias reales.

## Qué cambiaría para una agencia

Supongamos un contrato de 12 publicaciones mensuales. Al aprobarse la pieza 13, dirección necesita decidir si la absorbe, cobra un adicional o la lleva al mes siguiente. La aplicación debería mostrar la pieza, su aprobación, el compromiso original y quién puede tomar esa decisión. El dueño necesita comprobar el origen del saldo antes de preparar la factura. Un reintento de sincronización nunca debería generar una segunda entrega.

- **Primera sesión.** Crear cliente y acuerdo, elegir una medida de entrega, registrar la primera evidencia y ver el próximo paso disponible. Ofrecer importar datos y sumar personas cuando sirva para ese recorrido. La [guía actual](../js/modules/home.js) ya respeta los módulos habilitados tras esta intervención.
- **Trabajo diario.** Una cola por responsable con vencimientos, revisiones y decisiones pendientes. Una tarea representa trabajo interno. La entrega se reconoce al cumplir la condición pactada con el cliente. Una pieza puede requerir varias tareas.
- **Cierre por cliente y período.** Mostrar comprometido, entregado, excedente aprobado, consumo, ingreso reconocido, facturado, cobrado y pendiente. Abrir los registros de origen desde cada cifra. Separar horas faltantes, costos sin cargar y cotizaciones ausentes de un valor cero. Con Horas desactivado, explicar qué costos entraron en el cálculo. Mostrar «Contribución antes del costo del equipo» cuando falte ese costo.
- **Indicador de adopción propuesto.** Entre agencias que crearon un acuerdo, medir cuántas completan un cierre con evidencia y vuelven el mes siguiente. Medir también diferencias entre pantallas, acciones externas sin conciliar y correcciones de cierre. [Las visitas](../js/track.js) por sí solas no acreditan esos resultados.

## Hallazgos y correcciones aplicadas

| Prioridad | Evidencia reproducible | Cambio local y límite |
|---|---|---|
| Crítica | En la versión inicial, guardar un borrador actualizaba la cabecera, borraba el detalle y recién entonces insertaba las líneas. Un fee sin proyecto ni mes pasaba la validación y fallaba al insertar. El borrador previo quedaba en cero. | [Una operación SQL](../supabase/migrations/20261224000900_invoice_draft.sql) bloquea el borrador, compara los identificadores del detalle original y actualiza todo en la misma transacción. [El editor](../js/modules/invoices.js) marca ambos campos. Si falla la última línea se conservan el total, el gasto y el período originales. |
| Alta | Agregar un gasto de 4.000 centavos lo vinculaba por disparador. El navegador lo volvía a escribir y recibía un error aunque el borrador ya existía. Quitar un borrador también intentaba modificar el gasto. | La base mantiene el vínculo. El [ensayo de dos sesiones](../supabase/tests/local/run.mjs) comprueba que solo un borrador puede tomar el gasto. El alta tampoco fija una cotización ficticia de 1 para una moneda extranjera. |
| Alta | Proyecto con tope de 10 horas a USD 100 por hora. Se consumieron 10 en marzo y 2 en diciembre. La ficha olvidaba marzo y reconocía USD 200 adicionales. Pausar un mensual de USD 1.000 también hacía desaparecer USD 3.000 de tres meses cerrados. | [Clientes](../js/modules/clients.js) recupera el historial necesario para el tope. [Proyectos](../js/modules/projects.js) y Clientes pasan la misma fecha de corte. Los costos del trimestre siguen limitados a su período. |
| Alta | Tareas pedía desde 2000 hasta el año siguiente. [La consulta](../supabase/migrations/20261104000600_cost_privacy.sql) acepta hasta diez años. El fallo ocultaba las horas y omitía la pregunta al terminar. | [Lectura compartida](../js/queries.js) por tramos y páginas en Inicio, Clientes, Proyectos y Tareas. Facturación pagina facturas, líneas y pagos. La [prueba](../tests/queries.test.mjs) coloca la tarea buscada en la fila 1.001. |
| Media | Con dos integrantes, un cliente y un proyecto, sin Horas ni Facturación, la guía quedaba en tres de cuatro pasos, sin botón para completar el cuarto. | [El progreso y la acción](../tests/home.test.mjs) usan la disponibilidad real de navegación. El caso queda completo en tres pasos. |
| Media | Una excepción de la expresión de Chromium podía imprimir un error y terminar con código de éxito. Dos pruebas SQL dependían del orden alfabético del sistema. | [El verificador](../tests/browser-check.mjs) ahora falla ante la excepción. Las pruebas de entregables y de agentes comparan valores por nombre, independientemente del idioma del servidor. |

El editor guarda la posición de cada línea para que el orden de una factura impresa coincida con el que se revisó. Si se confirma el guardado y falla la lectura posterior, conserva los valores escritos, indica que ya se guardó y detiene la emisión en curso. La validación de campos y el manejo del foco siguen las pautas de **Modern Web Guidance**.

El cambio de facturación protege el reemplazo del detalle. El control por identificadores detecta líneas omitidas o sustituidas. Dos ediciones de una cabecera vacía aún pueden pisarse y perder la respuesta de un alta exitosa aún puede provocar un duplicado al reintentar. Para cubrir ambos casos, cada alta necesita una clave de operación estable y cada edición, una versión del borrador que cambie en la misma transacción. La migración tampoco reconstruye pérdidas previas. Si aparecen borradores vacíos, contrastarlos con su evidencia antes de corregirlos. Un borrador vacío también puede ser intencional.

## Diagnóstico inicial de los siete riesgos

Los ejemplos de esta sección describen los fallos reproducidos antes de las correcciones. El estado actual figura al principio del informe.

1. **Publicación duplicada en Meta.** Con el [handler real](../supabase/functions/meta-publish/index.ts) y proveedores simulados, Meta devolvió un identificador, falló la escritura local y el reintento volvió a enviar la pieza. Quedaron dos envíos y un éxito local. Además [la pantalla](../js/modules/content.js) espera `res.item` y el handler devuelve solo `job`. Conservar la intención antes del envío, marcar como incierta toda respuesta ambigua y conciliarla antes de reintentar. La prueba de cierre debe producir un único efecto externo y la misma pieza actualizada en pantalla y base.
2. **Indicadores que dependen del orden de sincronización.** Dos conexiones de Meta Ads con cuentas distintas informaron USD 100 y USD 200 al mismo cliente en noviembre. En PostgreSQL, A → B → A dejó 100 → 200 → 100. Se esperaba 300. [El conector](../supabase/functions/connections-hook/search-console.js) agrupa dentro de una conexión y [la operación SQL](../supabase/migrations/20261204000100_meta_ads.sql) reemplaza el total del canal. Guardar una observación por agencia, proveedor, cuenta externa, período y moneda. Calcular el total del cliente a partir de esas observaciones. Probar ambos órdenes, una cuenta duplicada, monedas distintas y la prioridad de una carga manual. Revisar Google Ads, GA4 y Search Console por compartir este patrón.
3. **El margen cambia según la pantalla.** Una hora de ARS 150.000 el día 7, con cotizaciones de 1.000 el día 1 y 1.500 el día 7, cuesta USD 100 en [el cálculo de Inicio](../supabase/migrations/20261104000300_metrics.sql) y USD 150 si [la ficha](../js/data/agency.js) usa el primer día del mes agregado. Convertir y redondear por registro antes de sumar. Una misma consulta de rentabilidad debe alimentar Inicio, Clientes, Proyectos y Reportes. Un caso con cotización faltante debe identificar el día afectado.
4. **Ediciones perdidas durante la generación de imagen.** En PostgreSQL, después de corregir el titular de una lámina, terminar la generación con la copia inicial restauró el texto viejo. [La función](../supabase/functions/creative-studio/index.ts) envía la pieza completa a [la operación de actualización](../supabase/migrations/20261224000700_creative_studio_polish.sql) y, si falla, vuelve a escribir el arreglo. Persistir primero la edición, identificar la lámina por id y versión, aplicar solo los campos del archivo y conservar una edición posterior. Comprobar también dos generaciones que terminan en orden inverso.
5. **Una tarea puede salir de revisión sin instrucciones.** Al rechazar la segunda solicitud de [Pedir cambios](../js/modules/tasks.js), la tarea ya estaba en curso, la interfaz seguía en revisión y [el error](../views/tasks.html) podía quedar oculto en la sección de IA. Validar la revisión esperada, mover y comentar en una transacción. Mostrar el error en Revisión y conservar el texto. La prueba debe fallar al insertar el comentario y dejar el estado anterior intacto.
6. **Bots todavía es un prototipo local.** [La interfaz en curso](../js/modules/bots.js) llama a nueve funciones SQL ausentes y dos rutas de servidor sin implementación en el árbol revisado. El cambio local en Equipo retira la administración anterior. Esta observación corresponde al trabajo sin confirmar. Mantener disponible la administración de agentes existente para cuentas reales hasta validar asignación, ejecución, revisión y revocación con dos agencias. Reservar la simulación a la demo. Mostrar una ejecución únicamente cuando exista un registro persistido. La tecnología de ejecución se elige después de verificar qué tareas requieren un entorno de trabajo persistente.
7. **El inicio depende de todas las vistas.** Chromium sin sesión pidió 21 plantillas, aproximadamente 1,07 MB de HTML en disco, y llegó a 6.841 elementos. [El arranque](../js/main.js) espera todas las respuestas antes de iniciar Alpine. Un rechazo de red interrumpe la secuencia. Medir acceso y primera acción en frío, cargar la sesión primero, registrar rutas con metadatos y montar cada vista al abrirla. Los accesos directos deben esperar a que la vista esté lista. Un fallo al abrir Contenidos debe permitir volver a Clientes y reintentar.

## Arquitectura que elegiría desde cero

Elegiría un monolito modular con una base transaccional y procesos separados para las operaciones que cruzan la red. La mayor parte de las decisiones combina datos que necesitan confirmarse juntos. Distribuir la facturación, el trabajo y los contratos entre servicios independientes encarecería la consistencia. Separaría un proceso cuando lo justifiquen la carga observada o el aislamiento de efectos externos.

| Área responsable | Registro que controla | Regla comprobable |
|---|---|---|
| Acuerdos | Cliente, propuesta aceptada, proyecto, versión de precio, cantidad y vigencia | Cambiar el precio de diciembre conserva el valor de noviembre. |
| Entrega | Tarea, pieza, revisión y evidencia vinculada al compromiso | Una aprobación repetida aporta una sola entrega. Una corrección deja trazabilidad. |
| Facturación | Borrador, líneas, reserva de período, gasto y cobro | Un gasto tiene a lo sumo una factura vigente. Un cobro repetido devuelve el mismo resultado. |
| Resultados | Cálculo por agencia, cliente, proyecto, mes, moneda y fecha de corte | Todos los totales se explican con los mismos registros y la misma política de conversión. |
| Integraciones | Cuenta, observación, intención de envío, intento y resultado remoto | Una respuesta incierta queda visible y conciliable. La IA genera propuestas sujetas a revisión. |

El navegador conserva la interacción y el borrador sin guardar. Cada decisión que afecta varias filas se expresa como una operación de negocio en PostgreSQL, con permisos del usuario y aislamiento por agencia. La transacción guarda también el evento pendiente si hay que avisar a otro sistema. Un proceso toma el evento, confirma la reserva, llama al proveedor fuera de la transacción y registra la respuesta. Ante un resultado incierto se consulta al proveedor o se requiere conciliación humana. Una cola por sí sola no garantiza un único efecto remoto.

Para el cliente web conservaría las vistas que cumplan las pruebas de recorrido. Separaría el acceso a datos, los cálculos y el estado del panel. La demo consumiría los mismos contratos con datos ficticios. Mantendría la numeración, los cobros idempotentes y las pruebas de concurrencia existentes porque ya comprueban propiedades necesarias. Evaluaría cambiar de framework solo si el montaje por ruta y los contratos explícitos no resuelven los problemas medidos.

## Trabajo de producto posterior

Vincular cada aprobación con el compromiso contratado, registrar ajustes y mostrar el excedente para decisión humana. Validar un cierre de dos períodos con cambio de precio, gasto refacturable, factura parcial y cotización faltante. Repetirlo con Horas desactivado, con una persona revisora sin acceso financiero y con una entrega reabierta.
