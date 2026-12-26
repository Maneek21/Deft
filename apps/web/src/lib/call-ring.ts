import type { HuddleRing } from '@/hooks/use-huddle';
import { onSessionEnd } from './session-local-data';

/** The last calls that rang here, for the other tabs. */
const RANG_KEY = 'deft-call-rang';
const RANG_KEPT = 20;
/** The same for this page alone, where the browser refuses storage. */
let rangInPage: string[] = [];

function rang(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(RANG_KEY) ?? '[]');
    if (Array.isArray(kept)) return [...kept.filter((id): id is string => typeof id === 'string'), ...rangInPage];
  } catch { /* refused, or from an earlier version */ }
  return rangInPage;
}

function keepRang(huddleId: string): void {
  const kept = [...new Set([...rang(), huddleId])].slice(-RANG_KEPT);
  try {
    localStorage.setItem(RANG_KEY, JSON.stringify(kept));
    rangInPage = [];
  } catch {
    rangInPage = kept;
  }
}

/** What rang for one person says nothing about the next one: here, in the other tabs, and in public/deft-sw.js. A page that nobody was signed in on, as one that just opened, had nothing to forget. */
onSessionEnd((held) => {
  if (!held) return;
  rangInPage = [];
  try { localStorage.removeItem(RANG_KEY); } catch { /* refused: nothing is kept there */ }
  void navigator.serviceWorker?.getRegistration('/deft-sw.js').then((worker) => worker?.active?.postMessage({ type: 'deft-calls-forget' })).catch(() => {});
});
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
  const once = async () => {
    if (rang().includes(huddleId) || !await ring()) return false;
    keepRang(huddleId);
    return true;
  };
  if (!navigator.locks) { await once(); return; }
  let turn = false;
  try {
    await navigator.locks.request('deft-call-ring', async () => {
      turn = true;
      // The other tabs read it a moment later.
      if (await once()) await wait(100);
    });
  } catch {
    // A browser that refuses storage may refuse this too.
    if (!turn) await once();
  }
}

/** Tells public/deft-sw.js, which forgets when the browser stops it, whether a call has rung here. Answers how to stop. */
export function answerCallWorker(): () => void {
  const worker = navigator.serviceWorker;
  if (!worker) return () => {};
  const answer = ({ data, ports }: MessageEvent) => {
    if (data?.type === 'deft-call-rang?' && typeof data.tag === 'string') ports[0]?.postMessage(rang().some((id) => data.tag === `huddle-${id}`));
  };
  worker.addEventListener('message', answer);
  return () => worker.removeEventListener('message', answer);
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
    const tellWorker = () => worker?.active?.postMessage({ type: 'deft-call-rang', tag });
    const played = await playChime();
    if (played) tellWorker();
    // Permission is asked for only in Settings: this is not something the person pressed.
    if (document.hasFocus() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return played;
    const title = place ? `Huddle in ${place}` : 'Huddle';
    const options = { body: `${call.created_by_name} started a huddle`, tag, silent: played };
    try {
      if (worker?.active) {
        await worker.showNotification(title, { ...options, icon: ICON, badge: ICON, data: { url: `/chat?space=${encodeURIComponent(call.space_id)}` } });
        if (!played) tellWorker();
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
