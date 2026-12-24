/**
 * CI only (a browser). Sharing a screen with the real hook: which track each person in the call is sent, when the
 * others are told, and what is let go. The connections to the others and the server are stand-ins that keep a record.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const web = fileURLToPath(new URL('../..', import.meta.url));
const PAGE = `
import { createRoot } from 'react-dom/client';
import { useHuddle } from './src/hooks/use-huddle';
localStorage.setItem('deft-access-token', 'mounted-test-token');
const picture = (name) => { const track = document.createElement('canvas').captureStream(5).getVideoTracks()[0]; track.__name = name; (window.tracks ??= []).push(track); return new MediaStream([track]); };
window.asked = [];
window.answer = { ok: true };
window.__deftSocket.timeout = () => ({ emit(event, payload, done) {
  window.asked.push(payload.sharing);
  const reply = (answer = window.answer) => answer === 'nothing' ? done(new Error('timeout')) : done(null, answer);
  if (window.hold) window.release = reply; else queueMicrotask(() => reply());
} });
navigator.mediaDevices.getUserMedia = async ({ video }) => video ? picture('camera') : new AudioContext().createMediaStreamDestination().stream;
navigator.mediaDevices.getDisplayMedia = async (wanted) => { window.wanted = wanted; if (window.chooserClosed) throw new DOMException('Permission denied', 'NotAllowedError'); if (window.choosing) await new Promise((pick) => { window.pick = pick; }); if (window.noPicture) { const sound = new AudioContext().createMediaStreamDestination().stream; window.sound = sound.getTracks()[0]; return sound; } return picture('screen'); };
navigator.mediaDevices.getDisplayMedia = ((open) => (wanted) => { window.opened = (window.opened ?? 0) + 1; return open(wanted); })(navigator.mediaDevices.getDisplayMedia);
function Call() {
  const call = window.call = useHuddle(true, 'me');
  return <p>{JSON.stringify({ active: call.active, sharing: call.sharingScreen, sharer: call.screenSharer, camera: call.cameraOn, ending: call.screenEnding, error: call.error?.message ?? null })}</p>;
}
createRoot(document.getElementById('root')).render(<Call />);`;
// What each person is given: every connection is made with a place for a picture, and only that place changes. Anything
// that would negotiate again is written down too.
const PEER = `const named = (t) => t ? t.__name ?? 'empty' : 'nothing';
export default class {
  constructor({ stream }) { this.log = []; this.connected = true; this.told = []; (window.peers ??= []).push(this); this.places = stream.getVideoTracks().map(named).join(); }
  on() {} signal() {} destroy() { this.log.push('gone'); }
  send(m) { this.told.push(JSON.parse(m).picture); }
  addTrack(t) { this.log.push('add ' + named(t)); }
  removeTrack(t) { this.log.push('remove ' + named(t)); }
  replaceTrack(a, b) { this.log.push((a.__name ? 'not the place! ' : '') + named(b) + (!b || !b.__name || b.enabled ? '' : ' (dark)')); }
}`;

let browser: any;
let script = '';
before(async () => {
  const { outputFiles } = await build({
    stdin: { contents: PAGE, resolveDir: web, sourcefile: 'page.tsx', loader: 'tsx' }, bundle: true, write: false, absWorkingDir: web, platform: 'browser', format: 'esm', jsx: 'automatic',
    logLevel: 'silent', define: { 'process.env.NODE_ENV': '"test"' },
    alias: { '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'), '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'), '@/components/huddle-overlay': path.join(web, 'src/lib/huddle-call.ts'), '@': path.join(web, 'src') },
    plugins: [{ name: 'peers', setup(b: any) {
      b.onResolve({ filter: /^simple-peer$/ }, () => ({ path: 'simple-peer', namespace: 'peers' }));
      b.onLoad({ filter: /.*/, namespace: 'peers' }, () => ({ contents: PEER }));
    } }],
  });
  script = outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

const person = (id: string) => ({ user_id: id, user_name: id, muted: false });
/** In a call with `others`, each of whom has a connection. */
async function inCall(t: any, others = ['mei', 'tom']) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(8000);
  await page.addInitScript('globalThis.__name = (value) => value; globalThis.process = { env: { NODE_ENV: "test" } };');
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: route.request().url().endsWith('/page.js') ? '' : '<div id="root"></div>' }));
  await page.goto('http://127.0.0.1/');
  await page.addScriptTag({ content: script, type: 'module' });
  await page.locator('p').waitFor();
  const deliver = (event: string, data: object) => page.evaluate(([e, d]: any) => (window as any).__deftDeliver(e, { huddle_id: 'h1', space_id: 's1', ...d }), [event, data]);
  const roster = ['me'];
  await page.evaluate(() => (window as any).call.startHuddle('s1'));
  await deliver('huddle:joined', { participants: roster.map(person) });
  const join = async (id: string, screen_sharer: string | null = null) => {
    roster.push(id);
    await deliver('huddle:user_joined', { user_id: id, participants: roster.map(person), screen_sharer });
  };
  for (const id of others) await join(id);
  const state = async () => JSON.parse(await page.locator('p').textContent());
  const settled = async (want: object) => {
    for (let i = 0; i < 100; i++) {
      const now = await state();
      if (Object.entries(want).every(([key, value]) => now[key] === value)) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`${JSON.stringify(await state())} is not ${JSON.stringify(want)}`);
  };
  return {
    page, deliver, join, settled, state,
    toggle: () => page.evaluate(() => (window as any).call.toggleScreen()),
    camera: () => page.evaluate(() => (window as any).call.toggleCamera()),
    set: (values: object) => page.evaluate((v: object) => { Object.assign(window, v); }, values),
    peers: () => page.evaluate(() => (window as any).peers.map((peer: any) => peer.log)),
    asked: () => page.evaluate(() => (window as any).asked),
    told: () => page.evaluate(() => (window as any).peers.map((peer: any) => peer.told)),
    tracks: () => page.evaluate(() => (window as any).tracks?.map((track: any) => `${track.__name} ${track.readyState}${track.readyState === 'ended' || track.enabled ? '' : ' dark'}`) ?? []),
  };
}

test('without a camera the screen is added for everyone once the server agrees, and taken away on Stop', async (t) => {
  const call = await inCall(t);
  await call.set({ hold: true });
  const pressed = call.toggle();
  await call.page.waitForFunction(() => (window as any).release);
  assert.deepEqual(await call.peers(), [['nothing'], ['nothing']], 'nothing is sent before the answer');
  await call.page.evaluate(() => { (window as any).hold = false; (window as any).release(); });
  await pressed;
  await call.settled({ sharing: true, sharer: 'me', camera: false });
  assert.deepEqual(await call.peers(), [['nothing', 'screen'], ['nothing', 'screen']]);
  assert.equal((await call.page.evaluate(() => (window as any).wanted)).audio, false, 'no sound of the computer');
  await call.toggle();
  await call.settled({ sharing: false, sharer: null });
  assert.deepEqual(await call.peers(), [['nothing', 'screen', 'empty'], ['nothing', 'screen', 'empty']]);
  assert.deepEqual(await call.told(), [['none', 'screen', 'none'], ['none', 'screen', 'none']]);
  assert.deepEqual(await call.asked(), [true, false]);
  assert.deepEqual(await call.tracks(), ['screen ended']);
});

test('with a camera the screen takes its place, and the camera comes back dark until the call knows', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.camera();
  await call.toggle();
  await call.settled({ sharing: true, camera: true });
  assert.deepEqual(await call.tracks(), ['camera live dark', 'screen live']);
  await call.set({ hold: true });
  const pressed = call.toggle();
  await call.page.waitForFunction(() => (window as any).asked.length === 2);
  assert.deepEqual(await call.peers(), [['nothing', 'camera', 'screen', 'camera (dark)']]);
  assert.deepEqual(await call.told(), [['none', 'camera', 'none', 'screen', 'none']]);
  await call.settled({ sharing: false, ending: true });
  await call.page.evaluate(() => (window as any).release());
  await pressed;
  await call.settled({ sharing: false, camera: true, ending: false });
  assert.deepEqual(await call.tracks(), ['camera live', 'screen ended']);
  assert.equal((await call.told())[0].at(-1), 'camera');
});

test('a camera turned off meanwhile does not come back, and none can be turned on', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.camera();
  await call.toggle();
  await call.camera();
  await call.settled({ sharing: true, camera: false });
  await call.camera();
  await call.settled({ sharing: true, camera: false });
  await call.toggle();
  await call.settled({ sharing: false, camera: false });
  assert.deepEqual(await call.peers(), [['nothing', 'camera', 'screen', 'empty']]);
  assert.deepEqual(await call.tracks(), ['camera ended', 'screen ended']);
});

test('the browser’s own Stop sharing does the same', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.camera();
  await call.toggle();
  await call.settled({ sharing: true });
  await call.page.evaluate(() => (window as any).tracks[1].dispatchEvent(new Event('ended')));
  await call.settled({ sharing: false, camera: true, error: null });
  assert.deepEqual(await call.asked(), [true, false]);
  assert.deepEqual((await call.peers())[0].slice(2), ['screen', 'camera (dark)']);
});

test('closing the chooser changes nothing and shows no error', async (t) => {
  const call = await inCall(t);
  await call.camera();
  await call.set({ chooserClosed: true });
  await call.toggle();
  await call.settled({ sharing: false, camera: true, error: null });
  assert.deepEqual(await call.asked(), []);
  assert.deepEqual(await call.tracks(), ['camera live']);
});

test('the second of two reads who shares; their screen is let go and their camera stays', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.camera();
  await call.set({ answer: { error: 'Mei is sharing already', code: 'SCREEN_TAKEN' } });
  await call.toggle();
  await call.settled({ sharing: false, camera: true, error: 'Mei is sharing already' });
  assert.deepEqual(await call.peers(), [['nothing', 'camera']]);
  assert.deepEqual(await call.tracks(), ['camera live', 'screen ended']);
});

test('a server that does not answer: nothing is sent, and it is told to stop', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.set({ answer: 'nothing' });
  await call.toggle();
  await call.settled({ sharing: false, error: 'Deft could not share your screen. Try again.' });
  assert.deepEqual(await call.asked(), [true, false]);
  assert.deepEqual(await call.peers(), [['nothing']]);
  assert.deepEqual(await call.tracks(), ['screen ended']);
});

test('somebody who joins during it is sent the screen; a fifth person ends it, camera too', async (t) => {
  const call = await inCall(t, ['mei', 'tom']);
  await call.camera();
  await call.toggle();
  await call.settled({ sharing: true });
  await call.join('kai', 'me');
  assert.deepEqual((await call.peers())[2], ['screen']);
  await call.settled({ sharing: true, sharer: 'me' });
  await call.join('oskar');
  await call.settled({ sharing: false, sharer: null, camera: false, error: 'Your screen is no longer shared because sharing works in calls of up to 4 people.' });
  assert.deepEqual((await call.peers())[3], ['nothing']);
  assert.deepEqual((await call.peers())[2], ['screen', 'empty']);
  assert.deepEqual(await call.tracks(), ['camera ended', 'screen ended']);
  assert.deepEqual(await call.asked(), [true], 'the server knows already');
});

test('leaving, or losing the connection, lets go of the screen and the camera', async (t) => {
  for (const end of ['leave', 'disconnect']) {
    const call = await inCall(t, ['mei']);
    await call.camera();
    await call.toggle();
    await call.settled({ sharing: true });
    if (end === 'leave') await call.page.evaluate(() => (window as any).call.leaveHuddle());
    else await call.deliver('disconnect', {});
    await call.settled({ active: false, sharing: false, sharer: null, camera: false });
    assert.deepEqual(await call.tracks(), ['camera ended', 'screen ended'], end);
  }
});

test('who shares is what the room says: on joining, on a change, and when they leave', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.deliver('huddle:screen_changed', { user_id: 'mei' });
  await call.settled({ sharer: 'mei', sharing: false });
  await call.deliver('huddle:screen_changed', { huddle_id: 'other', user_id: null });
  await call.settled({ sharer: 'mei' });
  await call.deliver('huddle:user_left', { user_id: 'mei', participants: [person('me')], screen_sharer: null });
  await call.settled({ sharer: null });
  await call.deliver('huddle:joined', { participants: ['me', 'tom'].map(person), screen_sharer: 'tom' });
  await call.settled({ sharer: 'tom' });
});

test('a screen picked after the person left and joined again is let go, and the server is not asked', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.set({ choosing: true });
  const pressed = call.toggle();
  await call.page.waitForFunction(() => (window as any).pick);
  await call.page.evaluate(() => { (window as any).call.leaveHuddle(); });
  await call.settled({ active: false });
  await call.page.evaluate(() => (window as any).call.startHuddle('s1'));
  await call.deliver('huddle:joined', { participants: [person('me'), person('mei')], screen_sharer: null });
  await call.page.evaluate(() => (window as any).pick());
  await pressed;
  await call.settled({ active: true, sharing: false, sharer: null, error: null });
  assert.deepEqual(await call.asked(), []);
  assert.deepEqual(await call.tracks(), ['screen ended']);
});

test('every connection starts with one place for a picture, and nothing is ever negotiated again', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.camera();
  await call.toggle();
  await call.camera();
  await call.toggle();
  await call.join('tom');
  assert.deepEqual(await call.page.evaluate(() => (window as any).peers.map((peer: any) => peer.places)), ['empty', 'empty']);
  assert.equal((await call.peers()).flat().some((entry: string) => /add|remove|not the place/.test(entry)), false);
});

test('no camera until the server confirms the end: it is asked twice, then the person is told', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.camera();
  await call.toggle();
  await call.settled({ sharing: true });
  await call.set({ answer: 'nothing' });
  await call.toggle();
  await call.settled({ sharing: false, ending: false, camera: true });
  assert.deepEqual(await call.asked(), [true, false, false]);
  assert.match((await call.state()).error, /couldn't tell the others yet/);
  assert.deepEqual(await call.tracks(), ['camera live dark', 'screen ended']);
  assert.equal((await call.told())[0].at(-1), 'none');
  await call.deliver('huddle:screen_changed', { user_id: null });
  assert.deepEqual(await call.tracks(), ['camera live', 'screen ended'], 'it comes back when the call knows');
  assert.equal((await call.told())[0].at(-1), 'camera');
});

test('a camera cannot be turned on while the end is open; pressing it later asks once more', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.toggle();
  await call.set({ hold: true });
  const stopping = call.toggle();
  await call.settled({ sharing: false, ending: true });
  await call.camera();
  await call.settled({ camera: false, ending: true });
  await call.page.evaluate(() => { (window as any).hold = false; (window as any).answer = 'nothing'; (window as any).release(); });
  await stopping;
  await call.settled({ ending: false });
  await call.camera();
  await call.settled({ camera: false });
  assert.deepEqual(await call.asked(), [true, false, false, false, false]);
  await call.set({ answer: { ok: true } });
  await call.camera();
  await call.settled({ camera: true });
  assert.deepEqual((await call.tracks()).at(-1), 'camera live');
});

test('without an answer to the start, the camera is back before the server is heard again', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.camera();
  await call.set({ hold: true });
  const pressed = call.toggle();
  await call.page.waitForFunction(() => (window as any).asked.length === 1);
  assert.deepEqual(await call.tracks(), ['camera live dark', 'screen live']);
  await call.page.evaluate(() => (window as any).release('nothing'));
  await pressed;
  assert.deepEqual(await call.asked(), [true, false], 'the end is asked for, and not answered yet');
  assert.deepEqual(await call.tracks(), ['camera live', 'screen ended']);
  await call.deliver('huddle:screen_changed', { user_id: 'me' });
  assert.deepEqual(await call.tracks(), ['camera live dark', 'screen ended'], 'it had begun after all');
  await call.deliver('huddle:screen_changed', { user_id: null });
  assert.deepEqual(await call.tracks(), ['camera live', 'screen ended']);
});

test('a choice without a picture is said, and what came with it is let go', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.camera();
  await call.set({ noPicture: true });
  await call.toggle();
  await call.settled({ sharing: false, camera: true, error: 'Your browser gave no picture of what you chose. Try again, or choose something else.' });
  assert.equal(await call.page.evaluate(() => (window as any).sound.readyState), 'ended');
  assert.deepEqual(await call.asked(), []);
  await call.set({ noPicture: false });
  await call.toggle();
  await call.settled({ sharing: true });
});

test('a press from the last call does not free the button of the new one', async (t) => {
  const call = await inCall(t, ['mei']);
  await call.set({ choosing: true });
  const old = call.toggle();
  await call.page.waitForFunction(() => (window as any).pick);
  await call.page.evaluate(() => { const w = window as any; w.pickOld = w.pick; w.pick = null; w.call.leaveHuddle(); });
  await call.settled({ active: false });
  await call.page.evaluate(() => (window as any).call.startHuddle('s1'));
  await call.deliver('huddle:joined', { participants: [person('me'), person('mei')], screen_sharer: null });
  const now = call.toggle();
  await call.page.waitForFunction(() => (window as any).pick);
  await call.page.evaluate(() => (window as any).pickOld());
  await old;
  await call.toggle();
  assert.equal(await call.page.evaluate(() => (window as any).opened), 2, 'the chooser that is open stays the only one');
  await call.page.evaluate(() => (window as any).pick());
  await now;
  await call.settled({ sharing: true });
});
