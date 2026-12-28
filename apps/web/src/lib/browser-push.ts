import { api, isSamePerson, readStoredAccessToken, readStoredRefreshToken } from './api';
import { onSessionEnd, onSessionHeld, sessionHolder } from './session-local-data';

export async function activePushRegistration(serviceWorker: ServiceWorkerContainer, timeoutMs = 15_000) {
  await serviceWorker.register('/deft-sw.js');
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      serviceWorker.ready,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Notification service worker did not activate. Please try Enable again.')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
/** The hash the server keeps of an endpoint, and gives with each device. */
export async function pushEndpointHash(endpoint: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
type Held = { subscription: PushSubscription; hash: string };
/** The subscription this browser had when it was last read, null for none. Kept, so that a log out needs no wait to name it. */
let held: Held | null | undefined;

export async function currentPushDevice(
  serviceWorker: ServiceWorkerContainer,
  devices: Array<{ id: string; endpoint_hash: string }>,
) {
  const push = await readPush(serviceWorker);
  return push === null ? null : devices.find((device) => device.endpoint_hash === push.hash)?.id ?? null;
}

/** This browser's notification subscription with the hash Deft knows it by, or null when it has none. */
async function readPush(serviceWorker: ServiceWorkerContainer): Promise<Held | null> {
  return pushOf(await serviceWorker.getRegistration('/deft-sw.js'));
}

async function pushOf(registration: ServiceWorkerRegistration | undefined): Promise<Held | null> {
  const subscription = await registration?.pushManager.getSubscription();
  held = subscription ? { subscription, hash: await pushEndpointHash(subscription.endpoint) } : null;
  return held;
}

/** The hash for the browser the page is open in; undefined when that cannot be told. */
export async function thisBrowserPush(): Promise<string | null | undefined> {
  if (!pushSupported()) return null;
  try {
    return (await readPush(navigator.serviceWorker))?.hash ?? null;
  } catch {
    return undefined;
  }
}
// Another tab may have turned notifications on or off since.
if (typeof window !== 'undefined') window.addEventListener?.('focus', () => { void thisBrowserPush(); });

const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window;
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
/** How long a log out waits for all of this, and how long its request may take. */
const LOG_OUT_MS = 1200;
const REQUEST_MS = 3000;

/** The end of a subscription that is under way, however long it takes. */
let work: Promise<unknown> = Promise.resolve();

const storedToken = () => readStoredAccessToken() ?? readStoredRefreshToken();
/** Somebody is signed in, and not the person of `next`. */
const hasOther = (next: string | null) => {
  const stored = storedToken();
  return stored !== null && !(next && isSamePerson(stored, next));
};

/**
 * Ends the session of `refreshToken` on the server, and with it this browser's subscription. That token tells whose
 * they are, also when the access token has run out. Best effort: it leaves at once, and outlives the page.
 */
export async function revokeWebSessionBestEffort(
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = REQUEST_MS,
  endpoint_hash?: string,
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Not through `api`: by now nobody is signed in on this page.
    await fetchImpl(`${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001'}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken, endpoint_hash }),
      signal: controller.signal,
      keepalive: true,
    });
  } catch {
    // The page is signed out already.
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Ends the notifications of this browser and closes the ones it shows. With the refresh token of the sign-in that ends,
 * the server ends the subscription too, and the session (`session`: also when there is no subscription). Both requests
 * leave side by side before this returns, so neither waits for the other or for the page to stay open. Never fails,
 * and answers within LOG_OUT_MS: what is still under way then goes on by itself.
 * `next`: a token of the person who may be signed in meanwhile. The work stops when it is anybody else.
 */
export function endBrowserPush(refreshToken: string | null = null, { next = null, session = false }: { next?: string | null; session?: boolean } = {}): Promise<void> {
  const before = held;
  const told = refreshToken && (session || before) ? revokeWebSessionBestEffort(refreshToken, fetch, REQUEST_MS, before?.hash) : null;
  if (pushSupported()) {
    const [earlier, ended] = [work, before?.subscription.unsubscribe().catch(() => {})];
    if (before) held = null;
    work = Promise.all([earlier, ended]).then(() => endHere(refreshToken, next, before)).catch(() => {});
  }
  return Promise.race([Promise.all([told, work]), wait(LOG_OUT_MS)]).then(() => {});
}

/** Set by a sign-in in this tab until its person was told that notifications are off here. Does not say who. */
const JUST_SIGNED_IN = 'deft-just-signed-in';

/** Before `nextAccessToken` is stored: the notifications of whoever is signed in end, unless it is the same person. */
export function beginSignIn(nextAccessToken: string): void {
  const before = storedToken();
  if (before && !isSamePerson(before, nextAccessToken)) void endBrowserPush(readStoredRefreshToken(), { next: nextAccessToken });
  try { sessionStorage.setItem(JUST_SIGNED_IN, '1'); } catch { /* storage is refused: nobody is told */ }
}

/** `before`: the subscription that was known when this began. Another tab may have made one since. */
async function endHere(refreshToken: string | null, next: string | null, before?: Held | null): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration('/deft-sw.js');
  const push = await pushOf(registration);
  // With the next person signed in, another one than before may be theirs.
  if (push && !hasOther(next) && (next === null || !before || before.hash === push.hash)) {
    if (refreshToken && push.hash !== before?.hash) void revokeWebSessionBestEffort(refreshToken, fetch, REQUEST_MS, push.hash);
    held = null;
    await push.subscription.unsubscribe().catch(() => {});
  }
  for (const notice of await registration?.getNotifications() ?? []) notice.close();
}

/** The person this page has asked about, unless the answer never came. */
let checkedFor: string | undefined;
let checking: Promise<void> = Promise.resolve();

// Also when a page opens and nobody is signed in: the sign-in may have ended with no page open. While a session is
// stored, somebody is: keepOnlyPushOf decides then.
onSessionEnd(() => {
  checkedFor = undefined;
  if (!storedToken()) void endBrowserPush();
});
onSessionHeld((person) => {
  if (checkedFor === person || !pushSupported()) return;
  checkedFor = person;
  checking = keepOnlyPushOf(person);
});

/** One tab at a time turns notifications on, or ends those of the person before. */
const oneTabAtATime = <T>(run: () => Promise<T>): Promise<T> => (navigator.locks ? navigator.locks.request('deft-browser-push', run) as Promise<T> : run());

/** Whether the server says that the subscription is not this person's, in any workspace. Fails when it does not say. */
async function isSomebodyElses(hash: string): Promise<boolean> {
  const response = await api.fetch('/api/push/status', { requestTimeoutMs: 10_000 });
  const own: unknown = response.ok ? (await response.json()).own_endpoint_hashes : null;
  if (!Array.isArray(own)) throw new Error('no list');
  return !own.includes(hash);
}

/** Ends the subscription that the person before left in this browser. */
async function keepOnlyPushOf(person: string): Promise<void> {
  try {
    const push = await readPush(navigator.serviceWorker);
    if (push === null || sessionHolder() !== person || !await isSomebodyElses(push.hash)) return;
    // One that is being turned on in another tab reaches the server a moment after the browser has it.
    await wait(2000);
    await oneTabAtATime(async () => {
      // Asked only while this person is signed in: with nobody there, the refusal would be taken for the end of a sign-in.
      if (sessionHolder() !== person || !await isSomebodyElses(push.hash) || sessionHolder() !== person || (await readPush(navigator.serviceWorker))?.hash !== push.hash) return;
      void endBrowserPush(null, { next: storedToken() });
      await work;
    });
  } catch {
    // Asked again with the next sign-in check.
    if (checkedFor === person) checkedFor = undefined;
  }
}

/**
 * Whether the person who has just signed in is to hear that notifications are off in this browser: it allows them, the
 * server has them, and there is no subscription. Asked by the app for somebody whose own setting is on; true once.
 */
export async function takePushOffNotice(): Promise<boolean> {
  const signedIn = () => { try { return sessionStorage.getItem(JUST_SIGNED_IN) !== null; } catch { return false; } };
  if (!pushSupported() || !('Notification' in window) || Notification.permission !== 'granted' || !signedIn()) return false;
  const person = sessionHolder();
  // What the person before left goes first.
  await checking;
  await work;
  const push = await thisBrowserPush();
  if (push && !await isSomebodyElses(push).catch(() => true) && sessionHolder() === person) sessionStorage.removeItem(JUST_SIGNED_IN);
  if (push !== null || sessionHolder() !== person) return false;
  const response = await api.fetch('/api/push/status', { requestTimeoutMs: 10_000 }).catch(() => null);
  if (!response?.ok || (await response.json().catch(() => null))?.configured !== true) return false;
  if (sessionHolder() !== person || !signedIn()) return false;
  sessionStorage.removeItem(JUST_SIGNED_IN);
  return true;
}

/** This browser's subscription for the person signed in. The one that somebody else left here is ended, not taken over. */
async function ownSubscription({ pushManager }: ServiceWorkerRegistration, applicationServerKey: Uint8Array<ArrayBuffer>) {
  // Its real end, not only as long as a log out waits: it would end the new one.
  await work;
  const left = await readPush(navigator.serviceWorker);
  // When the server does not say whose it is, it stays.
  if (left && await isSomebodyElses(left.hash).catch(() => false)) await endHere(null, storedToken(), left);
  return await pushManager.getSubscription() ?? pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
}

/** Turns notifications on in this browser for the person signed in. A conflict is looked into once. */
export function subscribeBrowserPush(registration: ServiceWorkerRegistration, key: Uint8Array<ArrayBuffer>, deviceName: string): Promise<void> {
  return oneTabAtATime(async () => {
    for (let again = true; ; again = false) {
      const subscription = await ownSubscription(registration, key);
      held = { subscription, hash: await pushEndpointHash(subscription.endpoint) };
      const response = await api.post('/api/push/subscribe', { endpoint: subscription.endpoint, keys: subscription.toJSON().keys, device_name: deviceName });
      if (response.ok) return;
      const refusal = await response.json().catch(() => ({}));
      if (!again || refusal.code !== 'SUBSCRIPTION_CONFLICT') throw new Error(refusal.error || 'Could not register this browser');
    }
  });
}
