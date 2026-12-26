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
  if (!subscription) return null;
  return pushEndpointHash(subscription.endpoint);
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
