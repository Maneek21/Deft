import { api, isSamePerson, readStoredAccessToken, readStoredRefreshToken } from './api';
import { onSessionEnd } from './session-local-data';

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

type Held = { subscription: PushSubscription; hash: string };
/** The subscription this browser had when it was last read, null for none. Kept, so that a log out needs no wait to name it. */
let held: Held | null | undefined;

const pushSupported = () => typeof window !== 'undefined' && typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window;

async function hold(subscription: PushSubscription | null | undefined): Promise<Held | null> {
  if (!subscription) return held = null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subscription.endpoint));
  return held = { subscription, hash: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('') };
}

async function readPush(serviceWorker: ServiceWorkerContainer = navigator.serviceWorker): Promise<Held | null> {
  const registration = await serviceWorker.getRegistration('/deft-sw.js');
  return hold(await registration?.pushManager.getSubscription());
}

export async function currentPushDevice(
  serviceWorker: ServiceWorkerContainer,
  devices: Array<{ id: string; endpoint_hash: string }>,
) {
  const push = await readPush(serviceWorker);
  return devices.find((device) => device.endpoint_hash === push?.hash)?.id ?? null;
}

// When the page opens, and again later: another tab may have turned notifications on or off since.
if (pushSupported()) {
  const read = () => { void readPush().catch(() => {}); };
  read();
  window.addEventListener('focus', read);
}

/** How long a log out waits for all of this, and how long its request may take. */
const LOG_OUT_MS = 1200;
const REQUEST_MS = 3000;
/** How long a subscription the server does not know may still be on its way there from another tab. */
const ON_ITS_WAY_MS = 5000;
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

const storedToken = () => {
  // Storage is refused: nobody is signed in here.
  try { return readStoredAccessToken() ?? readStoredRefreshToken(); } catch { return null; }
};
const isStored = (person: string) => isSamePerson(storedToken() ?? '', person);

/** Ends the session of `refreshToken` on the server, and the subscription with that hash. Leaves at once and outlives the page. */
export async function revokeWebSessionBestEffort(
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = REQUEST_MS,
  endpoint_hash?: string,
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
  try {
    await fetchImpl(`${apiUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken, endpoint_hash }),
      signal: controller.signal,
      keepalive: true,
    });
  } catch {
    // Local logout has already completed; server revocation is best effort.
  } finally {
    clearTimeout(timeout);
  }
}

/** The end of subscriptions that is under way, however long it takes. */
let work: Promise<unknown> = Promise.resolve();

/**
 * Ends the notifications of this browser and closes the ones it shows; with the refresh token of the sign-in that ends,
 * on the server too, and the session with them (`session`: also when there is no subscription). Both leave before this
 * returns. Never fails, and answers within LOG_OUT_MS: what is still under way then goes on by itself.
 * `next`: a token of the person who may be signed in meanwhile. The work stops when it is anybody else.
 */
export function endBrowserPush(refreshToken: string | null = null, { next = null, session = false }: { next?: string | null; session?: boolean } = {}): Promise<void> {
  const before = held;
  const told = refreshToken && (session || before) ? revokeWebSessionBestEffort(refreshToken, fetch, REQUEST_MS, before?.hash) : null;
  if (pushSupported()) {
    const ended = before?.subscription.unsubscribe().catch(() => {});
    if (before) held = null;
    work = Promise.all([work, ended]).then(() => endHere(refreshToken, next, before)).catch(() => {});
  }
  return Promise.race([Promise.all([told, work]), wait(LOG_OUT_MS)]).then(() => {});
}

/** `before`: the subscription that was known when this began. None may mean that another tab has turned one on since. */
async function endHere(refreshToken: string | null, next: string | null, before?: Held | null): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration('/deft-sw.js');
  const push = await hold(await registration?.pushManager.getSubscription());
  if (storedToken() !== null && !(next && isStored(next))) return;
  // With the next person signed in, another one than before may be theirs.
  if (push && (next === null || !before || before.hash === push.hash)) {
    if (refreshToken && push.hash !== before?.hash) void revokeWebSessionBestEffort(refreshToken, fetch, REQUEST_MS, push.hash);
    held = null;
    await push.subscription.unsubscribe().catch(() => {});
  }
  for (const notice of await registration?.getNotifications() ?? []) notice.close();
}

/** Before `nextToken` is stored: the notifications of whoever is signed in end, unless it is the same person. */
export function endPushOfAnother(nextToken: string): void {
  if (storedToken() && !isStored(nextToken)) void endBrowserPush(readStoredRefreshToken(), { next: nextToken });
}

/** Whether this page has asked whose the subscription is. */
let checked = false;

// Also when a page opens and nobody is signed in: the sign-in may have ended with no page open.
onSessionEnd(() => {
  checked = false;
  if (!storedToken()) void endBrowserPush();
});

/** Whether the server says that the subscription is not this person's, in any workspace. Fails when it does not say. */
async function isSomebodyElses(hash: string): Promise<boolean> {
  const response = await api.fetch('/api/push/status', { requestTimeoutMs: 10_000 });
  const own: unknown = response.ok ? (await response.json()).own_endpoint_hashes : null;
  if (!Array.isArray(own)) throw new Error('no list');
  return !own.includes(hash);
}

/** Once the person signed in is known: ends the subscription that somebody before them left in this browser. */
export async function keepOnlyOwnPush(): Promise<void> {
  const person = storedToken();
  if (checked || !person || !pushSupported()) return;
  checked = true;
  try {
    const push = await readPush();
    if (!push || !isStored(person) || !await isSomebodyElses(push.hash)) return;
    await wait(ON_ITS_WAY_MS);
    // Asked only while this person is signed in: with nobody there, the refusal would be taken for the end of a sign-in.
    if (!isStored(person) || !await isSomebodyElses(push.hash) || (await readPush())?.hash !== push.hash || !isStored(person)) return;
    void endBrowserPush(null, { next: person });
  } catch {
    // Asked again with the next sign-in check.
    checked = false;
  }
}

/** Turns notifications on in this browser for the person signed in. What somebody else left here is ended, not taken over. */
export async function subscribeBrowserPush({ pushManager }: ServiceWorkerRegistration, applicationServerKey: Uint8Array<ArrayBuffer>, device_name: string): Promise<void> {
  const person = storedToken() ?? '';
  for (let again = true; ; again = false) {
    // Its real end, not only as long as a log out waits: it would end the new one.
    await work;
    const left = await readPush();
    // When the server does not say whose it is, it stays.
    if (left && await isSomebodyElses(left.hash).catch(() => false)) await endHere(null, person, left);
    const subscription = await pushManager.getSubscription() ?? await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    const own = await hold(subscription);
    // Signed out meanwhile: the server hears nothing of it.
    if (!isStored(person)) throw new Error('Could not register this browser');
    const response = await api.post('/api/push/subscribe', { endpoint: subscription.endpoint, keys: subscription.toJSON().keys, device_name });
    // Another tab that did not know of it yet may have ended it: once more then.
    if (response.ok && (!again || !isStored(person) || (await readPush())?.hash === own?.hash)) return;
    const refusal = response.ok ? null : await response.json().catch(() => ({}));
    if (refusal && (!again || refusal.code !== 'SUBSCRIPTION_CONFLICT')) throw new Error(refusal.error || 'Could not register this browser');
  }
}
