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
export async function currentPushDevice(
  serviceWorker: ServiceWorkerContainer,
  devices: Array<{ id: string; endpoint_hash: string }>,
) {
  const hash = await browserPushHash(serviceWorker);
  return hash === null ? null : devices.find((device) => device.endpoint_hash === hash)?.id ?? null;
}

/** What Deft knows this browser's notification subscription by, or null when it has none. */
async function browserPushHash(serviceWorker: ServiceWorkerContainer): Promise<string | null> {
  const registration = await serviceWorker.getRegistration('/deft-sw.js');
  const subscription = await registration?.pushManager.getSubscription();
  return subscription ? endpointHash(subscription) : null;
}

async function endpointHash({ endpoint }: PushSubscription): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The same for the browser the page is open in; undefined when that cannot be told. */
export async function thisBrowserPush(): Promise<string | null | undefined> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  try {
    return await browserPushHash(navigator.serviceWorker);
  } catch {
    return undefined;
  }
}

const pushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window;
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
/** How long the server has to answer when a person logs out, and how long the log out waits for all of this. */
const SERVER_MS = 1000;
const LOG_OUT_MS = 1200;

let ending: Promise<void> | null = null;

/** The person may close the page right after logging out: what waits for this still leaves with it. */
const pageHidden = () => new Promise<void>((resolve) => {
  window.addEventListener('pagehide', () => resolve(), { once: true });
  document.addEventListener('visibilitychange', () => resolve(), { once: true });
});

/**
 * Ends the notifications of this browser and closes the ones it shows. With the access token of the person logging
 * out, the server forgets the subscription first. Never fails, and answers within LOG_OUT_MS, or at once when the page
 * is hidden or closed: what is still under way then goes on by itself.
 */
export function endBrowserPush(accessToken: string | null = null): Promise<void> {
  if (!pushSupported()) return Promise.resolve();
  ending ??= Promise.race([endHere(accessToken).catch(() => {}), wait(LOG_OUT_MS), pageHidden()]).finally(() => { ending = null; });
  return ending;
}

/** Before `nextAccessToken` is stored over a sign-in: that person's notifications end, unless it is the same person. */
export function endPushOfPersonBefore(nextAccessToken: string): void {
  const before = readStoredAccessToken();
  if (before && !isSamePerson(before, nextAccessToken)) void endBrowserPush(before);
}

async function endHere(accessToken: string | null): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration('/deft-sw.js');
  if (!registration) return;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription && accessToken) {
    // Not through `api`: by now nobody is signed in on this page.
    await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001'}/api/push/unsubscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ endpoint_hash: await endpointHash(subscription) }),
      signal: AbortSignal.timeout(SERVER_MS),
      keepalive: true,
    }).catch(() => {});
  }
  await subscription?.unsubscribe().catch(() => {});
  for (const notice of await registration.getNotifications()) notice.close();
}

/** The person this page has asked about, unless the answer never came. */
let checkedFor: string | undefined;

// Also when a page opens and nobody is signed in: the sign-in may have ended with no page open. While a session is
// stored, somebody is: keepOnlyPushOf decides then.
onSessionEnd(() => {
  checkedFor = undefined;
  if (!readStoredAccessToken() && !readStoredRefreshToken()) void endBrowserPush();
});
onSessionHeld((person) => { void keepOnlyPushOf(person).catch(() => {}); });

/** Whether the server says that the subscription is not this person's, in any workspace. Fails when it does not say. */
async function isSomebodyElses(hash: string): Promise<boolean> {
  const response = await api.fetch('/api/push/status', { requestTimeoutMs: 10_000 });
  const own: unknown = response.ok ? (await response.json()).own_endpoint_hashes : null;
  if (!Array.isArray(own)) throw new Error('no list');
  return !own.includes(hash);
}

/** Ends the subscription that the person before left in this browser. */
async function keepOnlyPushOf(person: string): Promise<void> {
  if (checkedFor === person || !pushSupported()) return;
  checkedFor = person;
  try {
    const hash = await browserPushHash(navigator.serviceWorker);
    if (hash === null || !await isSomebodyElses(hash)) return;
    // One that is being turned on in another tab reaches the server a moment after the browser has it.
    await wait(2000);
    if (!await isSomebodyElses(hash) || sessionHolder() !== person || await browserPushHash(navigator.serviceWorker) !== hash) return;
    await endBrowserPush();
  } catch {
    // Asked again with the next sign-in check.
    if (checkedFor === person) checkedFor = undefined;
  }
}

/** This browser's subscription for the person signed in. The one that somebody else left here is ended, not taken over. */
async function ownSubscription({ pushManager }: ServiceWorkerRegistration, applicationServerKey: Uint8Array<ArrayBuffer>) {
  await ending;
  const left = await pushManager.getSubscription();
  // When the server does not say whose it is, it stays.
  if (left && await isSomebodyElses(await endpointHash(left)).catch(() => false)) await endHere(null);
  return await pushManager.getSubscription() ?? pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
}

/** Turns notifications on in this browser for the person signed in. A conflict is looked into once. */
export async function subscribeBrowserPush(registration: ServiceWorkerRegistration, key: Uint8Array<ArrayBuffer>, deviceName: string): Promise<void> {
  for (let again = true; ; again = false) {
    const subscription = await ownSubscription(registration, key);
    const response = await api.post('/api/push/subscribe', { endpoint: subscription.endpoint, keys: subscription.toJSON().keys, device_name: deviceName });
    if (response.ok) return;
    const refusal = await response.json().catch(() => ({}));
    if (!again || refusal.code !== 'SUBSCRIPTION_CONFLICT') throw new Error(refusal.error || 'Could not register this browser');
  }
}
