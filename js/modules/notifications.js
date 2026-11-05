// Notificaciones fuera de la app (email y WhatsApp).
//  * Panel «Notificaciones» de cada persona (menú de la persona, abajo a la izquierda): qué avisos y por qué canal, número de WhatsApp con su
//    consentimiento, «Enviar prueba» y los últimos envíos. Cada persona edita solo lo suyo (RLS de notify_pref).
//  * Sección «Notificaciones» de Configuración (componente `notifyAgency`, montado dentro de views/agency.html): canales de la agencia y los días y
//    horas de los recordatorios y del resumen semanal. Escribe agencia:manage.
// Contrato: docs/DATA-MODEL.md → «Notificaciones fuera de la app». Reglas puras: js/data/notify.js. Envío: supabase/functions/notify.
// En la demo todo vive en memoria y no sale ningún mensaje.
import { demo, db, check, helpers, register, instanceOf, guardDialog, closeGuarded, focusFirstError, pageGuards, registerPageGuard } from '../core.js';
import { delay, fail, clone, demoMeId, demoDb, requirePerm, uid } from '../demo/db.js';
import * as N from '../data/notify.js';

const app = () => Alpine.store('app');
const OUTBOX_COLS = 'id, kind, channel, status, attempts, last_error, sent_at, created_at';
const SETTINGS_KEYS = ['email_enabled', 'whatsapp_enabled', 'reminders_enabled', 'reminder_slots', 'digest_enabled', 'digest_dow', 'digest_time'];
const NO_CHANNEL = 'No tenés ningún canal activo: la agencia tiene que activar el email o WhatsApp, y para WhatsApp hace falta tu número con el consentimiento.';
const TOO_MANY = 'Ya mandaste 5 pruebas en la última hora: esperá un rato y probá de nuevo.';

// ---------------------------------------------------------------- datos reales
const realApi = {
  async load(meId, tid) {
    const [pref, settings, outbox] = await Promise.all([
      db.from('notify_pref').select('member_id, email_kinds, whatsapp_kinds, whatsapp_number, whatsapp_opt_in, whatsapp_opt_in_at').eq('member_id', meId).maybeSingle().then(check),
      db.from('notify_settings').select('*').eq('tenant_id', tid).maybeSingle().then(check),
      db.from('notify_outbox').select(OUTBOX_COLS).eq('member_id', meId).order('created_at', { ascending: false }).limit(6).then(check),
    ]);
    return { pref, settings, outbox };
  },
  async savePref(meId, row) {
    return check(await db.from('notify_pref').upsert({ member_id: meId, ...row }, { onConflict: 'member_id' }).select('member_id, email_kinds, whatsapp_kinds, whatsapp_number, whatsapp_opt_in, whatsapp_opt_in_at').single());
  },
  /** Encola la prueba y la manda en el momento (Edge Function notify con la sesión de la persona). */
  async sendTest() {
    const { data, error } = await db.functions.invoke('notify', { body: { test: true } });
    if (error) {
      let m = error.message; try { const j = await error.context?.json?.(); if (j?.error) m = j.error; } catch (_) { /* sin detalle */ }
      if (error.context?.status === 404) m = 'Falta desplegar la función notify en Supabase (ver supabase/functions/README.md).';
      throw new Error(m);
    }
    return data || {};
  },
  async loadSettings(tid) { return check(await db.from('notify_settings').select('*').eq('tenant_id', tid).maybeSingle()); },
  async saveSettings(tid, row) { return check(await db.from('notify_settings').upsert({ tenant_id: tid, ...row }, { onConflict: 'tenant_id' }).select().single()); },
};

// ---------------------------------------------------------------- demo (en memoria; nunca sale un mensaje)
const ago = min => new Date(Date.now() - min * 60_000).toISOString();
let dm = null;
const demoState = () => dm ||= {
  settings: { ...N.settingsWithDefaults(null), whatsapp_enabled: true },   // la demo muestra WhatsApp activado
  prefs: { m2: { email_kinds: ['weekly_digest', 'client_reply', 'mention', 'timesheet'], whatsapp_kinds: ['client_reply'], whatsapp_number: '+5491155556666', whatsapp_opt_in: true, whatsapp_opt_in_at: ago(60 * 24 * 9) } },
  outbox: [
    { id: 'no1', member_id: 'm1', kind: 'weekly_digest', channel: 'email', status: 'sent', attempts: 1, last_error: null, sent_at: ago(60 * 24 * 3 + 30), created_at: ago(60 * 24 * 3 + 31) },
    { id: 'no2', member_id: 'm1', kind: 'client_reply', channel: 'email', status: 'sent', attempts: 1, last_error: null, sent_at: ago(60 * 26), created_at: ago(60 * 26) },
    { id: 'no3', member_id: 'm2', kind: 'client_reply', channel: 'whatsapp', status: 'sent', attempts: 1, last_error: null, sent_at: ago(60 * 5), created_at: ago(60 * 5) },
    { id: 'no4', member_id: 'm3', kind: 'timesheet_reminder', channel: 'email', status: 'sent', attempts: 1, last_error: null, sent_at: ago(60 * 24 * 6), created_at: ago(60 * 24 * 6) },
  ],
};
const demoApi = {
  async load(meId) {
    await delay(); const s = demoState();
    return { pref: s.prefs[meId] ? clone({ member_id: meId, ...s.prefs[meId] }) : null, settings: clone(s.settings),
      outbox: clone(s.outbox.filter(o => o.member_id === meId).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 6)) };
  },
  async savePref(meId, row) {
    await delay(); const p = N.prefErrors(row); const first = Object.values(p)[0]; if (first) fail(first, '22023');
    const prev = demoState().prefs[meId];
    const number = N.normalizeWhatsapp(row.whatsapp_number) || null;
    const optAt = !row.whatsapp_opt_in ? null : (prev?.whatsapp_opt_in && prev.whatsapp_number === number ? prev.whatsapp_opt_in_at : new Date().toISOString());
    demoState().prefs[meId] = { email_kinds: [...new Set(row.email_kinds)].sort(), whatsapp_kinds: [...new Set(row.whatsapp_kinds)].sort(), whatsapp_number: number, whatsapp_opt_in: !!row.whatsapp_opt_in, whatsapp_opt_in_at: optAt };
    return clone({ member_id: meId, ...demoState().prefs[meId] });
  },
  async sendTest() {
    await delay(); const s = demoState(), me = demoMeId();
    const recent = s.outbox.filter(o => o.member_id === me && o.kind === 'test' && Date.now() - Date.parse(o.created_at) < 3600_000);
    if (new Set(recent.map(o => o.created_at)).size >= N.TEST_PER_HOUR) fail(TOO_MANY);
    const member = demoDb.members.find(m => m.id === me);
    const chans = N.channelsFor('test', s.settings, s.prefs[me], member?.email);
    if (!chans.length) fail(NO_CHANNEL);
    const now = new Date().toISOString();
    for (const channel of chans) s.outbox.push({ id: uid('no'), member_id: me, kind: 'test', channel, status: 'skipped', attempts: 1, last_error: 'En la demo no se envían mensajes.', sent_at: null, created_at: now });
    return { demo: true, sent: 0, skipped: chans.length, failed: 0, results: [] };
  },
  async loadSettings() { await delay(); return clone(demoState().settings); },
  async saveSettings(_, row) {
    await delay(); requirePerm('agencia:manage', 'No tenés permiso para cambiar la configuración de la agencia.');
    const p = Object.values(N.settingsErrors(row))[0]; if (p) fail(p, '22023');
    demoState().settings = clone(row); return clone(row);
  },
};
const api = () => (demo ? demoApi : realApi);

/** Error para mostrar: falta la migración, sin permiso o el mensaje de la base. */
function explain(e) {
  if (['PGRST205', '42P01', 'PGRST202', '42883'].includes(e?.code)) {
    console.warn('Falta aplicar la migración 20261116000100_notifications.sql en Supabase.');
    return 'Las notificaciones todavía no están habilitadas en el servidor. Avisá a quien administra el sistema.';
  }
  if (/row-level security|permission denied/i.test(e?.message || '')) return 'No tenés permiso para hacer este cambio.';
  return e?.message || String(e);
}

// ---------------------------------------------------------------- panel de la persona
const timeFmt = () => new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: app().settings?.timezone || 'America/Argentina/Buenos_Aires' });

function notificationsPanel() {
  return {
    ...helpers, demo, KINDS: N.KINDS, STATUS_TEXT: N.STATUS_TEXT, KIND_TEXT: N.KIND_TEXT,
    open: false, loading: false, loadError: '', settings: N.settingsWithDefaults(null), outbox: [], f: null, orig: '', tried: false, busy: false, error: '', testing: false, gen: 0,

    init() {
      window.addEventListener('gf:context', () => { this.open = false; this.$refs.dlg?.open && this.$refs.dlg.close(); });
      guardDialog(this.$refs.dlg, () => this.dirty);
    },
    get me() { return app().me; },
    get agencyName() { return app().tenant?.name || 'la agencia'; },
    get pending() { return this.me?.auth_user_id === null; },

    async openPanel() {
      if (app().view !== 'app') return;
      Object.assign(this, { tried: false, error: '', loadError: '', f: null, orig: '' });
      this.open = true; this.$refs.dlg.showModal();
      await this.load();
    },
    async load() {
      const g = ++this.gen; this.loading = true; this.loadError = '';
      try {
        const d = await api().load(this.me?.id, app().tenant?.id); if (g !== this.gen) return;
        this.settings = N.settingsWithDefaults(d.settings); this.outbox = d.outbox || []; this.fill(d.pref);
      } catch (e) { if (g === this.gen) this.loadError = explain(e); }
      if (g === this.gen) this.loading = false;
    },
    fill(pref) {
      const p = N.prefWithDefaults(pref);
      this.f = { email: Object.fromEntries(N.KIND_KEYS.map(k => [k, p.email_kinds.includes(k)])), whatsapp: Object.fromEntries(N.KIND_KEYS.map(k => [k, p.whatsapp_kinds.includes(k)])),
        whatsapp_number: p.whatsapp_number, whatsapp_opt_in: p.whatsapp_opt_in, whatsapp_opt_in_at: p.whatsapp_opt_in_at, savedNumber: p.whatsapp_number };
      this.orig = this.key(); this.tried = false; this.error = '';
    },
    key() { const { whatsapp_opt_in_at, savedNumber, ...rest } = this.f || {}; return JSON.stringify(rest); },
    get dirty() { return !!this.f && this.key() !== this.orig; },
    get row() {
      const f = this.f;
      return { email_kinds: N.KIND_KEYS.filter(k => f.email[k]), whatsapp_kinds: N.KIND_KEYS.filter(k => f.whatsapp[k]),
        whatsapp_number: f.whatsapp_number.trim(), whatsapp_opt_in: !!f.whatsapp_opt_in };
    },
    get errors() { return this.f ? N.prefErrors(this.row) : {}; },
    show(k) { return this.tried && !!this.errors[k]; },
    get hint() {
      const n = Object.keys(this.errors).length;
      if (n) return this.tried ? (n === 1 ? 'Hay 1 cosa para revisar' : `Hay ${n} cosas para revisar`) : '';
      return this.dirty ? '' : 'Sin cambios';
    },
    /** Al cambiar el número, el consentimiento se vuelve a dar (es para ese número). */
    numberChanged() { if (N.normalizeWhatsapp(this.f.whatsapp_number) !== this.f.savedNumber) this.f.whatsapp_opt_in = false; },
    get waReady() { return this.settings.whatsapp_enabled && this.f?.whatsapp_opt_in && !!N.normalizeWhatsapp(this.f?.whatsapp_number); },
    get emailOff() { return !this.settings.email_enabled; },
    get waOff() { return !this.settings.whatsapp_enabled; },
    get nextReminder() {
      if (!this.settings.reminders_enabled || !this.settings.reminder_slots.length) return '';
      return N.slotText(N.nextSlot(this.settings.reminder_slots, N.localParts(Date.now(), app().settings?.timezone || undefined)));
    },
    get scheduleText() {
      const s = this.settings, parts = [];
      if (s.reminders_enabled && s.reminder_slots.length) parts.push('Recordatorio de horas: ' + N.slotsText(s.reminder_slots) + (this.nextReminder ? ` (el próximo, ${this.nextReminder})` : ''));
      if (s.digest_enabled) parts.push('Resumen semanal: ' + N.slotsText([{ dow: s.digest_dow, time: s.digest_time }]));
      return parts.join(' · ');
    },
    when(ts) { return ts ? `${this.fmtShort(this.dayIn(ts))}, ${timeFmt().format(new Date(ts))}` : ''; },
    statusTone(o) { return o.status === 'sent' ? 'ok' : o.status === 'failed' ? 'over' : o.status === 'skipped' ? 'warn' : ''; },

    async save() {
      if (this.busy || !this.f) return;
      if (Object.keys(this.errors).length) { this.tried = true; this.$nextTick(() => focusFirstError(this.$refs.dlg)); return; }
      if (!this.dirty) return;
      this.busy = true; this.error = '';
      try {
        const row = { ...this.row, whatsapp_number: N.normalizeWhatsapp(this.row.whatsapp_number) || null };
        const saved = await api().savePref(this.me.id, row);
        this.fill(saved);
        app().toast('success', 'Notificaciones guardadas', this.waReady ? 'Te van a llegar por email y WhatsApp según elegiste.' : 'Te van a llegar según elegiste.');
      } catch (e) { this.error = explain(e); app().toast('error', 'No se pudieron guardar las notificaciones', this.error); }
      this.busy = false;
    },
    async sendTest() {
      if (this.testing) return;
      if (this.dirty) { app().toast('info', 'Guardá los cambios primero', 'La prueba usa lo que tenés guardado.'); return; }
      this.testing = true;
      try {
        const r = await api().sendTest();
        if (r.demo) app().toast('info', 'En la demo no se envían mensajes', 'La prueba quedó en «Últimos envíos», pero no sale ningún email ni WhatsApp.');
        else if (r.sent && !r.failed && !r.skipped) app().toast('success', 'Prueba enviada', 'Revisá tu email' + (this.waReady ? ' y tu WhatsApp.' : '.'));
        else {
          const why = (r.results || []).find(x => x.error)?.error;
          app().toast(r.sent ? 'info' : 'error', r.sent ? 'La prueba salió por un solo canal' : 'La prueba no salió', why || 'Mirá «Últimos envíos».');
        }
        const d = await api().load(this.me.id, app().tenant?.id); this.outbox = d.outbox || [];
      } catch (e) { app().toast('error', 'No se pudo enviar la prueba', explain(e)); }
      this.testing = false;
    },
    close() { return closeGuarded(this.$refs.dlg); },
    onClose() { this.open = false; this.f = null; this.orig = ''; this.tried = false; this.error = ''; },
    commands() { return [{ label: 'Notificaciones (email y WhatsApp)', icon: 'bell', run: () => this.openPanel() }]; },
  };
}

// ---------------------------------------------------------------- Configuración → Notificaciones (agencia)
let agencySection = null, guarded = false;
function notifyAgency() {
  return {
    ...helpers, DAYS: N.DAYS, MAX_SLOTS: N.MAX_SLOTS,
    s: null, orig: '', loading: false, loadError: '', busy: false, tried: false, error: '', loadedFor: null,
    init() {
      const maybe = () => { if (this.tab === 'notify' && this.loadedFor !== app().tenant?.id) this.load(); };
      this.$watch('tab', maybe);
      // Configuración ya pregunta antes de salir con cambios sin guardar: se suma esta sección (se guarda aparte).
      agencySection = this;
      if (!guarded) { guarded = true; const prev = pageGuards.get('agency'); registerPageGuard('agency', () => !!prev?.() || !!agencySection?.ndirty); }
      window.addEventListener('gf:context', () => { this.loadedFor = null; this.s = null; maybe(); });
      maybe();
    },
    get canManage() { return app().has('agencia:manage'); },
    async load() {
      this.loadedFor = app().tenant?.id; this.loading = true; this.loadError = '';
      try { this.fill(await api().loadSettings(app().tenant?.id)); }
      catch (e) { this.loadError = explain(e); this.loadedFor = null; }
      this.loading = false;
    },
    fill(row) { const s = N.settingsWithDefaults(row); this.s = { ...s, reminder_slots: s.reminder_slots.map(x => ({ ...x })) }; this.orig = JSON.stringify(this.s); this.tried = false; this.error = ''; },
    get nerrors() { return this.s ? N.settingsErrors(this.normalized) : {}; },
    get normalized() { const s = this.s; return { ...s, digest_dow: Number(s.digest_dow), reminder_slots: s.reminder_slots.map(x => ({ dow: Number(x.dow), time: x.time })) }; },
    get ndirty() { return !!this.s && JSON.stringify(this.normalized) !== this.orig; },
    nshow(k) { return this.tried && !!this.nerrors[k]; },
    addSlot() { if (this.s.reminder_slots.length < N.MAX_SLOTS) this.s.reminder_slots.push({ dow: 3, time: '16:00' }); },
    removeSlot(i) { this.s.reminder_slots.splice(i, 1); },
    get nhint() {
      const n = Object.keys(this.nerrors).length;
      if (n) return this.tried ? Object.values(this.nerrors)[0] : '';
      return this.ndirty ? '' : 'Sin cambios';
    },
    get summary() {
      const s = this.s; if (!s) return '';
      const ch = [s.email_enabled && 'email', s.whatsapp_enabled && 'WhatsApp'].filter(Boolean);
      return ch.length ? 'Los avisos salen por ' + ch.join(' y ') + '.' : 'No sale ningún aviso fuera de la app: solo la campana.';
    },
    discardN() { this.fill(JSON.parse(this.orig)); },
    async saveN() {
      if (this.busy || !this.canManage) return;
      if (Object.keys(this.nerrors).length) { this.tried = true; this.$nextTick(() => focusFirstError(this.$el)); return; }
      if (!this.ndirty) return;
      this.busy = true; this.error = '';
      try {
        const row = Object.fromEntries(SETTINGS_KEYS.map(k => [k, this.normalized[k]]));
        this.fill(await api().saveSettings(app().tenant?.id, row));
        app().toast('success', 'Notificaciones de la agencia guardadas', this.summary);
      } catch (e) { this.error = explain(e); app().toast('error', 'No se pudieron guardar las notificaciones', this.error); }
      this.busy = false;
    },
  };
}
document.addEventListener('alpine:init', () => window.Alpine.data('notifyAgency', notifyAgency));

register({
  id: 'notifications', label: 'Notificaciones', icon: 'bell', group: 'Agencia', order: 96, hidden: true,
  template: '/views/notifications.html', component: notificationsPanel,
  commands: () => instanceOf('notifications')?.commands() || [],
});
