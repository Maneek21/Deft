// The Deft phone apps show this web app and add `window.deftApp` (mobile/CONTRACT.md). Everything the page says to
// the app is here. In a browser deftApp() is null and nothing in this file does anything.
import { api, isSameWebSession, readStoredAccessToken } from '@/lib/api';
import { pushEndpointHash } from './browser-push';
import { appSessionEnded, callApp, deftApp, within, type DeftApp } from './deft-app-bridge';

export { deftApp, endAppSession } from './deft-app-bridge';

type AppSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
type AppPushState = { permission: 'granted' | 'denied' | 'prompt'; subscription: AppSubscription | null };
type PushDevice = { id: string; endpoint_hash: string };

const PUSH_CHANGED = 'deft-app:push-changed';
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
/** Long enough for a person to answer the phone's permission question. */
const ENABLE_MS = 120_000;
const REQUEST_MS = 10_000;
/** The longest the end of the session on the server waits for this device's removal. The page never waits. */
const SIGN_OUT_MS = 4_000;

/** Whose phone this is, as `user id:workspace id`. Null while either is not known. */
export function appPushAccount(user: { id: string } | null, org: { id: string } | null): string | null {
  return user && org ? `${user.id}:${org.id}` : null;
}

function appDeviceName(app: DeftApp): string {
  if (app.platform === 'android') return 'Android app';
  // An iPad's web view calls itself a Mac.
  return /iPad|Macintosh/.test(navigator.userAgent) ? 'iPad app' : 'iPhone app';
}

const pushState = (app: DeftApp) => callApp<AppPushState>(app, 'push.state');
const pushDisable = (app: DeftApp) => callApp(app, 'push.disable');
const pushEnable = (app: DeftApp, applicationServerKey: string) =>
  callApp<{ subscription: AppSubscription }>(app, 'push.enable', { applicationServerKey }, ENABLE_MS);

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

/** The person refused the phone's permission: the card has its own line for that. */
export const isPermissionRefusal = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'PERMISSION_DENIED';

// ── Whose device this is ─────────────────────────────────────────────────────
// The app keeps one subscription and does not know who is signed in. So the page remembers the account it made the
// subscription for: a new endpoint is saved again only for that account, and another person's is dropped. It stays
// remembered when a session ends without Sign out, and is forgotten by Sign out and Remove.
// Rows the server still has and should not are kept apart from it, each for the account that can remove it.

type OwnDevice = {
  /** `user id:workspace id`. */
  account: string;
  id: string;
  /** Null once somebody else's session made the app forget this account's subscription. */
  hash: string | null;
};
const OWN_DEVICE_KEY = 'deft-app-push';
const ROWS_TO_REMOVE_KEY = 'deft-app-push-remove';
const MAX_ROWS_TO_REMOVE = 10;

function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value) localStorage.setItem(key, JSON.stringify(value));
    else localStorage.removeItem(key);
  } catch {
    // Storage is refused: a changed token is then picked up only by Enable.
  }
}

const readOwnDevice = () => read<OwnDevice>(OWN_DEVICE_KEY);
const writeOwnDevice = (device: OwnDevice | null) => write(OWN_DEVICE_KEY, device);

function rowsToRemove(): OwnDevice[] {
  const rows = read<OwnDevice[]>(ROWS_TO_REMOVE_KEY);
  return Array.isArray(rows) ? rows : [];
}

function forgetRow(id: string): void {
  const rows = rowsToRemove();
  const left = rows.filter((row) => row.id !== id);
  if (left.length < rows.length) write(ROWS_TO_REMOVE_KEY, left.length ? left : null);
}

/** The oldest goes when there are too many. */
function removeLater(device: OwnDevice): void {
  write(ROWS_TO_REMOVE_KEY, [...rowsToRemove().filter((row) => row.id !== device.id), device].slice(-MAX_ROWS_TO_REMOVE));
}

/** This is the phone's device now. The row of the one before it, whoever's it was, is still to be removed. */
function rememberDevice(device: OwnDevice): void {
  const before = readOwnDevice();
  if (before && before.id !== device.id) removeLater(before);
  forgetRow(device.id);
  writeOwnDevice(device);
}

// One at a time, in order: a session's end or a sign-out still removing this device must not take the next person's
// subscription.
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = last.then(appSessionEnded).then(work);
  last = run.catch(() => undefined);
  return run;
}

async function removeRow(id: string): Promise<boolean> {
  const response = await api.fetch(`/api/push/${encodeURIComponent(id)}`, { method: 'DELETE', requestTimeoutMs: REQUEST_MS });
  return response.ok || response.status === 404;
}

/** Removes the rows this account has left behind on this phone. What fails is tried again at the next start. */
async function removeOldRows(account: string, session: string | null): Promise<void> {
  const signedIn = () => isSameWebSession(session, readStoredAccessToken());
  for (const row of rowsToRemove()) {
    if (row.account !== account || !signedIn()) continue;
    // "Not found" counts only when it was this account that asked.
    if (await removeRow(row.id).catch(() => false) && signedIn()) forgetRow(row.id);
  }
}

/** Saves the app's subscription for this account, and removes the row it replaces. */
async function saveSubscription(app: DeftApp, account: string, session: string | null, subscription: AppSubscription): Promise<void> {
  if (!isSameWebSession(session, readStoredAccessToken())) {
    await pushDisable(app);
    throw new Error('You have been signed out');
  }
  const response = await api.fetch('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify({ endpoint: subscription.endpoint, keys: subscription.keys, device_name: appDeviceName(app) }),
    requestTimeoutMs: REQUEST_MS,
  });
  const body = await response.json().catch(() => ({})) as { error?: string; device?: { id?: string } };
  if (!response.ok || !body.device?.id) throw new Error(body.error || 'Could not register this phone');
  rememberDevice({ account, id: body.device.id, hash: await pushEndpointHash(subscription.endpoint) });
  await removeOldRows(account, session);
}

type AppPushStatus = { permission: NotificationPermission; deviceId: string | null };
const permissionOf = (state: AppPushState): NotificationPermission => (state.permission === 'prompt' ? 'default' : state.permission);

/** What to show while this phone's subscription may be on its way to being renewed: its row as it is remembered. */
export async function rememberedAppPush(app: DeftApp, account: string | null): Promise<AppPushStatus> {
  const state = await pushState(app);
  const own = readOwnDevice();
  return { permission: permissionOf(state), deviceId: own && own.account === account ? own.id : null };
}

/** Somebody signed out here, and the app did not hear of it then. */
const signedOutOf = (hash: string) => rowsToRemove().some((row) => row.hash === hash);

/** The app's permission and this phone's own row among the person's devices. */
export function appPushStatus(app: DeftApp, account: string | null, devices: PushDevice[]): Promise<AppPushStatus> {
  return inTurn(async () => {
    const state = await pushState(app);
    const permission = permissionOf(state);
    if (!state.subscription) return { permission, deviceId: null };
    const hash = await pushEndpointHash(state.subscription.endpoint);
    const own = devices.find((device) => device.endpoint_hash === hash);
    if (own && account && !signedOutOf(hash)) rememberDevice({ account, id: own.id, hash });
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
    // Signed out meanwhile: the app has forgotten its keys already and is not asked for new ones.
    if (!isSameWebSession(session, readStoredAccessToken())) throw new Error('You have been signed out');
    const { subscription } = await pushEnable(app, applicationServerKey);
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

type ServerPush = { public_key?: unknown; devices?: PushDevice[] };
const serverPush = () => api.get('/api/push/status').then((response) => (response.ok ? response.json() : null)) as Promise<ServerPush | null>;

/** The app has a subscription and nobody's name is on it here: this account's if the server says so, else dropped. */
async function claimOrDrop(app: DeftApp, account: string, signedIn: () => boolean): Promise<void> {
  const { subscription } = await pushState(app);
  if (!subscription) return;
  const hash = await pushEndpointHash(subscription.endpoint);
  if (signedOutOf(hash)) { await pushDisable(app); return; }
  const devices = (await serverPush())?.devices;
  if (!Array.isArray(devices) || !signedIn()) return;
  const own = devices.find((device) => device.endpoint_hash === hash);
  if (own) rememberDevice({ account, id: own.id, hash });
  else await pushDisable(app);
}

async function bringUpToDate(app: DeftApp, account: string, session: string | null): Promise<void> {
  const signedIn = () => isSameWebSession(session, readStoredAccessToken());
  const own = readOwnDevice();
  if (!own) return claimOrDrop(app, account, signedIn);
  if (own.account !== account) {
    // Somebody else's session ended without a sign-out. Their messages must not be readable here any more.
    if (own.hash === null) return;
    await pushDisable(app);
    writeOwnDevice({ ...own, hash: null });
    return;
  }
  const state = await pushState(app);
  if (state.permission !== 'granted') return;
  let { subscription } = state;
  if (subscription && own.hash === null) {
    // Made while somebody else was signed in: its endpoint and keys are not used for this account.
    await pushDisable(app);
    subscription = null;
  }
  if (!subscription) {
    if (!signedIn()) return;
    const key = (await serverPush())?.public_key;
    if (typeof key !== 'string' || !signedIn()) return;
    ({ subscription } = await pushEnable(app, key));
  }
  if (await pushEndpointHash(subscription.endpoint) === own.hash) return;
  await saveSubscription(app, account, session, subscription);
}

/**
 * Brings the server up to date with the app's subscription, if this account turned notifications on here, and removes
 * the rows it left behind.
 */
export function refreshAppPush(app: DeftApp, account: string): Promise<void> {
  const session = readStoredAccessToken();
  return inTurn(async () => {
    try {
      await bringUpToDate(app, account, session);
    } finally {
      await removeOldRows(account, session);
    }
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
 * Signing out: the app forgets its keys at once, which needs no network; then this device is removed from the account.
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

  // Not in turn: what is still going on before it may wait for the network.
  const off = pushDisable(app);
  off.catch(() => undefined);
  const forgotten = inTurn(async () => {
    const own = readOwnDevice();
    if (own && session.account && own.account !== session.account) {
      // Left by someone before: it stays remembered for them.
      await off;
      writeOwnDevice({ ...own, hash: null });
      return;
    }
    if (own) {
      // First of all, so that notifications stay off here whatever fails below. A row that is not removed now goes
      // when its person signs in here again.
      removeLater(own);
      writeOwnDevice(null);
      if (own.account === session.account && await removeWithOldSession(own.id).catch(() => false)) forgetRow(own.id);
    }
    await off;
  });
  await within(forgotten, SIGN_OUT_MS).catch(() => undefined);
}
