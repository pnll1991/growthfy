-- Growthfy · datos del emisor que pide la hoja impresa de una factura (RG 1415; docs/ARCA.md → «Imprimir»):
--   * tenant_settings.gross_income / billing_entity.gross_income   : Ingresos Brutos, texto libre de hasta 40 caracteres (el número, «Exento»,
--                                                                    «Convenio Multilateral 901-123456-7»…). Opcional.
--   * tenant_settings.activity_start / billing_entity.activity_start : fecha de inicio de actividades. Opcional. Que no sea futura lo valida el
--                                                                    navegador; acá solo se rechaza una fecha imposible (anterior a 1900).
-- No cambian permisos ni funciones: las dos tablas tienen permisos por tabla (no por columna) y las mismas políticas de siempre, así que los
-- datos nuevos se leen y se escriben igual que legal_name y cuit (agencia: lee toda la agencia, escribe agencia:manage; entidad: leen
-- facturacion:view / facturacion:manage / agencia:manage, escriben agencia:manage o facturacion:manage). current_context devuelve la fila de
-- tenant_settings entera (to_jsonb), así que los trae sin tocarla.
-- Vuelta atrás: rollback/20261205000100_invoice_issuer_data_drop.sql.

BEGIN;

ALTER TABLE public.tenant_settings
    ADD COLUMN gross_income   text CONSTRAINT settings_gross_income_len CHECK (gross_income IS NULL OR length(btrim(gross_income)) BETWEEN 1 AND 40),
    ADD COLUMN activity_start date CONSTRAINT settings_activity_start_check CHECK (activity_start IS NULL OR activity_start >= DATE '1900-01-01');

ALTER TABLE public.billing_entity
    ADD COLUMN gross_income   text CONSTRAINT billing_entity_gross_income_len CHECK (gross_income IS NULL OR length(btrim(gross_income)) BETWEEN 1 AND 40),
    ADD COLUMN activity_start date CONSTRAINT billing_entity_activity_start_check CHECK (activity_start IS NULL OR activity_start >= DATE '1900-01-01');

NOTIFY pgrst, 'reload schema';

COMMIT;
