// A real call for the pictures: Kai starts it in his own window and the person in the picture joins, both in this
// browser with a silent microphone. No call server is needed, because the two windows reach each other directly.
// A row asks for it with "call": { "incoming": true } or { "join": true, "open": true, "video": true, "notices": true }
// ("video": the person's camera on, a made-up picture from the browser's own test camera).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pause } from './camera.mjs';

/** What the browser needs: a microphone that hears nothing, and no question about it. */
export function callArgs(dir) {
  const rate = 48000; const head = Buffer.alloc(44); const bytes = rate * 2;
  head.write('RIFF', 0); head.writeUInt32LE(36 + bytes, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(bytes, 40);
  const file = path.join(dir, 'silence.wav');
  fs.writeFileSync(file, Buffer.concat([head, Buffer.alloc(bytes)]));
  return ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${file}`, '--autoplay-policy=no-user-gesture-required'];
}

/** Keeps the page's live connection within reach, so two alerts and an error can arrive at a chosen moment. */
export const LISTEN = () => {
  const Real = window.WebSocket;
  window.lookSockets = [];
  window.WebSocket = class extends Real { constructor(...a) { super(...a); window.lookSockets.push(this); } };
};
const arrives = (page, events) => page.evaluate((list) => {
  const live = window.lookSockets.filter((s) => s.url.includes('/socket.io') && s.readyState === 1);
  if (!live.length) throw new Error('the page has no live connection');
  for (const e of list) live.at(-1).dispatchEvent(new MessageEvent('message', { data: `42${JSON.stringify(e)}` }));
}, events);
// The call's clock and a card's six seconds stop here, so two pictures in a row can be the same.
export const stopTimers = (page) => page.evaluate(() => { const last = window.setTimeout(() => {}, 0); for (let i = Math.max(0, last - 20000); i <= last; i += 1) { try { window.clearInterval(i); } catch { /* another kind of timer */ } } });
const RING = '[aria-label="Huddle invitations"]';
const shows = (page, text) => page.waitForFunction((t) => [...document.querySelectorAll('[data-huddle-view]')].some((e) => e.getClientRects().length && e.innerText.includes(t)), text, { timeout: 45_000, polling: 100 });

export async function startCall({ cam, browser, visit, call, mode, device, database }) {
  const { page, quiet } = visit;
  await visit.context.grantPermissions(['microphone', 'camera']);
  const r = { errors: [], writes: [] };
  const kai = await cam.open(browser, { route: { path: call.incoming ? '/chat?space={dm}' : '/chat?space={space}', who: 'everyone' }, as: 'admin', device: 'laptop', mode, r });
  const end = async () => {
    // Both leave, so the next page starts with no call running.
    for (const p of [page, kai.page]) await p.getByRole('button', { name: 'Leave huddle' }).filter({ visible: true }).first().click({ timeout: 3000 }).catch(() => {});
    await pause(1000);
    await kai.context.close();
    // The call left an alert behind; the next page starts without it.
    execFileSync('psql', ['-h', 'localhost', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-c', "DELETE FROM notifications WHERE type = 'huddle_started';"], { env: { ...process.env, PGPASSWORD: 'postgres' }, stdio: 'inherit' });
  };
  try {
    await kai.context.grantPermissions(['microphone', 'camera']);
    await cam.steps(kai.page, kai.quiet, [{ click: 'Start a huddle in*' }], 'admin');
    await shows(kai.page, '0:0').catch(() => {});
    const ring = page.locator(`${RING} button`, { hasText: 'Join' }).first();
    if (call.incoming) {
      await ring.waitFor({ timeout: 20_000 });
      await pause(600);
    } else {
      if (await ring.waitFor({ timeout: 4000 }).then(() => true, () => false)) await ring.click();
      else await cam.steps(page, quiet, [{ click: 'Join huddle in*' }], 'owner');
      if (call.open) await cam.steps(page, quiet, [{ click: ['Expand huddle', 'Open huddle in*'] }], 'owner');
      if (call.video) await cam.steps(page, quiet, [{ click: 'Turn camera on' }], 'owner');
      await shows(page, '0:15');
      if (call.notices) {
        const me = await page.evaluate(() => JSON.parse(atob(localStorage.getItem('deft-access-token').split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))));
        const alert = (id, type, title, body, link) => ['notification:new', { id, user_id: me.id ?? me.sub ?? me.user_id, type, title, body, link, metadata: {}, is_read: false, created_at: '2026-12-14T16:30:00.000Z' }];
        await arrives(page, [
          alert('look-1', 'mention', 'Mei Lin Zhang mentioned you in #design', '<p>The new strip is ready. Could you look at the amber day before noon?</p>', '/chat?space=look'),
          alert('look-2', 'task_assigned', 'Kai Moreno gave you a task', '<p>Press embargo list</p>', '/tasks'),
          // The words are the app's own: the server sends no text of its own here.
          ['huddle:error', { event: 'huddle:signal', code: 'INTERNAL_ERROR', message: '' }],
        ]);
      }
      await shows(page, '0:17');
    }
    await stopTimers(page);
    await pause(400);
    return end;
  } catch (e) { await end().catch(() => {}); throw e; }
}
