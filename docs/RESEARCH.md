# Growthfy: research para un sistema operativo de agencia

Fecha: 2026-11-03. Fuentes: análisis de herramientas del mercado y de experiencias previas del equipo. Los links están al final.

## 1. Qué problema resuelve

Una agencia chica o mediana (3–30 personas, clientes con fee mensual, pauta en Meta/Google, contenido, SEO) suele operar con 4 o 5 herramientas sueltas: PM (ClickUp/monday), horas (Harvest), reportes (AgencyAnalytics), facturación (planilla o contador) y WhatsApp. Ninguna de esas herramientas responde las preguntas que más le importan al dueño:

- **¿Qué clientes me dejan plata y cuáles no?** (margen por cliente)
- **¿Qué fee se está "quemando" antes de terminar el mes?** (consumo del retainer, sobreservicio)
- **¿Cuánto factura la agencia por mes y cuánto me deben?** (MRR, cobranzas vencidas)
- **¿Mi equipo está saturado o tiene lugar para más?** (utilización, capacidad)

Los productos que resuelven esto (Productive, Teamwork, Scoro, Accelo, Function Point) están en inglés, cuestan entre USD 30 y 50 por usuario y por mes, y no contemplan multimoneda ARS/USD con inflación, factura electrónica ARCA/SUNAT ni WhatsApp. Ese es el hueco que Growthfy puede ocupar.

## 2. Métricas clave (el corazón del producto)

| Métrica | Cálculo |
|---|---|
| MRR | Suma de los fees de retainers activos, normalizada a mes y convertida a la moneda de reporte |
| Consumo del retainer (burn) | Horas (o costo) usadas ÷ incluidas en el período, comparado con el % del mes transcurrido |
| Rollover | Horas no usadas que pasan al período siguiente (con tope o vencimiento); "forfeit" = se pierden |
| Margen de entrega | (Ingreso − costo de entrega) ÷ ingreso. Costo de entrega = horas × costo/hora + freelancers + gastos directos. La pauta que se paga en nombre del cliente (*pass-through*) **no** cuenta como ingreso |
| Tarifa efectiva | Fee ÷ horas reales cargadas (por cliente) |
| Costo hora promedio | Sueldos ÷ horas de capacidad. Regla de referencia: tarifa efectiva ≥ 3 × costo hora |
| Utilización | Horas cargadas ÷ horas disponibles; billable % = horas facturables ÷ disponibles (meta típica 70–85 %) |
| Sobreservicio | (Horas reales − presupuestadas) × costo/hora |
| Churn | Clientes perdidos ÷ clientes al inicio del período (también en MRR) |
| LTV | MRR promedio × margen % ÷ churn mensual |

## 3. Módulos y prioridad

| Módulo | Qué hace | Fase |
|---|---|---|
| **Inicio** | MRR, consumo por cliente, margen, utilización, cobranzas vencidas, alertas | 1 |
| **Clientes** | Ficha: contactos, moneda, CUIT/RUC, condición fiscal, estado, salud, accesos a cuentas (Meta BM, Google Ads, GA4), checklist de onboarding, historial | 1 |
| **Contratos / Retainers** | Fee, moneda, horas o entregables incluidos, regla de rollover, cláusula de ajuste (IPC o dólar), vigencia. Genera un período por mes | 1 |
| **Proyectos** | Trabajos puntuales con presupuesto fijo, por hora o con tope | 1 |
| **Tareas** | Kanban, lista y Gantt por cliente/proyecto (se reusa un tablero ya probado) | 1 |
| **Horas** | Timer y planilla semanal; cada entrada guarda el costo y la tarifa del momento | 1 |
| **Equipo** | Usuarios, roles/permisos, costo/hora, tarifa, capacidad semanal | 1 |
| **Gastos** | Freelancers, herramientas, pauta *pass-through* | 1 |
| **Facturación y cobros** | Facturas internas desde el retainer o el proyecto, estados (borrador / enviada / vencida / cobrada), cobros con tipo de cambio. El número de CAE se carga a mano | 1 |
| **Alertas** | Consumo al 80 % / 100 %, factura vencida, horas sin cargar, contrato por vencer o por ajustar | 1 |
| CRM + propuestas | Pipeline de oportunidades → propuesta (servicios × tarifa) → al aceptarse crea el retainer | 2 |
| Calendario de contenidos | Piezas por cliente y canal, aprobación por link sin login (para mandar por WhatsApp o mail) | 2 |
| Portal del cliente | Estado, aprobaciones, facturas, archivos | 2 |
| Factura electrónica | ARCA (Argentina, incluida la Factura E de exportación) o SUNAT (Perú) a través de un proveedor de API | 2 |
| Capacidad | Vista semanal de quién está ocupado y quién tiene lugar | 2 |
| KPIs de performance | Carga manual de inversión, leads, CPA y ROAS por cliente y mes | 2 |
| Conectores de ads | Meta / Google Ads / GA4 con OAuth del lado del servidor | 3 |
| WhatsApp, links de pago, resumen semanal con IA | Notificaciones, Mercado Pago / Stripe, resumen de "en riesgo" | 3 |

## 4. Modelo de datos (Fase 1)

- `tenant` (agencia: moneda base, país) → `user` (rol, costo/hora, tarifa, capacidad)
- `client` (moneda, CUIT/RUC, condición fiscal, estado) → `contact`, `client_access`, `onboarding_item`, `activity`
- `retainer` (fee, moneda, horas incluidas, rollover, ajuste, vigencia) → `retainer_period` (mes: horas permitidas, usadas, rollover, facturado)
- `project` (presupuesto: fijo / por hora / con tope)
- `task` (cliente, proyecto o período, responsable, estado, tipo de servicio)
- `time_entry` (usuario, tarea, período, horas, facturable, snapshot de costo y tarifa)
- `expense` (tipo: freelancer / herramienta / pauta, flag *pass-through*, cliente)
- `invoice` → `invoice_line`, `payment` (moneda, TC, estado, CAE o número fiscal)
- `alert`, `alert_state`, `role`, `tenant_settings`

Todas las tablas llevan `tenant_id` con RLS. Los montos se guardan como enteros en centavos, y cada monto lleva moneda y tipo de cambio.

## 5. Arquitectura propuesta

Se parte de una base ya probada:

- **Front:** Basecoat 1.1.0 y Alpine 3.17.5 por CDN, sin build. Cada módulo se registra con `register({id, path, label, icon, permission, template, component})`, y ese registro arma el menú, la ruta `#/…` y la paleta ⌘K.
- **Datos:** Supabase (Postgres + RLS + RPC atómicas). Cada módulo tiene un `realApi` y un `demoApi` con la misma interfaz, así que el modo `?demo` funciona sin backend desde el día 1.
- **Shell:** sidebar, topbar, ⌘K, campana de alertas, drawers y diálogos, el sprite de íconos, `charts.js` en SVG, devlog y RBAC `modulo:accion`.
- **Server:** el `server.mjs` actual pasa a servir los estáticos y `config.js`. La base JSON queda solo para desarrollo, o se elimina cuando entre Supabase.

Lecciones que aplicamos desde el inicio:

1. La lógica de negocio va en Postgres, con RPC atómicas e idempotencia.
2. Nunca se le da `EXECUTE` a `anon`, y cada `SECURITY DEFINER` se audita.
3. Se valida el tenant también en las FKs.
4. Permisos granulares desde el arranque, sin atajos del tipo `role.type='ADMIN'`.
5. Contador de generación para descartar respuestas viejas.
6. Las analíticas se calculan en el servidor, no se bajan miles de filas al navegador.
7. Numeración de documentos en la DB.
8. Nada de la marca hardcodeado: el nombre de la agencia sale de `tenant_settings`.
9. Cada migración trae su rollback y su test SQL.

Lecciones de intentos anteriores:

- No repetir archivos monolíticos: un módulo por archivo.
- No construir infraestructura antes que producto: primero proyectos, horas y facturación, y recién después schedulers y colas.
- Los tokens de OAuth van del lado del servidor y cifrados; nunca en `localStorage`.
- Vale la pena rescatar la idea métrica → alerta → tarea, y las monedas que nunca se mezclan.

## 6. Plan de implementación

1. **Shell:** armar core, main, shell, rbac, charts, devlog, theme e íconos, con la marca Growthfy.
2. **Fase 1 en modo demo:** los módulos de la sección 3 con datos de una agencia ficticia, con todos los cálculos (consumo, margen, MRR) en módulos puros testeados con `node --test`.
3. **Supabase:** esquema base, RLS, RPCs y tests SQL. Después, `realApi` por módulo.
4. **Deploy** en Vercel, cuando se decida.

## Fuentes

- Retainers: [Teamwork](https://www.teamwork.com/blog/retainer-management-software/), [Productive](https://productive.io/blog/working-on-a-retainer-fee-using-productive/), [Accelo](https://accelo.com/post/accelo-reviews-products-features-transforming-client-work)
- Rentabilidad: [Productive](https://productive.io/profitability/), [Parakeeto, tarifas](https://parakeeto.com/blog/the-ultimate-guide-to-understanding-agency-billable-rates-ep-124), [Parakeeto, margen](https://parakeeto.notion.site/Delivery-Margin-ab27ac50064c45169eb3a9af6332b61e), [sobreservicio](https://www.teamwork.com/blog/overservicing/)
- Utilización: [Productive](https://productive.io/blog/employee-utilization/), [Gigradar](https://gigradar.io/blog/utilization-rate)
- Novedades con IA: [Productive 5.0 (mayo 2026)](https://www.globenewswire.com/news-release/2026/05/12/3293312/0/en/Productive-Launches-5-0-With-AI-Agents-That-Free-Teams-From-Routine-Work.html)
- Portales: [Assembly, ex Copilot](https://www.businesswire.com/news/home/20250930437243/en), [Wayfront, ex SPP.co](https://ipsnews.net/business/2026/04/23/wayfront-relaunches-as-agency-operations-platform-built-for-productized-services/?amp=1)
- Accesos a cuentas: [Leadsie](https://www.leadsie.com/agencies)
- Aprobaciones de contenido: [Planable](https://help.planable.io/hc/en-us/sections/21798857002780-Approval-process)
- Factura electrónica: [Factura E 2026](https://contablix.ar/blog/factura-e-exportacion-servicios-2026), [TusFacturas API](https://developers.tusfacturas.app/api-factura-electronica-afip-facturacion-ventas/referencia-api-afip-arca), [SUNAT / Odoo](https://www.odoo.com/documentation/saas-15.2/es/applications/finance/fiscal_localizations/peru.html)
- Inflación en agencias argentinas: [reasonwhy](https://www.reasonwhy.es/actualidad/sector/analisis-inflacion-agencias-publicidad-argentina)

No se pudo verificar: precios actuales de la mayoría de las herramientas, benchmarks de churn (vienen de blogs de proveedores), si el CAE en tiempo real es obligatorio desde junio de 2026, ni los hilos originales de Reddit.
