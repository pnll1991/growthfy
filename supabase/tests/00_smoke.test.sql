-- Humo: las migraciones cargan y la fixture se arma.
BEGIN;
\ir _setup.sql
SELECT t.ok(t.id('A') IS NOT NULL AND t.id('B') IS NOT NULL, 'dos agencias creadas');
ROLLBACK;
