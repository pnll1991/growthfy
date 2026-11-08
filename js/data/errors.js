// Errores de la base: funciones puras que comparten la app (core.js) y las páginas que no la cargan (consentimiento OAuth).

/** Códigos de PostgREST/Postgres cuando falta una función (PGRST202, 42883) o una tabla (PGRST205, 42P01): la migración no está aplicada. */
export const MISSING_CODES = ['PGRST202', '42883', 'PGRST205', '42P01'];
export const isMissing = e => MISSING_CODES.includes(e?.code);
