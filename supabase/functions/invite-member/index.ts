// Edge Function invite-member: alta de una persona del equipo por invitación de email.
// La cuenta de Supabase Auth y su fila en `member` se crean juntas o no se crea nada; la persona recibe un email para elegir su contraseña.
// Usa la clave de servicio que Supabase inyecta (SUPABASE_SERVICE_ROLE_KEY): nunca llega al navegador.
//
// POST { email, name, role_id, title?, redirect_to? }  con el JWT de quien invita (verify_jwt = true).
// POST { resend_member_id, redirect_to? }  reenvía la invitación a una persona de la agencia que todavía no entró (el link anterior queda inválido).
// Exige que quien invita sea una persona activa con `equipo:manage` en su agencia (lo decide la base: current_context con SU sesión,
// las mismas reglas de rbac.js) y que el rol sea de esa agencia.
// Respuestas: 200 { member, invited: true } · reenvío: 200 { resent: true, email } · 400/401/403/409/500 { error } (textos en español para mostrar tal cual).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { returnAllowed } from '../connections/search-console.js';

const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
    if (req.method !== 'POST') return json({ error: 'Método no permitido' }, 405);

    const url = Deno.env.get('SUPABASE_URL');
    const anon = Deno.env.get('SUPABASE_ANON_KEY');
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !anon || !service) return json({ error: 'El servidor no está configurado.' }, 500);

    const auth = req.headers.get('Authorization');
    if (!auth) return json({ error: 'No autorizado.' }, 401);
    const caller = createClient(url, anon, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data: { user: authUser }, error: authError } = await caller.auth.getUser();
    if (authError || !authUser) return json({ error: 'No autorizado.' }, 401);

    let body: { email?: string; name?: string; role_id?: string; title?: string | null; redirect_to?: string; resend_member_id?: string };
    try { body = await req.json(); } catch { return json({ error: 'El cuerpo no es un JSON válido.' }, 400); }
    const rawRedirect = body.redirect_to == null ? '' : String(body.redirect_to).trim();
    let redirectTo: string | undefined;
    if (rawRedirect) {
        if (!returnAllowed(rawRedirect, Deno.env.get('APP_URLS'))) {
            return json({ error: 'Esta dirección de la app no está autorizada para invitar (APP_URLS).' }, 409);
        }
        redirectTo = `${new URL(rawRedirect).origin}/`;
    }
    const resendId = body.resend_member_id == null ? '' : String(body.resend_member_id);
    if (resendId && !UUID.test(resendId)) return json({ error: 'La persona no es válida.' }, 400);
    const email = String(body.email ?? '').trim().toLowerCase();
    const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
    const roleId = String(body.role_id ?? '');
    const title = body.title == null ? null : String(body.title).trim().slice(0, 80) || null;
    if (!resendId) {
        if (!EMAIL.test(email) || email.length > 200) return json({ error: 'El email no es válido.' }, 400);
        if (name.length < 2 || name.length > 100) return json({ error: 'El nombre necesita entre 2 y 100 caracteres.' }, 400);
        if (!UUID.test(roleId)) return json({ error: 'Elegí un rol.' }, 400);
    }

    // Quién invita, su agencia y sus permisos efectivos: con SU sesión, así decide la misma función de la base que la RLS.
    const { data: ctx, error: ctxError } = await caller.rpc('current_context');
    if (ctxError) return json({ error: ctxError.message }, 403);
    const tenantId: string | undefined = ctx?.member?.tenant_id;
    const perms: string[] = ctx?.permissions ?? [];
    if (!tenantId || !perms.includes('equipo:manage')) return json({ error: 'No tenés permiso para invitar personas.' }, 403);

    const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });

    // Reenvío: solo a alguien de esta agencia, activo y que nunca entró. Supabase acepta invitar de nuevo a una cuenta sin confirmar
    // (manda un link nuevo e invalida el anterior); a una cuenta confirmada no.
    if (resendId) {
        const { data: m } = await admin.from('member').select('id, tenant_id, auth_user_id, name, email, active').eq('id', resendId).maybeSingle();
        if (!m || m.tenant_id !== tenantId) return json({ error: 'No se encontró a esa persona.' }, 404);
        if (m.active === false) return json({ error: 'La persona está inactiva: reactivala antes de reenviarle la invitación.' }, 409);
        if (m.auth_user_id) {
            const { data: u } = await admin.auth.admin.getUserById(m.auth_user_id);
            if (u?.user && (u.user.email_confirmed_at || u.user.last_sign_in_at)) return json({ error: 'Esa persona ya aceptó la invitación: si no puede entrar, que use «¿Olvidaste tu contraseña?».' }, 409);
        }
        const { data: again, error: againError } = await admin.auth.admin.inviteUserByEmail(m.email, { data: { name: m.name }, redirectTo });
        if (againError || !again?.user) return json({ error: againError?.message ?? 'No se pudo reenviar la invitación.' }, 400);
        if (again.user.id !== m.auth_user_id) await admin.from('member').update({ auth_user_id: again.user.id }).eq('id', m.id);
        return json({ resent: true, email: m.email });
    }

    const { data: role } = await admin.from('role').select('id, tenant_id').eq('id', roleId).maybeSingle();
    if (!role || role.tenant_id !== tenantId) return json({ error: 'El rol no existe.' }, 400);

    const { data: dup } = await admin.from('member').select('id').eq('tenant_id', tenantId).ilike('email', email).maybeSingle();
    if (dup) return json({ error: 'Ya hay una persona con ese email.' }, 409);

    const { data: settings } = await admin.from('tenant_settings').select('weekly_hours_default').eq('tenant_id', tenantId).maybeSingle();
    const weekly = Math.max(0, Math.min(80, Number(settings?.weekly_hours_default ?? 40))) * 60;

    // 1) cuenta de acceso con email de invitación  2) fila en member; si la 2 falla se deshace la 1 (no queda una cuenta suelta).
    const { data: invited, error: inviteError } = await admin.auth.admin.inviteUserByEmail(email, { data: { name }, redirectTo });
    if (inviteError || !invited?.user) {
        const msg = inviteError?.message ?? 'No se pudo enviar la invitación.';
        const already = /already|registered|exists/i.test(msg);
        return json({ error: already ? 'Ese email ya tiene una cuenta en Growthfy (de esta u otra agencia). Pedile a soporte que la vincule.' : msg },
            already ? 409 : 400);
    }
    const { data: member, error: rowError } = await admin.from('member')
        .insert({ tenant_id: tenantId, auth_user_id: invited.user.id, role_id: role.id, name, email, title, weekly_capacity_minutes: weekly })
        .select('id, tenant_id, auth_user_id, name, email, role_id, grants, denies, title, bill_rate_cents, rate_currency, weekly_capacity_minutes, active, is_owner, created_at')
        .single();
    if (rowError) {
        await admin.auth.admin.deleteUser(invited.user.id);
        const dupRow = rowError.code === '23505';
        return json({ error: dupRow ? 'Ya hay una persona con ese email.' : 'No se pudo crear la persona: ' + rowError.message }, dupRow ? 409 : 500);
    }
    return json({ member, invited: true });
});
