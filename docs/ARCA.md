# Factura electrónica de ARCA (ex AFIP)

Growthfy emite el comprobante en ARCA desde Facturación y guarda el número fiscal (punto de venta + número), el CAE, su vencimiento y el QR
(RG 4892): facturas A, B y C con WSFEv1 y Factura E (exportación de servicios) con WSFEXv1. Antes el CAE se copiaba a mano desde ARCA; esa carga
manual sigue disponible como alternativa.

- Código: `js/data/arca.js` (puro: armado de la solicitud, SOAP, respuestas, reintento, QR; copia idéntica en `supabase/functions/arca/arca.js`),
  `supabase/functions/arca/` (Edge Function), `supabase/migrations/20261122000100_arca.sql` y `20261206000100_factura_e.sql` (Factura E),
  `js/modules/invoices.js` + `views/invoices.html`, y la ficha del cliente (`js/modules/clients.js`) para el domicilio y la identificación tributaria.
- Pruebas: `tests/arca.test.mjs` y `tests/billing.test.mjs` (node), `supabase/tests/34_arca.test.sql`, `supabase/tests/48_factura_e.test.sql`.
- Despliegue y secretos: [supabase/functions/README.md](../supabase/functions/README.md#desplegar-arca-factura-electrónica).

## Cómo hablar con ARCA: comparación y decisión

| | **Directo: WSAA + WSFEv1** (elegido) | **AfipSDK** (afipsdk.com) | **TusFacturas** (tusfacturas.app) |
|---|---|---|---|
| Qué es | Los web services oficiales: WSAA da un ticket de acceso (12 h) a cambio de un TRA firmado en CMS con el certificado X.509 del CUIT; WSFEv1 autoriza los comprobantes (SOAP) | API REST que envuelve los web services (`POST /api/v1/afip/requests` con `environment`, `method`, `wsid`, `params`) | Sistema de facturación completo con API REST |
| Costo | Gratis | Plan gratis: 1 CUIT y 10 comprobantes/mes (Factura SDK) o 1.000 llamadas (Web Services); Pro US$ 25/mes (10 CUIT, 100 comprobantes); Growth US$ 80; Startup US$ 250 ([precios](https://afipsdk.com/pricing)) | Planes mensuales por cantidad de comprobantes; prueba gratis de un mes (**no verificado**: la página de precios no respondió) |
| Certificado | Lo guarda Growthfy, cifrado (ver abajo). Un certificado por CUIT y ambiente | En los ejemplos el `Auth` (token/sign) viaja en `params`; **no verificado** si guardan el certificado o cómo lo obtienen | Se delega el servicio en ARCA a su CUIT (**no verificado**) |
| Homologación | Sí (`wsaahomo` / `wswhomo`), con certificado de prueba gratuito (WSASS) | Sí (`environment: "dev"`, punto de venta 1) | Sí (**no verificado**) |
| Factura E | Integrada (solo servicios): otro servicio, **WSFEXv1** (`wsfex`), con su ticket de WSAA, su punto de venta y otros campos (país de destino, domicilio e identificación del cliente). Ver «Factura E» | Expone los mismos web services, incluido WSFEX (**no verificado**) | **No verificado** |
| Notas de crédito | Sí (tipos 3, 8, 13 con `CbtesAsoc`) | Sí (mismo WSFEv1) | Sí (**no verificado**) |
| Límites | Los de ARCA (sin cupo de comprobantes); un ticket de WSAA por certificado y servicio cada 12 h | Por plan (CUIT, comprobantes, llamadas) | Por plan |
| Riesgo | Mantener la firma CMS y el SOAP; compatibilidad TLS de los servidores de ARCA con el runtime (ver pendientes) | Dependencia de un tercero y de su precio en USD por CUIT | Lock-in: es otro sistema de facturación |

**Decisión:** directo con WSAA + WSFEv1 (y WSFEXv1 para la Factura E). Para una plataforma multi-agencia el costo por CUIT/comprobante de un proveedor escala con cada agencia,
y el directo no suma un tercero que vea las facturas ni el certificado. Todo pasa por una interfaz de proveedor (`ArcaProvider` en
`supabase/functions/arca/wsfe.ts`: `test`, `lastAuthorized`, `query`, `authorize`) y `arca_config.provider` elige cuál usar: sumar AfipSDK es
escribir otra implementación (su `params` es el mismo `FeCAEReq` que ya arma `buildRequest`) y agregar el valor al CHECK de la columna.

Fuentes: manual de desarrollador de WSFEv1 (ARCA, «Factura electrónica - Web Services»), «Manual para el desarrollador WSFEXv1» V3.1.1 (ARCA), especificación del QR
<https://www.afip.gob.ar/fe/qr/especificaciones.asp>, documentación de AfipSDK <https://docs.afipsdk.com/siguientes-pasos/web-services/factura-electronica.md>,
RG 5616 (condición frente al IVA del receptor: según fuentes secundarias, el rechazo automático en WSFEv1 sin `CondicionIVAReceptorId` empieza el
1/12/2026 — **no verificado en el sitio de ARCA**; Growthfy ya lo manda siempre).

## Configuración por emisor

Cada emisor (una entidad facturadora o, sin entidad, la agencia con los datos de Configuración) tiene su fila en `arca_config`: punto de venta,
punto de venta de exportación (opcional, solo para la Factura E: ver «Factura E»), ambiente (homologación / producción) y proveedor. Se carga en
**Facturación → Entidades → ARCA**. El CUIT es el del emisor (entidad o Configuración).

**Certificado.** Dos caminos:
1. *Recomendado:* «Descargar pedido (CSR)». La Edge Function genera la clave RSA 2048 en el servidor (nunca pasa por el navegador), la guarda cifrada
   y devuelve el CSR (`C=AR, O=<razón social>, CN=growthfy<pv>, serialNumber=CUIT <cuit>`). En ARCA se sube el CSR (homologación: WSASS;
   producción: «Administración de Certificados Digitales»), se descarga el certificado, se asocia el servicio `wsfe` en «Administrador de Relaciones
   de Clave Fiscal» (y también `wsfex` si el emisor va a emitir Factura E) y se sube el certificado en Growthfy.
2. Certificado y clave propios (PEM sin contraseña): se mandan una vez y quedan cifrados.

La Edge Function verifica que el certificado sea del CUIT del emisor, que no esté vencido y que corresponda a la clave. Cambiar de ambiente borra el
certificado (el de prueba no sirve en producción). «Probar conexión» hace `FEDummy` y `FECompUltimoAutorizado` y guarda el resultado; si el emisor
tiene punto de venta de exportación, prueba además WSFEX (`FEXDummy` y `FEXGetLast_CMP`), así un certificado sin `wsfex` asociado se ve ahí.

**Dónde quedan las credenciales.** En `private.arca_credential` / `private.arca_ticket`, cifradas con AES-256-GCM por la Edge Function con el secreto
`ARCA_SECRET_KEY` (que no está en la base). Esas tablas no tienen acceso desde la API (ni `authenticated` ni `anon`); solo las lee y escribe
`public.arca_service`, que solo puede ejecutar `service_role`. El navegador ve en `arca_config` si hay certificado (`credentials_set_at`), cuándo
vence y la última prueba. Se eligió cifrar en la Edge Function en lugar de Supabase Vault para no depender de una extensión que no existe en la base
de pruebas local y para que un volcado de la base no alcance para usar el certificado.

## Emitir

**Orden: primero se emite en Growthfy, después se pide el CAE.** ARCA autoriza un comprobante inmutable: las líneas, el total, la fecha y el tipo de
cambio tienen que estar fijos antes de pedir el CAE. `issue_invoice` ya los congela y asigna el número interno; una factura emitida sin CAE es lo
que ya existía (y se puede anular sin más), mientras que un CAE de una factura que después cambia sería un error fiscal. Si ARCA rechaza, la factura
queda emitida con el error a la vista y «Reintentar».

**Qué se manda** (`buildRequest`):

| Campo | De dónde sale |
|---|---|
| `CbteTipo` | A → 1, B → 6, C → 11 (nota de crédito: 3, 8, 13). La E (19 y 21) va por WSFEX con otra solicitud: ver «Factura E» |
| `Concepto` | 2 (servicios) |
| `FchServDesde` / `FchServHasta` | Del primer al último día de los meses de las líneas de fee; sin meses, el mes de la fecha del comprobante |
| `FchVtoPago` | Vencimiento de la factura (nunca antes de la fecha del comprobante) |
| `CbteFch` | Fecha de emisión (nota de crédito: hoy). ARCA acepta servicios hasta 10 días antes o después de hoy: si no, se avisa antes de llamar |
| `DocTipo` / `DocNro` | CUIT del cliente (80) o consumidor final sin identificar (99, 0). La Factura A exige CUIT y cliente RI |
| `CondicionIVAReceptorId` | RI 1, exento 4, consumidor final 5, monotributo 6, exterior 9 (RG 5616) |
| `MonId` / `MonCotiz` | PES / DOL / 060 (EUR) / 012 (BRL)…; la cotización es el `fx_rate` de la emisión (exige moneda base ARS). `CanMisMonExt = N` |
| `ImpNeto` / `ImpIVA` / `Iva.AlicIva` | Subtotal e IVA de la factura (Growthfy usa una alícuota por factura: 21 → Id 5, 10,5 → 4, 27 → 6, 0 → 3…). En C: neto = total, sin IVA |
| `CbtesAsoc` | Nota de crédito: la factura original (tipo, punto de venta, número, CUIT, fecha) |

También se valida la coherencia emisor/comprobante (monotributista o exento → C; responsable inscripto → A o B).

**Idempotencia (no duplicar comprobantes).** `arca_document` guarda el número pedido **antes** de llamar a `FECAESolicitar`. Al reintentar:
1. `FECompUltimoAutorizado` da el último número del punto de venta y tipo.
2. Si el número pedido la vez anterior ya está autorizado, se consulta con `FECompConsultar`; si es el nuestro (mismo receptor, fecha y total) se
   recupera el CAE sin pedir otro. Si es de otro comprobante, se pide el siguiente.
3. Un rechazo de ARCA no consume número; un error de red sí deja el número anotado («Sin confirmar en ARCA») y bloquea la anulación hasta reintentar.

Además, la base no deja empezar dos emisiones de la misma factura ni dos del mismo punto de venta a la vez (2 minutos de margen por si la función se cae).

**Errores y observaciones.** Los mensajes de ARCA ya vienen en español: se guardan tal cual (`errors`, `observations` con código y texto) y se
muestran en la factura, con una pista cuando se reconoce el caso (certificado sin el servicio asociado, punto de venta, fecha anterior al último
comprobante, ticket de WSAA vigente).

**Al autorizar** la factura recibe `fiscal_number` (`00003-00000005`) y `cae`; el CAE y el número ya no se pueden cambiar desde el navegador
(disparador `invoice_arca_guard`). Una factura autorizada en homologación se puede volver a emitir cuando el emisor pasa a producción (el comprobante
de prueba se descarta).

## Anular: nota de crédito

Una factura con CAE de producción no se puede borrar en ARCA. «Anular con nota de crédito» emite en ARCA una nota de crédito por el total (mismo
punto de venta, `CbtesAsoc` a la factura) y, cuando ARCA la autoriza, anula la factura en la misma transacción (libera meses y gastos como siempre).
La base rechaza `void_invoice` de una factura con CAE de producción sin nota de crédito autorizada. Con CAE de homologación se anula directamente.

## Factura E (exportación de servicios)

La Factura E no pasa por WSFEv1: se autoriza con **WSFEXv1** (`buildExportRequest` en `js/data/arca.js`, proveedor `wsfexProvider` en
`supabase/functions/arca/wsfe.ts`). Para la persona es el mismo botón «Emitir en ARCA»; por dentro cambia casi todo. Growthfy integra solo la
exportación de **servicios** (`Tipo_expo = 2`).

**Qué necesita el emisor.**
- El mismo certificado que para A, B y C, pero con el servicio **`wsfex`** asociado además de `wsfe` en «Administrador de Relaciones de Clave
  Fiscal». WSAA entrega un ticket de acceso por servicio: Growthfy guarda el de `wsfex` aparte (`private.arca_ticket`, una fila por servicio).
- Un **punto de venta propio**, del tipo «Comprobantes de Exportación - Web Services» (código FEEWS en ARCA), distinto del de «Factura electrónica -
  Web Services». Se carga en Facturación → Entidades → ARCA como «Punto de venta de exportación» (`arca_config.export_point_of_sale`, entre 1 y
  99998 y distinto de `point_of_sale`). Sin ese dato la base no empieza la emisión («Falta el punto de venta de exportación de «…»…») y la
  pantalla dice dónde cargarlo.

**Qué necesita el cliente** (ficha del cliente): país del exterior (`country`, ISO de 2 letras, no `AR`), **domicilio** (`address`) e
**identificación tributaria en su país** (`foreign_tax_id`, hasta 20 caracteres: Tax ID, RUT, NIF…). Si falta algo, el intento queda con el error a
la vista y no se llama a ARCA.

**Qué se manda** (`FEXAuthorize`, estructura `Cmp`, en el orden del WSDL):

| Campo | De dónde sale |
|---|---|
| `Id` | Identificador del requerimiento, determinístico: tipo × 10¹³ + punto de venta × 10⁸ + número (`exportRequestId`) |
| `Cbte_Tipo` | 19 (Factura E); 21 (nota de crédito E) |
| `Punto_vta` / `Cbte_nro` | El punto de venta de exportación del emisor y el siguiente a `FEXGetLast_CMP` |
| `Fecha_cbte` | Fecha de emisión (nota de crédito: hoy). ARCA acepta hasta 5 días antes o después de hoy (`EXPORT_DATE_WINDOW`) y no un mes posterior al actual: si no, se avisa antes de llamar |
| `Tipo_expo` | 2 (servicios). `Permiso_existente` va vacío |
| `Dst_cmp` | Código de ARCA del país del cliente (`EXPORT_COUNTRIES`: ISO → código) |
| `Cliente` | Razón social del cliente (o su nombre), hasta 200 caracteres |
| `Domicilio_cliente` | `client.address`, hasta 300 caracteres |
| `Id_impositivo` | `client.foreign_tax_id` |
| `Moneda_Id` / `Moneda_ctz` | Como en WSFEv1: PES / DOL / 060…; la cotización es el `fx_rate` de la emisión (exige moneda base ARS) |
| `Imp_total` | Total de la factura. La Factura E no lleva IVA: total = neto, y la suma de las líneas tiene que dar el total |
| `Forma_pago` / `Fecha_pago` | Solo en la factura: «Transferencia. Vence dd/mm/aaaa» y el vencimiento (nunca antes de la fecha del comprobante). La nota de crédito no los lleva |
| `Idioma_cbte` | 1 (español) |
| `Items` | Una por línea de la factura: cantidad × precio = importe, en unidades (`Pro_umed` 7). Una línea que no cierra así va como 1 × importe; una negativa, como bonificación (`Pro_umed` 99) |
| `Cmps_asoc` | Nota de crédito: la factura original (tipo 19, punto de venta, número y CUIT del emisor) |

**País de destino.** Los códigos de `EXPORT_COUNTRIES` salen de la planilla oficial «Países» de las tablas del sistema de ARCA
(<https://www.arca.gob.ar/fe/ayuda/tablas.asp>, leída el 2026-11-13). Como es una tabla copiada, antes de pedir el CAE la Edge Function consulta
`FEXGetPARAM_DST_pais` y confirma que ARCA le da hoy a ese código el nombre esperado (`sameCountry`, sin distinguir acentos ni puntuación); si no
coincide, no pide el CAE y lo dice. Un país que no está en la tabla no se puede emitir desde Growthfy: la ficha del cliente lo avisa y esa
factura se emite en ARCA, con el CAE cargado a mano.

**Idempotencia.** El circuito es el de siempre (se anota el número antes de pedir el CAE; al reintentar, `FEXGetLast_CMP` y, si el número ya está
usado, `FEXGetCMP` para ver si es nuestro: mismo `Id` y mismo total, `sameExportDocument`). Además, como el `Id` sale del tipo, el punto de venta y
el número, reintentar el mismo comprobante repite el `Id` y ARCA devuelve la respuesta que guardó (`Reproceso = S`) en vez de autorizar otro.

**Nota de crédito.** «Anular con nota de crédito» emite una nota de crédito E (tipo 21) por el total, en el mismo punto de venta de exportación
que la factura y con `Cmps_asoc` apuntando a ella; lleva la fecha de hoy y no lleva forma ni fecha de pago.

**Qué no hace.** Nota de débito E (tipo 20), exportación de bienes (permisos de embarque, incoterms) y comprobante en otro idioma. Ver
«Pendiente para producción».

## Imprimir

- Sin CAE o con CAE de homologación: comprobante interno / de prueba («no válido como factura»), como antes.
- Con CAE de producción: letra y código del comprobante (A, cód. 01), número fiscal, el número interno como referencia, CAE, vencimiento del CAE y
  el QR. El QR se dibuja con [qrcode-generator 1.4.4](https://www.npmjs.com/package/qrcode-generator) desde jsDelivr (el origen que la CSP de
  `lib/site.mjs` ya permite para Alpine y Basecoat), con versión fija e integridad SRI, y solo se carga al imprimir. Se eligió en lugar de un encoder
  propio porque un QR de ~350 caracteres necesita versión ~15 con Reed-Solomon en varios bloques, y no hay forma de verificar un encoder propio sin un
  lector. Sin red, la hoja muestra el link del QR en texto.
- Datos del emisor (migración `20261205000100_invoice_issuer_data.sql`): debajo de la condición de IVA salen «Ingresos Brutos: …» e «Inicio de
  actividades: dd/mm/aaaa», solo los que están cargados. Son de cada emisor (`issuerOf`): la agencia los carga en Configuración → Datos fiscales y
  cada entidad facturadora en su ficha; una entidad sin esos datos **no** hereda los de la agencia.
- Bloque «Cliente» (`clientPrintLines`): debajo de la razón social, el CUIT y la condición de IVA sale el domicilio del cliente si está cargado
  (en todas las facturas) y, para clientes del exterior, «Identificación tributaria: …» y «País: …».
- Una Factura E con CAE de producción se imprime como comprobante fiscal igual que las demás: letra «E», «Cód. 19», «FACTURA E», el número fiscal
  del punto de venta de exportación, el tipo de cambio, el CAE y el QR (en el QR de un cliente del exterior no va el documento del receptor).
- La leyenda «ORIGINAL» sale solo en la hoja fiscal (CAE de producción), junto a la letra; nunca en comprobantes internos, de prueba ni recibos.
- En una factura en moneda distinta de la base, con `fx_rate`: «Tipo de cambio: 1 USD = $ 1.234,50» (`fxLine`; `fx_rate` es cuánto vale 1 unidad
  de la moneda de la factura en moneda base, lo mismo que se manda a ARCA como `MonCotiz`). Los recibos de cobro siguen mostrando su propia cotización.
- Si a una factura con CAE de producción le falta alguno de los dos datos del emisor, se imprime igual; el bloque «Factura electrónica (ARCA)» de la
  factura avisa en pantalla qué falta y dónde cargarlo (`issuerDataWarning`).

## Demo

`?demo` trae la agencia configurada en homologación, con punto de venta 3 y punto de venta de exportación 4. «Emitir en ARCA» corre las mismas
validaciones (`buildRequest`) y simula un CAE de homologación con número correlativo por punto de venta y tipo; la nota de crédito también se
simula. No hay red ni certificados. Para probar la Factura E: Nómade Hostels (Uruguay) tiene domicilio e identificación tributaria, y hay una
Factura E de ese cliente emitida hoy en Growthfy, todavía sin CAE.

## Verificado contra ARCA (2026-11-13, sin certificado)

Con los mismos armadores y lectores de `js/data/arca.js` (lo que no necesita un CUIT):

- **`FEDummy`** responde `AppServer / DbServer / AuthServer = OK` en homologación (`wswhomo`) y en producción (`servicios1`): el sobre SOAP, el
  espacio de nombres, `SOAPAction` y `parseDummy` son los que ARCA espera.
- **`FECompUltimoAutorizado`** con un ticket inventado vuelve con el error 601 de ARCA («CUIT representada no incluida en Token») y `parseLast` lo
  lee como error: el cuerpo autenticado (`Auth`, `PtoVta`, `CbteTipo`) está bien formado.
- **WSAA** (`LoginCms`) en homologación y producción acepta el sobre y rechaza el contenido («El CMS no es valido») con un CMS de mentira:
  `loginCmsXml` y `soapFault` funcionan. La firma real del TRA sigue sin probarse contra ARCA.
- **TLS**: los cuatro servidores negocian TLS 1.2 con `ECDHE-RSA-AES-GCM` y certificado válido. `servicios1.afip.gov.ar` (producción) **elige un
  cifrado DHE con una clave chica si el cliente lo ofrece**: Node con su lista por defecto falla con `ERR_SSL_DH_KEY_TOO_SMALL`, y ofreciendo solo
  ECDHE responde bien. El runtime de las Edge Functions (Deno, con rustls) no ofrece cifrados DHE, así que debería negociar ECDHE; falta confirmarlo
  desde una función desplegada («Probar conexión» en producción lo dice). Para probar desde Node: `node --tls-cipher-list='ECDHE-RSA-AES256-GCM-SHA384' …`.

## Pendiente para producción

- **Homologación real**: falta correr el circuito completo (ticket de WSAA + CAE) contra `wsaahomo` / `wswhomo` con un certificado de prueba
  (WSASS); hace falta la clave fiscal de un CUIT. Lo que sí se verificó contra ARCA sin certificado está en «Verificado contra ARCA».
- **TLS de ARCA desde Deno**: verificado con OpenSSL y Node, no con el runtime de Supabase (ver «Verificado contra ARCA»).
- Typecheck de la Edge Function con `deno check` (en este entorno no había Deno).
- Por agencia: punto de venta «Web Services» dado de alta en ARCA, certificado de producción, servicio `wsfe` asociado. Para la Factura E, además,
  el punto de venta «Comprobantes de Exportación - Web Services» y el servicio `wsfex` asociado al mismo certificado.
- **Factura E: nada de WSFEX se probó con un certificado real.** El armado de `FEXAuthorize`, la lectura de las respuestas, el ticket de `wsfex`,
  la verificación del país y el reintento están hechos contra el manual de WSFEXv1 y probados con respuestas de ejemplo, no contra ARCA. Falta
  correr en homologación una factura, su reintento y su nota de crédito.
- Factura E, cotización: ARCA valida que `Moneda_ctz` esté cerca de su cotización oficial (códigos 1604 y 1667 del manual). Growthfy manda el tipo
  de cambio de la factura (`fx_rate`) sin compararlo con el de ARCA: si se aparta, ARCA rechaza y hay que corregir la cotización y emitir de nuevo.
- Factura E: el comprobante va siempre en español (`Idioma_cbte = 1`) y la forma de pago es un texto fijo («Transferencia. Vence …»). No hay nota
  de débito E (tipo 20) ni exportación de bienes (permisos de embarque, incoterms).
- Factura E, a revisar con un contador: si a cada cliente del exterior le corresponde Factura E, qué identificación tributaria informar cuando el
  cliente no tiene una, y cualquier otro requisito del régimen de exportación de servicios (no está verificado).
- Facturas de crédito MiPyME (FCE) y percepciones/tributos (`Tributos`) no están integrados.
- Hoja impresa y RG 1415: ya salen Ingresos Brutos, inicio de actividades, «ORIGINAL», el tipo de cambio y el domicilio del cliente si está
  cargado en su ficha (ver «Imprimir»); el domicilio es opcional salvo para la Factura E. A revisar con un contador antes de usar la hoja como
  factura oficial: si el domicilio del receptor es obligatorio en todos los comprobantes, la condición de venta, la copia «DUPLICADO» y cualquier
  otro dato o leyenda que corresponda al tipo de comprobante y a la jurisdicción (no está verificado).
- `CanMisMonExt` va siempre en `N` (se paga en pesos): si una agencia cobra en dólares y quiere informarlo, hay que exponerlo en la factura.
- Rotación de `ARCA_SECRET_KEY`: hoy cambiarla obliga a volver a cargar los certificados.
