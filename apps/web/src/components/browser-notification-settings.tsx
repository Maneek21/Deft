'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { BellRing, Check, Monitor, Send, Smartphone, Trash2 } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { activePushRegistration, currentPushDevice } from '@/lib/browser-push';
import { appPushAccount, appPushErrorText, appPushStatus, deftApp, enableAppPush, isAppDevice, isPermissionRefusal, onAppPushChanged, refreshAppPush, rememberedAppPush, removeAppDevice } from '@/lib/deft-app';
import { MESSAGE_TEXT_LABEL, messageTextSetting } from '@/lib/push-message-text';

type PushPreferences = {
  enabled: boolean;
  email: boolean;
  chat: boolean;
  tasks: boolean;
  approvals: boolean;
  calendar: boolean;
  agents: boolean;
  quiet_hours: { enabled: boolean; start: string; end: string };
  message_previews?: boolean;
};

type Device = {
  id: string;
  endpoint_hash: string;
  device_name: string | null;
  user_agent: string | null;
  last_used_at: string | null;
  created_at: string;
};

const DEFAULT_PUSH: PushPreferences = {
  enabled: false,
  email: false,
  chat: true,
  tasks: true,
  approvals: true,
  calendar: true,
  agents: true,
  quiet_hours: { enabled: false, start: '22:00', end: '08:00' },
};

const CATEGORIES: Array<{ key: keyof Pick<PushPreferences, 'email' | 'chat' | 'tasks' | 'approvals' | 'calendar' | 'agents'>; label: string }> = [
  { key: 'email', label: 'Email' },
  { key: 'chat', label: 'Chat' },
  { key: 'tasks', label: 'Tasks' },
  { key: 'approvals', label: 'Approvals' },
  { key: 'calendar', label: 'Calendar' },
  { key: 'agents', label: 'Agents' },
];

/** `permission`: says again what the line about a refused permission says. */
type Message = { text: string; error?: boolean; permission?: boolean };

function decodeApplicationKey(value: string) {
  const padding = '='.repeat((4 - value.length % 4) % 4);
  const decoded = atob((value + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

function browserLabel() {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'Microsoft Edge';
  if (/Chrome\//.test(ua)) return 'Google Chrome';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'This browser';
}

// Buttons and chips are one height, the shared button's (.deft-btn: 32px, also under a finger). The two time fields and
// the remove icon keep 44px on touch and narrow screens.
// The action buttons are the page's own secondary button: Settings, Profile draws "Set DND" the same way.
// One width for both times: 112px. Under 640px they share their row's width equally, up to that 112px, so on a
// phone narrower than 390px they shrink together instead of wrapping or pushing the page wider (a width of zero
// with flex-1 keeps them out of the row's minimum width). The browser's clock button is left out there so the
// digits keep their room; a tap on the field opens the picker on a phone.
// The cap is marked important because Settings gives every input `max-width: 100%` with a more specific rule.
// The times are the height of the buttons beside them, not the 36px of a form field, on every screen size.
const TIME_SIZE = `deft-input h-8 min-h-8! max-[720px]:h-11 max-[720px]:min-h-11! pointer-coarse:h-11 pointer-coarse:min-h-11! px-2! text-[13px] leading-none [color-scheme:light] dark:[color-scheme:dark] w-0 max-w-[7rem]! flex-1 sm:w-[7rem] sm:flex-none max-sm:[&::-webkit-calendar-picker-indicator]:hidden`;

export function BrowserNotificationSettings() {
  const { user, org, refreshUser } = useAuth();
  const [preferences, setPreferences] = useState<PushPreferences>(DEFAULT_PUSH);
  const [configured, setConfigured] = useState(false);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [workspacePreviews, setWorkspacePreviews] = useState(false);
  const [mailAlerts, setMailAlerts] = useState(false);
  const [devices, setDevices] = useState<Device[]>([]);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('default');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);

  // Inside the Deft phone app the app takes the place of the browser's service worker (lib/deft-app.ts).
  const app = useMemo(() => deftApp(), []);
  const account = appPushAccount(user, org);
  const supported = useMemo(() => app !== null || (typeof window !== 'undefined'
    && 'Notification' in window
    && 'serviceWorker' in navigator
    && 'PushManager' in window), [app]);

  // Answers can come in another order than they were asked for: one that is older than what is shown is dropped.
  const loads = useRef({ asked: 0, shown: 0 });
  /** How many renewals of this phone's subscription are under way. */
  const renewing = useRef(0);

  /** Inside the app: whose card this is. What was started for somebody else, or before it closed, shows nothing. */
  const shownFor = useRef<string | null | undefined>(undefined);

  const loadStatus = async () => {
    // Without a session the answer is 401, and that would send a page nobody is signed in on to "session expired".
    if (app && (!account || shownFor.current !== account)) return;
    const load = ++loads.current.asked;
    // The devices asked for now may lack the row a renewal is about to make.
    const renewed = renewing.current > 0;
    const response = await api.get('/api/push/status');
    if (!response.ok) return;
    const body = await response.json();
    // Before the list is shown: without it nobody could tell this phone's own row from the others.
    const status = app
      ? await (renewed ? rememberedAppPush(app, account) : appPushStatus(app, account, body.devices ?? [])).catch(() => null)
      : null;
    if (load < loads.current.shown) return;
    loads.current.shown = load;
    setConfigured(Boolean(body.configured));
    setPublicKey(typeof body.public_key === 'string' ? body.public_key : null);
    setWorkspacePreviews(body.message_previews === true);
    setMailAlerts(body.mail_alerts !== false);
    setDevices(Array.isArray(body.devices) ? body.devices : []);
    if (app) {
      if (status) setPermission(status.permission);
      setCurrentDeviceId(status?.deviceId ?? null);
      return;
    }
    const current = supported ? await currentPushDevice(navigator.serviceWorker, body.devices ?? []).catch(() => null) : null;
    if (load === loads.current.shown) setCurrentDeviceId(current);
  };

  /** Shows what is known, then saves a new push address if the phone has one and shows this phone's new row. */
  const refreshInApp = async () => {
    if (!app || !account) return;
    renewing.current += 1;
    void loadStatus();
    await refreshAppPush(app, account).catch(() => undefined);
    renewing.current -= 1;
    await loadStatus();
  };

  useEffect(() => {
    setPreferences({
      ...DEFAULT_PUSH,
      ...(user?.notification_preferences?.push ?? {}),
      quiet_hours: {
        ...DEFAULT_PUSH.quiet_hours,
        ...(user?.notification_preferences?.push?.quiet_hours ?? {}),
      },
    });
  }, [user?.notification_preferences?.push]);

  useEffect(() => {
    if (app) return;
    setPermission(supported ? Notification.permission : 'unsupported');
    void loadStatus();
  }, [supported]);

  useEffect(() => {
    if (!app) return;
    shownFor.current = account;
    void refreshInApp();
    // Whoever is here next does not see this person's devices, nor an answer still on its way.
    return () => {
      shownFor.current = undefined;
      loads.current.shown = ++loads.current.asked;
      setDevices([]);
      setCurrentDeviceId(null);
      setMessage(null);
    };
  }, [app, account]);

  useEffect(() => {
    if (!app) return;
    const stop = onAppPushChanged(() => { void refreshInApp(); });
    // Back from the phone's own settings, where the permission may have changed.
    const shown = () => { if (!document.hidden) void loadStatus(); };
    document.addEventListener('visibilitychange', shown);
    return () => { stop?.(); document.removeEventListener('visibilitychange', shown); };
  }, [app, account]);

  const savePreferences = async (next: PushPreferences) => {
    setPreferences(next);
    const response = await api.patch('/api/auth/me', { notification_preferences: { push: next } });
    if (!response.ok) throw new Error('Could not save notification preferences');
    await refreshUser();
  };

  const enable = async () => {
    if (!supported || !configured || !publicKey) return;
    setBusy(true);
    setMessage(null);
    try {
      const nextPermission = await Notification.requestPermission();
      setPermission(nextPermission);
      if (nextPermission !== 'granted') throw new Error('Browser permission was not granted');
      const registration = await activePushRegistration(navigator.serviceWorker);
      const existing = await registration.pushManager.getSubscription();
      const subscription = existing ?? await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: decodeApplicationKey(publicKey),
      });
      const json = subscription.toJSON();
      const response = await api.post('/api/push/subscribe', {
        endpoint: subscription.endpoint,
        keys: json.keys,
        device_name: browserLabel(),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not register this browser');
      await savePreferences({ ...preferences, enabled: true });
      await loadStatus();
      setMessage({ text: 'Browser notifications enabled' });
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'Could not enable browser notifications', error: true });
    } finally {
      setBusy(false);
    }
  };

  const enableInApp = async () => {
    if (!app || !account || !configured || !publicKey) return;
    // A late answer says nothing to the next person.
    const say = (next: Message) => { if (shownFor.current === account) setMessage(next); };
    setBusy(true);
    setMessage(null);
    try {
      await enableAppPush(app, account, publicKey);
      await savePreferences({ ...preferences, enabled: true });
      say({ text: 'Notifications enabled' });
    } catch (error) {
      say({ text: appPushErrorText(error), error: true, permission: isPermissionRefusal(error) });
    } finally {
      await loadStatus().catch(() => undefined);
      setBusy(false);
    }
  };

  const update = async (next: PushPreferences) => {
    setBusy(true);
    setMessage(null);
    try {
      await savePreferences(next);
      setMessage({ text: 'Preferences saved' });
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : 'Could not save preferences', error: true });
    } finally {
      setBusy(false);
    }
  };

  const messageText = messageTextSetting(preferences, workspacePreviews);

  const removeDevice = async (id: string) => {
    setBusy(true);
    try {
      if (app && account && (id === currentDeviceId || isAppDevice(account, id))) {
        if (await removeAppDevice(app, account, id).catch(() => false)) await loadStatus();
        return;
      }
      const response = await api.delete(`/api/push/${id}`);
      if (response.ok) await loadStatus();
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const response = await api.post('/api/push/test');
      const body = await response.json().catch(() => ({}));
      setMessage(response.ok && body.sent > 0 ? { text: 'Test notification sent' } : { text: body.error || 'No registered device received the test', error: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 rounded-2xl p-4" style={{ background: 'var(--surface-container-low)', border: '1px solid var(--ghost-border)' }}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg" style={{ background: 'var(--surface-container)', color: 'var(--primary)' }}>
            <BellRing size={17} />
          </div>
          <div>
            <h4 className="text-[13px] font-semibold text-[var(--on-surface)]">{app ? 'Phone notifications' : 'Browser notifications'}</h4>
            <p className="mt-0.5 text-[11px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
              Only time-sensitive work leaves Deft. Every alert opens the source item.
            </p>
          </div>
        </div>
        {preferences.enabled && currentDeviceId && permission === 'granted' ? (
          <span data-enabled-badge className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium leading-none" style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }}>
            <Check size={13} /> Enabled
          </span>
        ) : (
          <button type="button" onClick={app ? enableInApp : enable} disabled={busy || !supported || !configured || permission === 'denied'} aria-busy={busy || undefined} className="deft-btn deft-btn-primary">
            <BellRing size={13} /> Enable
          </button>
        )}
      </div>

      {!supported && <p className="text-[11px]" style={{ color: 'var(--status-review-fg)' }}>This browser does not support Web Push.</p>}
      {supported && !configured && <p className="text-[11px]" style={{ color: 'var(--status-review-fg)' }}>Your Deft administrator has not configured {app ? 'notifications' : 'browser notifications'} yet.</p>}
      {supported && configured && permission === 'denied' && <p className="text-[11px]" style={{ color: 'var(--danger)' }}>{app
        ? 'Notifications are off for Deft in this phone’s settings. Allow them there, then come back.'
        : 'Notifications are blocked in browser settings. Allow them there, then reload this page.'}</p>}

      {preferences.enabled && (
        <>
          <div className="flex flex-wrap gap-2">
            {/* No Email where nothing can tell this person about new mail. What was chosen before is kept. */}
            {CATEGORIES.filter((category) => category.key !== 'email' || mailAlerts).map((category) => (
              <button key={category.key} type="button" disabled={busy} aria-pressed={preferences[category.key]} onClick={() => void update({ ...preferences, [category.key]: !preferences[category.key] })} className="deft-btn" style={preferences[category.key]
                ? { background: 'var(--bg-active)', color: 'var(--primary)', borderColor: 'var(--primary-container)' }
                : { background: 'var(--surface-container)', color: 'var(--on-surface-variant)', borderColor: 'var(--outline-variant)' }}>
                {/* On is told apart by more than colour: a tick, and an accent border. */}
                {preferences[category.key] && <Check size={12} aria-hidden="true" />}{category.label}
              </button>
            ))}
          </div>
          {messageText.shown && (
            <div className="rounded-lg p-2 sm:p-3" style={{ background: 'var(--surface-container)', border: '1px solid var(--ghost-border)' }}>
              <label className="deft-control deft-control-sm flex items-center gap-2 text-[12px] font-medium" style={{ color: 'var(--on-surface)' }}>
                <input type="checkbox" className="h-4 w-4 shrink-0" checked={messageText.checked} disabled={busy} onChange={(event) => void update({ ...preferences, message_previews: event.target.checked })} /> {MESSAGE_TEXT_LABEL}
              </label>
              <p className="mt-1 text-[11px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
                Off: a chat alert says who wrote and where, not what.
              </p>
            </div>
          )}
          {/* At phone width the times take their own row under the label. They never split: one row, one width each,
              and they shrink together before anything wraps. */}
          <div className="flex flex-col gap-2 rounded-lg p-2 sm:flex-row sm:items-center sm:gap-3 sm:p-3" style={{ background: 'var(--surface-container)', border: '1px solid var(--ghost-border)' }}>
            <label className="deft-control deft-control-sm flex items-center gap-2 text-[12px] font-medium" style={{ color: 'var(--on-surface)' }}>
              <input type="checkbox" className="h-4 w-4 shrink-0" checked={preferences.quiet_hours.enabled} onChange={(event) => void update({ ...preferences, quiet_hours: { ...preferences.quiet_hours, enabled: event.target.checked } })} /> Quiet hours
            </label>
            <div className="flex w-full min-w-0 flex-nowrap items-center gap-2 sm:w-auto">
              <input type="time" aria-label="Quiet hours start" value={preferences.quiet_hours.start} disabled={!preferences.quiet_hours.enabled || busy} onChange={(event) => setPreferences({ ...preferences, quiet_hours: { ...preferences.quiet_hours, start: event.target.value } })} onBlur={() => void update(preferences)} className={TIME_SIZE} />
              <span className="shrink-0 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>to</span>
              <input type="time" aria-label="Quiet hours end" value={preferences.quiet_hours.end} disabled={!preferences.quiet_hours.enabled || busy} onChange={(event) => setPreferences({ ...preferences, quiet_hours: { ...preferences.quiet_hours, end: event.target.value } })} onBlur={() => void update(preferences)} className={TIME_SIZE} />
            </div>
          </div>
          <div className="space-y-2">
            {devices.map((device) => (
              <div key={device.id} className="flex items-center justify-between gap-3 text-[12px]">
                <span className="inline-flex min-w-0 items-center gap-2" style={{ color: 'var(--on-surface-variant)' }}>{/ app$/.test(device.device_name ?? '') ? <Smartphone size={13} aria-hidden="true" className="shrink-0" /> : <Monitor size={13} aria-hidden="true" className="shrink-0" />}<span className="truncate">{device.device_name || 'Browser device'}</span></span>
                <button type="button" onClick={() => void removeDevice(device.id)} disabled={busy} aria-label="Remove device" className="deft-icon-button shrink-0"><Trash2 size={13} /></button>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={test} disabled={busy || devices.length === 0} className="deft-btn deft-btn-secondary"><Send size={12} /> Send test</button>
            <button type="button" onClick={() => void update({ ...preferences, enabled: false })} disabled={busy} className="deft-btn deft-btn-secondary">Pause alerts</button>
          </div>
        </>
      )}
      {/* A refused permission has its own line above while it lasts. */}
      {message && !(message.permission && permission === 'denied') && <p role={message.error ? 'alert' : 'status'} className="text-[11px]" style={{ color: message.error ? 'var(--danger)' : 'var(--on-surface-variant)' }}>{message.text}</p>}
    </div>
  );
}
