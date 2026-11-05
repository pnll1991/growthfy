-- Vuelta atrás de 20261123000100_invite_pending.sql: la app vuelve a marcar como pendiente solo a quien no tiene auth_user_id. Se puede repetir.
BEGIN;
DROP FUNCTION IF EXISTS public.team_pending_invites();
NOTIFY pgrst, 'reload schema';
COMMIT;
