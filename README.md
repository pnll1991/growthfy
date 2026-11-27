# Growthfy

Growthfy es un sistema operativo para agencias de marketing y growth. Junta en un solo lugar a los clientes, los retainers y proyectos, las tareas, las horas, la facturación, los gastos y la rentabilidad.
Es SaaS multi-agencia: cada agencia es un tenant, aislado por RLS en Supabase. Usa Basecoat 1.1.0 y Alpine 3.17.5 por CDN, sin build ni dependencias, y tiene un modo demo (`?demo`) que funciona sin backend.

- Research y alcance: [docs/RESEARCH.md](docs/RESEARCH.md)
- Modelo de datos, RPC, métricas y alertas (el contrato): [docs/DATA-MODEL.md](docs/DATA-MODEL.md)
- Cómo se escribe un módulo: [docs/MODULES.md](docs/MODULES.md)
- Base de datos (migraciones, permisos, tests SQL): [supabase/README.md](supabase/README.md)
- Asistente con IA (servidor MCP para Grok, Claude o ChatGPT): [docs/ASSISTANT.md](docs/ASSISTANT.md) y [supabase/functions/mcp/README.md](supabase/functions/mcp/README.md)
- Backoffice del producto (agencias, usuarios, visitas, reportes; solo equipo de Growthfy): [docs/BACKOFFICE.md](docs/BACKOFFICE.md)
- Conectores de datos de Google y Meta: [docs/CONNECTORS.md](docs/CONNECTORS.md)
- Notificaciones por email y WhatsApp (despliegue, secretos, cron y plantillas de Meta): [supabase/functions/README.md](supabase/functions/README.md)
- Factura electrónica de ARCA (emitir con CAE, nota de crédito, QR): [docs/ARCA.md](docs/ARCA.md)
- Guía de estilo: [docs/STYLE-GUIDE.md](docs/STYLE-GUIDE.md)

## Módulos

| Módulo | Qué hace |
|---|---|
| **Inicio** | MRR, ingresos, margen, cobranzas, utilización y churn; consumo de cada retainer en el mes; «Mi día» con tareas, horas y alertas |
| **Clientes** | Ficha con datos fiscales (CUIT opcional, validado si se carga, domicilio e identificación tributaria de clientes del exterior), contactos, registro de accesos a cuentas (sin contraseñas), onboarding, historial, proyectos, rentabilidad y facturación. Dueño o dirección pueden archivar un cliente (sale de listas, selectores y tableros; se restaura desde «Archivados») o eliminarlo para siempre si no tiene facturas, horas ni gastos, escribiendo su nombre |
| **Proyectos** | Mensuales (retainers: fee, horas incluidas, rollover, ajuste por IPC/dólar) y puntuales (precio fijo, por hora o con tope), con hasta dos responsables. Consumo con ritmo del mes, historial de meses y de ajustes. Entregables pactados por proyecto (por mes o en total) con lo entregado y su ritmo; con el módulo Horas apagado el proyecto se mide solo por fee y entregables |
| **Tareas** | Tablero, lista y Gantt, con marca de «fuera de alcance» para medir el sobreservicio; comentarios con @menciones y «¿Cuánto te llevó?» al terminar |
| **Horas** (opcional) | Cronómetro, carga rápida («1:30»), planilla semanal, lista con exportación a CSV y utilización del equipo; enviar y aprobar semanas, cierre automático, eventos del calendario (iCal) y «Proponer mi semana» |
| **Facturación** | Panel «por facturar» (meses de retainer y gastos re-facturables), facturas A/B/C/E con número interno, emisión en ARCA (CAE, QR y nota de crédito; la Factura E de exportación de servicios con su propio punto de venta) o CAE cargado a mano, cobros idempotentes con tipo de cambio, vista para imprimir |
| **Gastos** | Freelancers, herramientas y pauta, con la marca *pass-through* (no cuenta como costo ni ingreso) y re-facturación |
| **Equipo** | Personas, invitaciones, costo y tarifa por hora, capacidad, roles con matriz de permisos y excepciones por persona |
| **Configuración** | Datos de la agencia, monedas (base y de reporte), tipos de cambio, umbrales de alertas, plantilla de onboarding y módulos activos |
| **Oportunidades** (Fase 2) | Pipeline comercial con arrastre entre etapas, valor ponderado, motivos de pérdida, actividad y paso a cliente al ganar. Archivar, y eliminar (dueño o dirección; una ganada se archiva) |
| **Propuestas** (Fase 2) | Servicios mensuales y puntuales, envío por link, vista del cliente, aceptación que crea solo el cliente y sus proyectos, versión para imprimir. Eliminar: borradores con «Gestionar oportunidades», enviadas solo dueño o dirección, aceptadas no |
| **Contenidos** (Fase 2) | Calendario, semana, tablero y lista por cliente; flujo de revisión y aprobación del cliente por link, comentarios |
| **Capacidad** (Fase 2) | Horas planificadas por persona y semana contra su capacidad, por proyecto, planificado vs real, sobreasignación |
| **Reportes** (Fase 2) | Movimientos de MRR, rentabilidad y LTV por cliente, realización del equipo, comercial, y KPIs de performance cargados a mano |
| **Portal del cliente** (Fase 2) | `portal.html`: página pública por link privado (sin login) para aceptar propuestas, aprobar contenidos y ver avance, facturas y KPIs |
| **Conectar con IA** | Cada persona crea un token personal (solo lectura, con sus mismos permisos) para que Grok, Claude o ChatGPT consulten los datos de su agencia por MCP; ve y revoca sus tokens y la actividad del asistente |
| **Conexiones** | Servicios externos de la agencia: hoy, cualquier servidor MCP remoto con token (se guarda cifrado y no se vuelve a mostrar), con prueba de conexión, herramientas que expone y cuentas externas asignadas a cada cliente. Google Search Console se conecta iniciando sesión (solo lectura): cada sitio se asigna a un cliente y sus clics e impresiones de cada mes quedan en los KPIs del cliente, a pedido y una vez por día, sin pisar lo cargado a mano. El asistente de IA puede usar las herramientas de los servidores MCP que la agencia habilite. Google Analytics 4 se conecta igual: cada propiedad se asigna a un cliente y quedan sus sesiones, eventos clave e ingresos (canal Sitio web). Google Ads también: cada cuenta publicitaria (directa o dentro de una cuenta administradora) se asigna a un cliente y quedan su inversión, impresiones, clics y conversiones (canal Google Ads). Meta Ads se conecta iniciando sesión con Facebook (solo lectura): inversión, impresiones, clics, leads y compras por cuenta publicitaria (canal Meta Ads); su acceso vence cada 60 días aprox. y se renueva solo cuando Meta lo permite |
| **Importar datos** | Clientes, proyectos, horas y facturas históricas desde CSV o lo pegado de Google Sheets / Excel, con presets para Harvest y ClickUp: mapeo de columnas, revisión fila por fila con errores en español, importación por tandas y «Deshacer esta importación» |
| Alertas (campana) | Agrupadas por cliente, con el número rojo solo para las críticas. Retainer pasado de horas, factura vencida, mes sin facturar, contrato por vencer, ajuste de fee, horas sin cargar, onboarding demorado, oportunidades sin seguimiento, propuestas por vencer, contenidos esperando al cliente o por publicar, sobreasignación |

## Estructura

```
index.html            shell: login / alta de agencia, menú, ⌘K, campana
portal.html           portal público del cliente (js/portal/, ui/portal.css)
admin.html            backoffice del producto, en /admin (js/admin/, ui/admin.css; solo cuentas de app_developer)
js/core.js            config, cliente de Supabase, helpers de formato (centavos, horas), LABELS, registro de módulos
js/shell.js           sesión, current_context, create_agency, navegación, tema, paleta
js/rbac.js            permisos módulo:acción y roles de fábrica (los mismos que la base)
js/alerts.js          store de la campana (reglas en js/data/alerts.js)
js/data/agency.js     cálculos puros: consumo, rollover, ingreso, margen, MRR, utilización, facturas, CUIT
js/demo/              base en memoria de la demo (seed.js: agencia «Impulso Digital»)
js/modules/*.js       un archivo por módulo (realApi + demoApi + componente)
views/*.html          la vista de cada módulo
ui/                   tokens.css, base, components, shell, patterns, states, responsive, modules/*.css, motion.css, icons.svg
lib/site.mjs          config pública y cabeceras de seguridad (CSP) para server.mjs y build.mjs
supabase/             migraciones, rollbacks, tests SQL, Edge Function invite-member
tests/                tests puros (node --test), smoke del servidor y browser-check (Chrome headless)
```

## Correr en local

```sh
node server.mjs          # o: npm run dev → http://127.0.0.1:8410  (demo: http://127.0.0.1:8410/?demo)
```

Variables (en el entorno o en `.env`; solo claves públicas): `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `APP_NAME`, `LOCALE`, `CURRENCY`, `REPORT_CURRENCY`, `TIMEZONE`, `PORT`, `HOST`.
Sin Supabase configurado funciona solo la demo.

## Tests

```sh
npm test                                   # tests puros de cálculos y módulos + smoke del servidor
node supabase/tests/local/mcp-e2e.mjs      # el servidor MCP de punta a punta contra Postgres local (tokens, permisos, aislamiento)
node supabase/tests/local/run.mjs          # tests SQL en un Postgres embebido (antes: cd supabase/tests/local && npm install)
node tests/browser-check.mjs '#/clientes'  # abre la demo en Chrome headless y muestra errores de consola (--shot para captura)
PAGE='/portal.html?demo' node tests/browser-check.mjs '#t=demo-portal-4-k7Qx2pLm9VnR4sTz'   # el portal del cliente en la demo
```

## Publicar (todavía no se publicó)

`node build.mjs` arma `dist/`, con `config.js` y `_headers`, para Vercel, Cloudflare Pages o Netlify. `node build.mjs --demo` publica solo la demo.
`vercel.json` ya trae el comando de build y las cabeceras; se regenera con `node build.mjs --write-vercel`. Hay que regenerarlo cada vez que cambia un script en línea (el del tema en `index.html`): la CSP lo autoriza por hash y `tests/csp.test.mjs` falla si no coincide.
Vercel no despliega las ramas `pr-assets/*` (solo guardan capturas de las PR): `git.deploymentEnabled` en `vercel.json`.
Antes de producción: aplicar las migraciones (ver [supabase/README.md](supabase/README.md)), configurar Auth (URLs de redirección y SMTP) y desplegar la Edge Function `invite-member`.
