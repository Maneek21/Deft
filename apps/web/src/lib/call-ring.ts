import type { HuddleRing } from '@/hooks/use-huddle';

/** The last call that rang here, for the other tabs. */
const RANG_KEY = 'deft-call-rang';
const ICON = '/brand/deft-icon.png';
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** A short two-tone chime. False when this page may not play sound, as before the first press in it. */
async function playChime(): Promise<boolean> {
  try {
    const ctx = new AudioContext();
    if (ctx.state !== 'running') await Promise.race([ctx.resume(), wait(250)]);
    if ((ctx.state as AudioContextState) !== 'running') {
      void ctx.close().catch(() => {});
      return false;
    }
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    const start = ctx.currentTime;
    gain.gain.setValueAtTime(0.15, start);
    for (const [frequency, at] of [[440, 0], [554, 0.2]] as const) {
      const tone = ctx.createOscillator();
      tone.type = 'sine';
      tone.frequency.value = frequency;
      tone.connect(gain);
      tone.start(start + at);
      tone.stop(start + at + 0.12);
    }
    gain.gain.setValueAtTime(0.15, start + 0.3);
    gain.gain.linearRampToValueAtTime(0, start + 0.4);
    setTimeout(() => ctx.close().catch(() => {}), 500);
    return true;
  } catch {
    return false;
  }
}

/** One tab at a time, until one of them has rung for this call. */
async function onceInThisBrowser(huddleId: string, ring: () => Promise<boolean>): Promise<void> {
  if (!navigator.locks) { await ring(); return; }
  await navigator.locks.request('deft-call-ring', async () => {
    if (localStorage.getItem(RANG_KEY) === huddleId) return;
    if (!await ring()) return;
    localStorage.setItem(RANG_KEY, huddleId);
    // The other tabs read it a moment later.
    await wait(100);
  });
}

/**
 * Rings for a call once in this browser: a chime, and an alert when Deft is not in front. The server sends an alert of
 * the same call (apps/api/src/lib/web-push.ts) with the same tag. Both are shown by public/deft-sw.js's registration,
 * so one takes the other's place without a sound, and the worker is told that a page has rung already.
 */
export async function ringForCall(call: Pick<HuddleRing, 'huddle_id' | 'space_id' | 'created_by_name'>, place: string | null): Promise<void> {
  const tag = `huddle-${call.huddle_id}`;
  await onceInThisBrowser(call.huddle_id, async () => {
    const worker = await navigator.serviceWorker?.getRegistration('/deft-sw.js').catch(() => undefined);
    if ((await worker?.getNotifications({ tag }).catch(() => []))?.length) return true;
    const played = await playChime();
    if (played) worker?.active?.postMessage({ type: 'deft-call-rang', tag });
    // Permission is asked for only in Settings: this is not something the person pressed.
    if (document.hasFocus() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return played;
    const title = place ? `Huddle in ${place}` : 'Huddle';
    const options = { body: `${call.created_by_name} started a huddle`, tag, silent: played };
    try {
      if (worker?.active) {
        await worker.showNotification(title, { ...options, icon: ICON, badge: ICON, data: { url: `/chat?space=${encodeURIComponent(call.space_id)}` } });
      } else {
        const alert = new Notification(title, options);
        alert.onclick = () => { window.focus(); alert.close(); };
      }
      return true;
    } catch {
      return played;
    }
  }).catch(() => {});
}
