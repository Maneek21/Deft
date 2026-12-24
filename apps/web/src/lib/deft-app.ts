// The Deft phone apps show this web app and add `window.deftApp` (mobile/CONTRACT.md). Everything the page says to
// the app is here. In a browser deftApp() is null and nothing in this file does anything.
import { api, isSameWebSession, readStoredAccessToken } from '@/lib/api';
import { pushEndpointHash } from './browser-push';

export interface DeftApp {
  version: 1;
  platform: 'ios' | 'android';
  /** Rejects with `{ code, message }`. */
  call(method: string, params?: object): Promise<unknown>;
}

type AppSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
type AppPushState = { permission: 'granted' | 'denied' | 'prompt'; subscription: AppSubscription | null };
type PushDevice = { id: string; endpoint_hash: string };

declare global {
  interface Window { deftApp?: DeftApp }
}

const PUSH_CHANGED = 'deft-app:push-changed';
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
const CALL_MS = 5_000;
/** Long enough for a person to answer the phone's permission question. */
const ENABLE_MS = 120_000;
const REQUEST_MS = 10_000;
/** The longest the end of the session on the server waits for this device's removal. The page never waits. */
const SIGN_OUT_MS = 4_000;

export function deftApp(): DeftApp | null {
  if (typeof window === 'undefined') return null;
  const app = window.deftApp;
  return app?.version === 1 && typeof app.call === 'function' ? app : null;
}

function appDeviceName(app: DeftApp): string {
  if (app.platform === 'android') return 'Android app';
  // An iPad's web view calls itself a Mac.
  return /iPad|Macintosh/.test(navigator.userAgent) ? 'iPad app' : 'iPhone app';
}

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The Deft app did not answer. Try again.')), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

const pushState = (app: DeftApp) => within(app.call('push.state') as Promise<AppPushState>, CALL_MS);
const pushDisable = (app: DeftApp) => within(app.call('push.disable'), CALL_MS);

const PUSH_ERRORS: Record<string, string> = {
  PERMISSION_DENIED: 'Could not enable notifications: they are not allowed on this phone',
  PUSH_UNAVAILABLE: 'Could not enable notifications: this phone cannot receive them',
  RELAY_FAILED: 'Could not reach the notification service. Try again in a moment.',
};

/** What to tell the person when the app or the server refused. */
export function appPushErrorText(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === 'string') return PUSH_ERRORS[code] ?? 'Could not enable notifications';
  return typeof message === 'string' && message ? message : 'Could not enable notifications';
}

// ── Whose device this is ─────────────────────────────────────────────────────
// The app keeps one subscription and does not know who is signed in. So the page remembers the account it made the
// subscription for: a new endpoint is saved again only for that account, and another person's is dropped.

type OwnDevice = {
  /** `user id:workspace id`. */
  account: string;
  id: string;
  /** Null once the app forgot the subscription and only the server's row is still to be removed. */
  hash: string | null;
};
const OWN_DEVICE_KEY = 'deft-app-push';

function readOwnDevice(): OwnDevice | null {
  try {
    return JSON.parse(localStorage.getItem(OWN_DEVICE_KEY) ?? 'null') as OwnDevice | null;
  } catch {
    return null;
  }
}

function writeOwnDevice(device: OwnDevice | null): void {
  try {
    if (device) localStorage.setItem(OWN_DEVICE_KEY, JSON.stringify(device));
    else localStorage.removeItem(OWN_DEVICE_KEY);
  } catch {
    // Storage is refused: a changed token is then picked up only by Enable.
  }
}

// One at a time, in order: a sign-out still removing this device must not take the next person's subscription.
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = last.then(work);
  last = run.catch(() => undefined);
  return run;
}

async function removeRow(id: string): Promise<boolean> {
  const response = await api.fetch(`/api/push/${encodeURIComponent(id)}`, { method: 'DELETE', requestTimeoutMs: REQUEST_MS });
  return response.ok || response.status === 404;
}

/** Saves the app's subscription for this account, and removes the row it replaces. */
async function saveSubscription(app: DeftApp, account: string, session: string | null, subscription: AppSubscription): Promise<void> {
  if (!isSameWebSession(session, readStoredAccessToken())) throw new Error('You have been signed out');
  const response = await api.fetch('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify({ endpoint: subscription.endpoint, keys: subscription.keys, device_name: appDeviceName(app) }),
    requestTimeoutMs: REQUEST_MS,
  });
  const body = await response.json().catch(() => ({})) as { error?: string; device?: { id?: string } };
  if (!response.ok || !body.device?.id) throw new Error(body.error || 'Could not register this phone');
  const before = readOwnDevice();
  writeOwnDevice({ account, id: body.device.id, hash: await pushEndpointHash(subscription.endpoint) });
  if (before?.account === account && before.id !== body.device.id) await removeRow(before.id).catch(() => false);
}

/** The app's permission and this phone's own row among the person's devices. */
export function appPushStatus(app: DeftApp, account: string | null, devices: PushDevice[]): Promise<{ permission: NotificationPermission; deviceId: string | null }> {
  return inTurn(async () => {
    const state = await pushState(app);
    const permission = state.permission === 'prompt' ? 'default' : state.permission;
    if (!state.subscription) return { permission, deviceId: null };
    const hash = await pushEndpointHash(state.subscription.endpoint);
    const own = devices.find((device) => device.endpoint_hash === hash);
    if (own && account) writeOwnDevice({ account, id: own.id, hash });
    return { permission, deviceId: own?.id ?? null };
  });
}

/** Asks for permission, makes this phone's subscription and saves it. Rejects with the app's error or the server's. */
export function enableAppPush(app: DeftApp, account: string, applicationServerKey: string): Promise<void> {
  const session = readStoredAccessToken();
  return inTurn(async () => {
    const { subscription: existing } = await pushState(app);
    if (existing) {
      const own = readOwnDevice();
      // Left by someone who signed in here before: its endpoint and keys are never used for this person.
      if (own?.account !== account || own.hash !== await pushEndpointHash(existing.endpoint)) await pushDisable(app);
    }
    const { subscription } = await within(app.call('push.enable', { applicationServerKey }) as Promise<{ subscription: AppSubscription }>, ENABLE_MS);
    await saveSubscription(app, account, session, subscription);
  });
}

/** Removes this phone's own row, then makes the app forget its keys. False when the server did not remove it. */
export function removeAppDevice(app: DeftApp, id: string): Promise<boolean> {
  return inTurn(async () => {
    if (!await removeRow(id)) return false;
    writeOwnDevice(null);
    await pushDisable(app).catch(() => undefined);
    return true;
  });
}

/** Brings the server up to date with the app's subscription, if this account turned notifications on here. */
export function refreshAppPush(app: DeftApp, account: string): Promise<void> {
  const session = readStoredAccessToken();
  return inTurn(async () => {
    const own = readOwnDevice();
    if (!own) return;
    if (own.account !== account) {
      // Somebody else's session ended without a sign-out. Their messages must not be readable here any more.
      if (own.hash === null) return;
      await pushDisable(app);
      writeOwnDevice({ ...own, hash: null });
      return;
    }
    if (own.hash === null) {
      // Signed out here before, and the server did not hear of it then.
      if (await removeRow(own.id)) writeOwnDevice(null);
      return;
    }
    const state = await pushState(app);
    if (state.permission !== 'granted') return;
    let { subscription } = state;
    if (!subscription) {
      const status = await api.get('/api/push/status').then((response) => (response.ok ? response.json() : null)) as { public_key?: unknown } | null;
      if (typeof status?.public_key !== 'string') return;
      ({ subscription } = await within(app.call('push.enable', { applicationServerKey: status.public_key }) as Promise<{ subscription: AppSubscription }>, ENABLE_MS));
    }
    if (await pushEndpointHash(subscription!.endpoint) === own.hash) return;
    await saveSubscription(app, account, session, subscription!);
  });
}

/** Hears that the phone's device token changed. Returns the stop function; does nothing in a browser. */
export function onAppPushChanged(listener: () => void): (() => void) | undefined {
  if (!deftApp()) return undefined;
  window.addEventListener(PUSH_CHANGED, listener);
  return () => window.removeEventListener(PUSH_CHANGED, listener);
}

/** For the signed-in shell: catches up once, then on every change of the device token. */
export function keepAppPushCurrent(account: string | null): (() => void) | undefined {
  const app = deftApp();
  if (!app || !account) return undefined;
  // What fails here is tried again at the next change or the next start.
  const refresh = () => { void refreshAppPush(app, account).catch(() => undefined); };
  refresh();
  return onAppPushChanged(refresh);
}

/**
 * Signing out: removes this device from the account, then makes the app forget its keys, also when the removal fails.
 * The page's session is already gone, so this uses the one it had. Never rejects, and settles within SIGN_OUT_MS; what
 * is not done by then goes on without anyone waiting.
 */
export async function forgetAppDevice(app: DeftApp, session: { account: string | null; accessToken: string | null; refreshToken: string | null }): Promise<void> {
  const send = (path: string, method: string, headers: Record<string, string>, body?: string) =>
    fetch(`${API_URL}${path}`, { method, headers, body, keepalive: true, signal: AbortSignal.timeout(3_000) });

  const removeWithOldSession = async (id: string): Promise<boolean> => {
    const remove = (token: string | null) => send(`/api/push/${encodeURIComponent(id)}`, 'DELETE', { Authorization: `Bearer ${token}` });
    let response = session.accessToken ? await remove(session.accessToken) : null;
    if ((!response || response.status === 401) && session.refreshToken) {
      // An access token lasts minutes, so a phone picked up again often has an old one.
      const renewed = await send('/api/auth/refresh', 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({ refreshToken: session.refreshToken }));
      if (renewed.ok) response = await remove((await renewed.json() as { accessToken: string }).accessToken);
    }
    return Boolean(response && (response.ok || response.status === 404));
  };

  const forgotten = inTurn(async () => {
    const own = readOwnDevice();
    // Only this person's own: a row left by someone before stays remembered for them.
    const removed = !own || (own.account === session.account && await removeWithOldSession(own.id).catch(() => false));
    await pushDisable(app);
    // Not removed: the row is remembered, and goes when its person signs in here again.
    writeOwnDevice(own && !removed ? { ...own, hash: null } : null);
  });
  await within(forgotten, SIGN_OUT_MS).catch(() => undefined);
}
