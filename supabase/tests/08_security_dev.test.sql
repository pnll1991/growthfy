-- Exposición: anon no ejecuta ninguna función ni lee tablas; RLS en todas las tablas; cada SECURITY DEFINER con search_path fijo;
-- solo las RPC del contrato se exponen a authenticated. Y la consola de desarrollo (reportes y logs, solo para app_developer).
BEGIN;
\ir _setup.sql

SELECT t.eq('anon solo tiene EXECUTE sobre las funciones del portal, del asistente (ninguna otra de public ni private)',
    (SELECT string_agg(n.nspname || '.' || p.proname, ', ' ORDER BY p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('public', 'private') AND has_function_privilege('anon', p.oid, 'EXECUTE')), 'public.assistant_call, public.assistant_external_tools, public.assistant_tools, public.assistant_tools_for, '
    'public.portal_act, public.portal_get, public.track_visit');
SELECT t.eq('PUBLIC no tiene EXECUTE sobre ninguna función de public ni private',
    (SELECT string_agg(p.oid::regprocedure::text, ', ') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace,
            LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      WHERE n.nspname IN ('public', 'private') AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'), NULL);
SELECT t.eq('anon no tiene privilegios sobre tablas ni vistas de public',
    (SELECT string_agg(c.relname, ', ') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v') AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('anon', c.oid, 'INSERT')
            OR has_table_privilege('anon', c.oid, 'UPDATE') OR has_table_privilege('anon', c.oid, 'DELETE'))), NULL);
SELECT t.eq('authenticated no toca las tablas internas', (SELECT string_agg(c.relname, ', ') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'private' AND c.relkind = 'r' AND has_table_privilege('authenticated', c.oid, 'SELECT')), NULL);
SELECT t.eq('RLS activa en todas las tablas', (SELECT string_agg(n.nspname || '.' || c.relname, ', ') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'private') AND c.relkind = 'r' AND NOT c.relrowsecurity), NULL);
SELECT t.eq('toda tabla de negocio tiene tenant_id', (SELECT string_agg(c.relname, ', ') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname NOT IN ('tenant', 'rbac_permission', 'app_developer', 'bug_report', 'app_log', 'site_visit')
        AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)), NULL);
SELECT t.eq('toda función SECURITY DEFINER fija search_path', (SELECT string_agg(p.oid::regprocedure::text, ', ') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname IN ('public', 'private') AND p.prosecdef AND NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%')), NULL);
SELECT t.eq('funciones de public que puede llamar authenticated = las RPC del contrato',
    (SELECT string_agg(p.proname, ',' ORDER BY p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND has_function_privilege('authenticated', p.oid, 'EXECUTE')),
    'accept_proposal,agency_metrics,agency_profitability,agency_reports,ai_agent_test_status,apply_fee_adjustment,assistant_call,assistant_external_tools,assistant_tools,assistant_tools_for,bo_add_admin,bo_admins,bo_agencies,bo_agency,bo_overview,bo_remove_admin,bo_set_note,bo_traffic,bo_users,cancel_task_ai,client_delete_preview,correct_project_fee,create_agency,create_ai_agent,create_ai_agent_token,'
    'create_assistant_token,create_share_link,current_alerts,current_context,deal_delete_preview,delete_client,delete_deal,delete_payment,delete_proposal,dev_clear_logs,dev_update_bug_report,'
    'duplicate_proposal,effective_permissions,import_begin,import_rows,invoice_from_period,is_app_developer,issue_invoice,list_ai_agents,'
    'load_sample_data,log_client_event,move_deal,patch_creative_pack_item,portal_act,portal_get,project_money,project_usage,proposal_delete_preview,record_payment,reject_proposal,remove_sample_data,reopen_timesheet,request_task_ai,request_task_changes,'
    'restore_strategy,retainer_periods,review_timesheet,revoke_ai_agent_tokens,revoke_assistant_token,revoke_share_link,save_invoice_draft,save_strategy,send_proposal,'
    'send_test_notification,set_alert_state,set_content_status,set_deliverable_done,set_strategy_status,set_ui_pref,submit_bug_report,submit_timesheet,team_pending_invites,test_ai_agent,track_visit,'
    'undo_import,update_ai_agent,void_invoice,win_deal');
SELECT t.eq('member_public no expone costos', (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'member_public' AND column_name LIKE 'cost%'), 0);

SELECT t.as_anon();
SELECT t.fails('SELECT public.current_context()', 'permission denied', 'anon no llama current_context');
SELECT t.fails('SELECT * FROM public.current_alerts()', 'permission denied', 'anon no llama current_alerts');
SELECT t.fails('SELECT public.submit_bug_report(''hola mundo'')', 'permission denied', 'anon no envía reportes');
SELECT t.fails('SELECT * FROM public.client', 'permission denied', 'anon no lee clientes');
SELECT t.fails('SELECT * FROM public.member_public', 'permission denied', 'anon no lee member_public');
SELECT t.fails('SELECT * FROM public.rbac_permission', 'permission denied', 'anon no lee el catálogo');

-- authenticated no salta las RPC escribiendo tablas internas ni llamando ayudantes de private con otra agencia
SELECT t.as_m('a2');
SELECT t.fails('SELECT * FROM private.billed_period', 'permission denied', 'authenticated no lee private.billed_period');
SELECT t.fails('UPDATE private.invoice_counter SET last_number = 0', 'permission denied', 'authenticated no toca el contador de facturas');
SELECT t.fails($$SELECT private.next_invoice_number('$$ || t.id('B') || $$')$$, 'No tenés permiso para emitir', 'next_invoice_number exige su agencia y facturacion:manage');
SELECT t.eq('el catálogo de permisos se lee', t.cnt('SELECT 1 FROM public.rbac_permission'), 28);

-- ---------------------------------------------------------------- consola de desarrollo
SELECT t.as_postgres();
INSERT INTO public.app_developer (email) VALUES ('ana@norte.test');
SELECT t.as_m('a3');
SELECT t.eq('la especialista no es desarrolladora', public.is_app_developer(), false);
SELECT t.fails('SELECT public.submit_bug_report(''hey'')', 'al menos 5 caracteres', 'reporte muy corto');
SELECT t.set_id('bug', public.submit_bug_report('No carga Horas en el celular', 'time', '{"ua":"x"}'));
SELECT public.log_client_event('error', 'time_module', 'TypeError: x is undefined', 'time', '{"line": 3}');
SELECT public.log_client_event('fatal', 'Mal Origen', 'se descarta', NULL, NULL);
SELECT t.eq('quien reporta no lee reportes', t.cnt('SELECT 1 FROM public.bug_report'), 0);
SELECT t.eq('ni logs', t.cnt('SELECT 1 FROM public.app_log'), 0);
SELECT t.fails('INSERT INTO public.bug_report (message) VALUES (''directo'')', 'permission denied', 'no se inserta un reporte directo');
SELECT t.fails($$SELECT public.dev_update_bug_report('$$ || t.id('bug') || $$', 'resolved')$$, 'Solo los desarrolladores', 'no-dev no cambia reportes');
SELECT t.as_m('a1');
SELECT t.eq('sin email confirmado todavía no es desarrolladora', public.is_app_developer(), false);
SELECT t.as_postgres();
UPDATE auth.users SET email_confirmed_at = now() WHERE id = t.u(101);
SELECT t.as_m('a1');
SELECT t.eq('la desarrolladora es desarrolladora', public.is_app_developer(), true);
SELECT t.eq('la desarrolladora lee el reporte con persona y agencia', t.val('SELECT reporter_name || ''/'' || reporter_email || ''/'' || tenant_name || ''/'' || page FROM public.bug_report'),
    'Caro Especialista/caro@norte.test/Agencia Norte/time');
SELECT t.eq('y el log válido (el inválido se descartó)', t.val('SELECT count(*) || ''/'' || min(source) || ''/'' || min(user_name) FROM public.app_log'), '1/time_module/Caro Especialista');
SELECT t.eq('cambia el estado del reporte', (public.dev_update_bug_report(t.id('bug'), 'resolved', 'Arreglado')).status, 'resolved');
SELECT t.fails($$SELECT public.dev_update_bug_report('$$ || t.id('bug') || $$', 'cerrado')$$, 'Estado inválido', 'estado inválido');
SELECT t.eq('borra los logs', public.dev_clear_logs(NULL), 1);

ROLLBACK;
