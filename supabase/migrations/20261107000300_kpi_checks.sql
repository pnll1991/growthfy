-- Growthfy · kpi_snapshot: coherencia de los embudos (docs/DATA-MODEL.md → «Aclaraciones de la implementación (tanda 1)»):
-- clicks ≤ impressions y conversions ≤ clicks cuando ambos valores están cargados.
-- Vuelta atrás: rollback/20261107000300_kpi_checks_drop.sql.

BEGIN;

ALTER TABLE public.kpi_snapshot
    ADD CONSTRAINT kpi_clicks_le_impressions CHECK (clicks IS NULL OR impressions IS NULL OR clicks <= impressions),
    ADD CONSTRAINT kpi_conversions_le_clicks CHECK (conversions IS NULL OR clicks IS NULL OR conversions <= clicks);

NOTIFY pgrst, 'reload schema';

COMMIT;
