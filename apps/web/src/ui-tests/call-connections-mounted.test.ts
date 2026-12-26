/**
 * CI only (a browser). A call between real pages with real connections: five people share, film, join, stop and reload,
 * and everyone keeps the sound and the right picture of everyone else. Only the server is a stand-in: it keeps the room
 * and passes signals on, each after its own wait, in the order one person sent them to another (apps/api socket.ts).
 * DEFT_TEST_CALL_RUNS=20 runs the set that often.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const web = fileURLToPath(new URL('../..', import.meta.url));
const RUNS = Number(process.env.DEFT_TEST_CALL_RUNS ?? 1);
const PEOPLE = ['ada', 'ben', 'cleo', 'dan', 'eve'];

// A camera is one colour over the whole picture, a screen the same colour with a white right half.
const PAGE = `
import { createRoot } from 'react-dom/client';
import { useEffect, useRef } from 'react';
import { useHuddle } from './src/hooks/use-huddle';
localStorage.setItem('deft-access-token', 'mounted-test-token');
const me = window.me;
const colour = ['#f00', '#0f0', '#00f', '#ff0', '#f0f'][${JSON.stringify(PEOPLE)}.indexOf(me)];
const picture = (screen) => {
  const canvas = Object.assign(document.createElement('canvas'), { width: 160, height: 120 });
  const paint = canvas.getContext('2d');
  let tick = 0;
  const draw = () => { paint.fillStyle = colour; paint.fillRect(0, 0, 160, 120); if (screen) { paint.fillStyle = '#fff'; paint.fillRect(80, 0, 80, 120); } paint.fillStyle = '#888'; paint.fillRect(0, 0, 4 + (tick++ % 4), 4); };
  draw();
  const timer = setInterval(draw, 60);
  const track = canvas.captureStream(15).getVideoTracks()[0];
  const stop = track.stop.bind(track);
  track.stop = () => { clearInterval(timer); stop(); };
  return new MediaStream([track]);
};
navigator.mediaDevices.getUserMedia = async ({ video }) => {
  if (video) return picture(false);
  const sound = new AudioContext();
  const tone = sound.createOscillator();
  const out = sound.createMediaStreamDestination();
  tone.connect(out); tone.start(); await sound.resume();
  return out.stream;
};
navigator.mediaDevices.getDisplayMedia = async () => { if (window.choosing) await new Promise((pick) => { window.pick = pick; }); return picture(true); };
const socket = window.__deftSocket;
socket.emit = (event, payload) => { window.toServer(event, payload); return socket; };
socket.timeout = (ms) => ({ emit(event, payload, done) { window.toServer(event, payload).then((answer) => done(null, answer)); } });
const Real = window.RTCPeerConnection;
window.connections = [];
window.RTCPeerConnection = class extends Real { constructor(...all) { super(...all); this.offers = 0; window.connections.push(this); } createOffer(...all) { this.offers += 1; return super.createOffer(...all); } };
const Tile = ({ id, stream, screen }) => { const ref = useRef(null); useEffect(() => { ref.current.srcObject = stream; ref.current.play().catch(() => {}); }, [stream]); return <video ref={ref} data-person={id} data-screen={screen} muted autoPlay playsInline />; };
function Call() {
  const call = window.call = useHuddle(true, me);
  return <>{[...call.remoteVideos].map(([id, stream]) => <Tile key={id + (id === call.screenSharer)} id={id} stream={stream} screen={id === call.screenSharer} />)}</>;
}
const canvas = Object.assign(document.createElement('canvas'), { width: 16, height: 8 });
const paint = canvas.getContext('2d', { willReadFrequently: true });
/** What this page shows of each person: "camera", "screen", "black" or somebody else's colour. */
window.shown = () => Object.fromEntries([...document.querySelectorAll('video')].map((video) => {
  if (!video.videoWidth) return [video.dataset.person, 'loading'];
  paint.drawImage(video, 0, 0, 16, 8);
  const at = (x) => [...paint.getImageData(x, 5, 1, 1).data].slice(0, 3).map((part) => part > 128 ? 'f' : '0').join('');
  const [left, right] = [at(4), at(12)];
  const own = { ada: 'f00', ben: '0f0', cleo: '00f', dan: 'ff0', eve: 'f0f' }[video.dataset.person];
  return [video.dataset.person, left === own && right === own ? 'camera' : left === own && right === 'fff' ? 'screen' : left + right === '000000' ? 'black' : left + '/' + right];
}));
/** Sound heard so far from each person. */
window.heard = async () => Object.fromEntries(await Promise.all([...window.call.getStreams().peers].map(async ([id, peer]) => {
  let energy = 0;
  if (peer._pc) for (const one of (await peer._pc.getStats()).values()) if (one.type === 'inbound-rtp' && one.kind === 'audio') energy = one.totalAudioEnergy;
  return [id, energy];
})));
// Anything but the right picture of a person is written down the moment it stands on the page.
window.wrong = [];
setInterval(() => {
  for (const [id, what] of Object.entries(window.shown())) {
    const screen = document.querySelector('[data-person="' + id + '"]').dataset.screen === 'true';
    if (what === 'screen' && !screen) window.wrong.push(id + "'s screen as a camera");
    if (what === 'camera' && screen) window.wrong.push(id + "'s camera as a screen");
  }
}, 30);
createRoot(document.getElementById('root')).render(<Call />);`;

let browser: any;
let script = '';
before(async () => {
  const { outputFiles } = await build({
    stdin: { contents: PAGE, resolveDir: web, sourcefile: 'page.tsx', loader: 'tsx' }, bundle: true, write: false, absWorkingDir: web, platform: 'browser', format: 'esm', jsx: 'automatic',
    logLevel: 'silent', define: { 'process.env.NODE_ENV': '"test"', global: 'globalThis' },
    alias: { '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'), '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'), '@/components/huddle-overlay': path.join(web, 'src/lib/huddle-call.ts'), 'simple-peer': path.join(web, 'node_modules/simple-peer/simplepeer.min.js'), '@': path.join(web, 'src') },
  });
  script = outputFiles[0].text;
  browser = await chromium.launch({
    headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
after(() => browser?.close());

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One call and the server between its pages. */
async function aCall(t: any) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value; globalThis.process = { env: { NODE_ENV: "test" }, nextTick: (run, ...all) => queueMicrotask(() => run(...all)) };');
  await context.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  const pages = new Map<string, any>();
  const room: string[] = [];
  let sharer: string | null = null;
  const roster = () => [...room].sort().map((id) => ({ user_id: id, user_name: id, muted: false }));
  // Events to one page keep their order, as on a socket.
  const lines = new Map<string, Promise<unknown>>();
  const tell = (id: string, event: string, data: object) => {
    const page = pages.get(id);
    const line = (lines.get(id) ?? Promise.resolve()).then(() => page?.evaluate(([e, d]: any) => (window as any).__deftDeliver(e, d), [event, { huddle_id: 'h1', space_id: 's1', ...data }])).catch(() => {});
    lines.set(id, line);
    return line;
  };
  const everyone = (event: string, data: object, but?: string) => { for (const id of room) if (id !== but) void tell(id, event, data); };
  const signals = new Map<string, Promise<unknown>>();
  const lose = (id: string) => {
    if (!room.includes(id)) return;
    room.splice(room.indexOf(id), 1);
    if (sharer === id) sharer = null;
    everyone('huddle:user_left', { user_id: id, participants: roster(), screen_sharer: sharer });
  };
  await context.exposeBinding('toServer', async ({ page }: any, event: string, payload: any) => {
    const from = [...pages].find(([, one]) => one === page)?.[0];
    if (!from) return undefined;
    if (event === 'huddle:signal') {
      const pair = `${from} ${payload.target_user_id}`;
      const check = wait(Math.random() * 40);
      const sent = (signals.get(pair) ?? Promise.resolve()).then(() => check).then(() => {
        if (room.includes(from) && room.includes(payload.target_user_id)) void tell(payload.target_user_id, 'huddle:signal', { from_user_id: from, signal_data: payload.signal_data });
      });
      signals.set(pair, sent);
    } else if (event === 'huddle:screen') {
      await wait(Math.random() * 40);
      const mine = sharer === from;
      if (payload.sharing && (room.length > 4 || (sharer && !mine))) return { error: `${sharer ?? 'nobody'} is sharing already`, code: 'SCREEN_TAKEN' };
      if (payload.sharing !== mine) {
        sharer = payload.sharing ? from : null;
        everyone('huddle:screen_changed', { user_id: sharer });
      }
      return { ok: true };
    } else if (event === 'huddle:leave') lose(from);
    else if (event === 'huddle:create') {
      room.push(from);
      if (room.length > 4) sharer = null;
      everyone('huddle:user_joined', { user_id: from, participants: roster(), screen_sharer: sharer }, from);
      void tell(from, 'huddle:joined', { participants: roster(), screen_sharer: sharer });
    }
    return undefined;
  });
  const on = (id: string, run: (value?: any) => unknown, value?: unknown) => pages.get(id).evaluate(run, value);
  const open = async (id: string) => {
    const page = pages.get(id) ?? await context.newPage();
    pages.set(id, page);
    if (page.url() !== 'about:blank') { lose(id); await page.reload(); }
    else await page.goto('http://127.0.0.1/');
    await page.evaluate((name: string) => { (window as any).me = name; }, id);
    await page.addScriptTag({ content: script, type: 'module' });
    await page.waitForFunction(() => (window as any).call);
  };
  const errors = () => Promise.all(room.map(async (id) => `${id}: ${await on(id, () => (window as any).call.error?.message ?? '')}`)).then((all) => all.filter((one) => !one.endsWith(': ')));
  return {
    room, on, open, errors, tell,
    join: async (id: string) => { await open(id); await on(id, () => (window as any).call.startHuddle('s1')); },
    leave: (id: string) => on(id, () => (window as any).call.leaveHuddle()),
    screen: (id: string) => on(id, () => (window as any).call.toggleScreen()),
    camera: (id: string) => on(id, () => (window as any).call.toggleCamera()),
    /** Everyone hears everyone, and sees exactly these pictures. */
    good: async (what: string, pictures: Record<string, 'camera' | 'screen'>) => {
      let state = '';
      const deadline = Date.now() + 12_000;
      do {
        const before = await Promise.all(room.map((id) => on(id, () => (window as any).heard())));
        await wait(200);
        const all = await Promise.all(room.map((id) => on(id, async () => ({ heard: await (window as any).heard(), shown: (window as any).shown(), sharer: (window as any).call.screenSharer, wrong: (window as any).wrong }))));
        const faults = room.flatMap((id, at) => room.filter((other) => other !== id).flatMap((other) => [
          ...(all[at].heard[other] > (before[at][other] ?? 0) ? [] : [`${id} does not hear ${other}`]),
          ...(all[at].shown[other] === pictures[other] ? [] : [`${id} sees ${all[at].shown[other] ?? 'nothing'} of ${other}, not ${pictures[other] ?? 'nothing'}`]),
        ]).concat(all[at].wrong.map((one: string) => `${id} saw ${one}`), all[at].sharer === sharer ? [] : [`${id} takes ${all[at].sharer} for the sharer`]));
        state = faults.join('; ');
        if (!state) return;
      } while (Date.now() < deadline);
      assert.fail(`${what}: ${state}. ${(await errors()).join(', ')}`);
    },
    /** How often each connection of a page was negotiated. */
    offers: (id: string) => on(id, () => (window as any).connections.map((one: any) => one.offers)),
  };
}

for (let run = 1; run <= RUNS; run += 1) {
  const times = RUNS > 1 ? ` (run ${run})` : '';

  test(`five people: every change of the picture leaves the call as it is${times}`, async (t) => {
    const call = await aCall(t);
    await call.join('ada');
    await call.join('ben');
    await call.good('two people', {});

    await call.screen('ada');
    await call.good('a screen with the camera off', { ada: 'screen' });
    await call.screen('ada');
    await call.good('stopped', {});

    await call.camera('ada');
    await call.screen('ada');
    await call.good('a screen with the camera on', { ada: 'screen' });
    await call.screen('ada');
    await call.good('the camera is back', { ada: 'camera' });

    await Promise.all([call.screen('ada'), call.screen('ben')]);
    const [first] = (await Promise.all(['ada', 'ben'].map(async (id) => await call.on(id, () => (window as any).call.sharingScreen) ? id : null))).filter(Boolean) as string[];
    assert.ok(first, 'one of the two shares');
    await call.good('two who press at once', { ada: 'camera', [first]: 'screen' });
    await call.screen(first);
    await call.good('nobody shares', { ada: 'camera' });

    // Somebody joins while the screen is being chosen, and somebody right after the choice.
    await call.on('ben', () => { (window as any).choosing = true; void (window as any).call.toggleScreen(); });
    await call.join('cleo');
    await call.on('ben', () => { (window as any).choosing = false; (window as any).pick(); });
    await call.join('dan');
    await call.good('two more people', { ada: 'camera', ben: 'screen' });
    await call.camera('cleo');
    await call.good('another camera', { ada: 'camera', ben: 'screen', cleo: 'camera' });

    // Cameras and the screen go off on every page at the same moment as the new connections begin.
    await call.join('eve');
    await call.good('a fifth person', {});
    await call.leave('eve');
    await call.camera('dan');
    await call.screen('cleo');
    await call.good('four again', { dan: 'camera', cleo: 'screen' });

    await call.join('dan');
    await call.good('a page that was loaded again', { cleo: 'screen' });
    await call.join('cleo');
    await call.good('the page of the person who shares was loaded again', {});
    assert.deepEqual(new Set((await Promise.all(call.room.map((id) => call.offers(id)))).flat()), new Set([0, 1]), 'no connection is negotiated twice');
  });
}

test('a room that is gone takes its ringing card and the mark of its call along', async (t) => {
  const call = await aCall(t);
  await call.open('ben');
  const shows = async (rooms: string[], what: string) => {
    let now: unknown;
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; await wait(30)) {
      now = await call.on('ben', () => { const { pendingRings, activeHuddles } = (window as any).call; return [pendingRings.map((ring: any) => ring.space_id).sort(), [...activeHuddles.keys()].sort()]; });
      if (JSON.stringify(now) === JSON.stringify([rooms, rooms])) return;
    }
    assert.deepEqual(now, [rooms, rooms], what);
  };
  for (const n of [1, 2, 3]) {
    await call.tell('ben', 'huddle:ring', { huddle_id: `h${n}`, space_id: `s${n}`, space_name: 'yard', created_by_name: 'ada', participants: [{ user_id: 'ada', user_name: 'ada', muted: false }] });
  }
  await shows(['s1', 's2', 's3'], 'three rooms ring');
  await call.tell('ben', 'space:access_lost', { space_id: 's1' });
  await shows(['s2', 's3'], 'taken out of one');
  await call.tell('ben', 'space:deleted', { id: 's2' });
  await shows(['s3'], 'another is archived');
});

test('a connection that fails is made again once, whichever side loses it', async (t) => {
  const call = await aCall(t);
  await call.join('ada');
  await call.join('ben');
  await call.camera('ada');
  await call.camera('ben');
  await call.good('two people', { ada: 'camera', ben: 'camera' });
  const fail = (id: string, other: string) => call.on(id, (name) => (window as any).call.getStreams().peers.get(name).destroy(new Error('lost')), other);
  const count = (id: string) => call.on(id, () => (window as any).connections.length);
  await fail('ben', 'ada');
  await call.good('the side that was called loses it', { ada: 'camera', ben: 'camera' });
  assert.deepEqual([await count('ada'), await count('ben')], [2, 2]);
  await fail('ada', 'ben');
  await wait(2_500);
  assert.deepEqual([await count('ada'), await count('ben')], [2, 2], 'not a third time');
  await call.join('ben');
  await call.good('somebody who comes again', { ada: 'camera' });
  await fail('ada', 'ben');
  await call.good('the side that called loses it', { ada: 'camera' });
});

test('a first signal that cannot be used: the connection is asked for again and works', async (t) => {
  const call = await aCall(t);
  await call.join('ada');
  await call.camera('ada');
  await call.on('ada', () => {
    const real = (window as any).toServer;
    let broken = false;
    (window as any).toServer = (event: string, payload: any) => {
      if (broken || payload?.signal_data?.type !== 'offer') return real(event, payload);
      broken = true;
      return real(event, { ...payload, signal_data: { ...payload.signal_data, sdp: 'v=0' } });
    };
  });
  await call.join('ben');
  await call.good('after a broken offer', { ada: 'camera' });
});
