/**
 * CI only (a browser). Speaking rings in real calls: loud then quiet, streams
 * arriving after peers are counted, leaving while loud, rejoining with a new
 * stream, stale peer stream guards, and stopping frames on leave or unmount.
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
import { useAudioLevels } from './src/hooks/use-audio-levels';

localStorage.setItem('deft-access-token', 'mounted-test-token');

const RealAudioContext = window.AudioContext;
window.levelContexts = [];
window.AudioContext = class extends RealAudioContext {
  constructor(...args) {
    super(...args);
    window.levelContexts.push(this);
  }
};

window.audioCount = 0;
window.players = [];
window.Audio = new Proxy(window.Audio, {
  construct(Audio, args) {
    window.audioCount++;
    const player = new Audio(...args);
    window.players.push(player);
    return player;
  },
});

window.rafCalls = 0;
const realRaf = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (cb) => {
  window.rafCalls += 1;
  return realRaf(cb);
};

window.makeToneStream = async (loud) => {
  const sound = new RealAudioContext();
  const tone = sound.createOscillator();
  tone.frequency.value = 440;
  const gain = sound.createGain();
  gain.gain.value = loud ? 0.6 : 0;
  const out = sound.createMediaStreamDestination();
  tone.connect(gain);
  gain.connect(out);
  tone.start();
  await sound.resume();
  const setLoud = (next) => { gain.gain.value = next ? 0.6 : 0; };
  const track = out.stream.getAudioTracks()[0];
  const stop = track.stop.bind(track);
  track.stop = () => { sound.close().catch(() => {}); stop(); };
  return { stream: out.stream, setLoud, stop: () => track.stop() };
};

navigator.mediaDevices.getUserMedia = async () => {
  const mic = await window.makeToneStream(Boolean(window.loud));
  window.setLoud = (next) => { window.loud = next; mic.setLoud(next); };
  return mic.stream;
};

const socket = window.__deftSocket;
socket.emit = (event, payload) => { window.toServer(event, payload); return socket; };

function Call() {
  const call = window.call = useHuddle(true, window.me);
  const streams = call.getStreams();
  const speaking = useAudioLevels(streams.localStream, window.me, call.remoteStreams);
  window.speaking = Object.fromEntries(speaking);
  window.speakingSize = speaking.size;
  return <div data-active={String(call.active)}>{JSON.stringify(window.speaking)}</div>;
}

const root = createRoot(document.getElementById('root'));
window.unmountCall = () => root.unmount();
root.render(<Call />);
`;

let browser: any;
let script = '';

before(async () => {
  const { outputFiles } = await build({
    stdin: { contents: PAGE, resolveDir: web, sourcefile: 'page.tsx', loader: 'tsx' },
    bundle: true,
    write: false,
    absWorkingDir: web,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"', global: 'globalThis' },
    alias: {
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/components/huddle-overlay': path.join(web, 'src/lib/huddle-call.ts'),
      'simple-peer': path.join(web, 'node_modules/simple-peer/simplepeer.min.js'),
      '@': path.join(web, 'src'),
    },
  });
  script = outputFiles[0].text;
  browser = await chromium.launch({
    headless: true,
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(() => browser?.close());

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type PageSnapshot = {
  active: boolean;
  speaking: Record<string, boolean>;
  speakingSize: number;
  peersSize: number;
  remoteStreamsSize: number;
  rafCalls: number;
  contextStates: string[];
};

async function aCall(t: any) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value; globalThis.process = { env: { NODE_ENV: "test" }, nextTick: (run, ...all) => queueMicrotask(() => run(...all)) };');
  await context.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));

  const pages = new Map<string, any>();
  const room: string[] = [];
  const roster = () => [...room].sort().map((id) => ({ user_id: id, user_name: id, muted: false }));
  const lines = new Map<string, Promise<unknown>>();
  const tell = (id: string, event: string, data: object) => {
    const page = pages.get(id);
    const line = (lines.get(id) ?? Promise.resolve()).then(() =>
      page?.evaluate(([e, d]: any) => (window as any).__deftDeliver(e, d), [event, { huddle_id: 'h1', space_id: 's1', ...data }]),
    ).catch(() => {});
    lines.set(id, line);
    return line;
  };
  const everyone = (event: string, data: object, but?: string) => {
    for (const id of room) if (id !== but) void tell(id, event, data);
  };

  let holdingSignals = false;
  const heldSignals: Array<() => void> = [];
  const signals = new Map<string, Promise<unknown>>();
  const forwardSignal = (from: string, target: string, signalData: unknown) => {
    const pair = `${from} ${target}`;
    const sent = (signals.get(pair) ?? Promise.resolve()).then(() => wait(15)).then(() => {
      if (room.includes(from) && room.includes(target)) {
        void tell(target, 'huddle:signal', { from_user_id: from, signal_data: signalData });
      }
    });
    signals.set(pair, sent);
  };

  const lose = (id: string) => {
    if (!room.includes(id)) return;
    room.splice(room.indexOf(id), 1);
    everyone('huddle:user_left', { user_id: id, participants: roster(), screen_sharer: null });
  };

  await context.exposeBinding('toServer', async ({ page }: any, event: string, payload: any) => {
    const from = [...pages].find(([, one]) => one === page)?.[0];
    if (!from) return undefined;
    if (event === 'huddle:signal') {
      const send = () => forwardSignal(from, payload.target_user_id, payload.signal_data);
      if (holdingSignals) heldSignals.push(send);
      else send();
    } else if (event === 'huddle:leave') {
      lose(from);
    } else if (event === 'huddle:create') {
      if (!room.includes(from)) room.push(from);
      everyone('huddle:user_joined', { user_id: from, participants: roster(), screen_sharer: null }, from);
      void tell(from, 'huddle:joined', { participants: roster(), screen_sharer: null });
    }
    return undefined;
  });

  const on = (id: string, run: (value?: any) => unknown, value?: unknown) => pages.get(id).evaluate(run, value);

  const open = async (id: string, loud: boolean) => {
    const page = await context.newPage();
    pages.set(id, page);
    await page.goto('http://127.0.0.1/');
    await page.evaluate(([name, initialLoud]: [string, boolean]) => {
      (window as any).me = name;
      (window as any).loud = initialLoud;
    }, [id, loud]);
    await page.addScriptTag({ content: script, type: 'module' });
    await page.waitForFunction(() => window.__deftSocketToken === 'mounted-test-token', undefined, { timeout: 5_000 });
  };

  const snapshot = async (id: string): Promise<PageSnapshot> => {
    await pages.get(id).bringToFront();
    return on(id, () => ({
      active: Boolean((window as any).call.active),
      speaking: { ...((window as any).speaking ?? {}) },
      speakingSize: Number((window as any).speakingSize ?? 0),
      peersSize: (window as any).call.getStreams().peers.size,
      remoteStreamsSize: (window as any).call.remoteStreams.size,
      rafCalls: Number((window as any).rafCalls ?? 0),
      contextStates: ((window as any).levelContexts ?? []).map((ctx: AudioContext) => ctx.state),
    })) as Promise<PageSnapshot>;
  };

  const waitUntil = async (id: string, what: string, check: (state: PageSnapshot) => boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    let last: PageSnapshot | null = null;
    while (Date.now() < deadline) {
      last = await snapshot(id);
      if (check(last)) return last;
      await wait(50);
    }
    assert.fail(`${what}: last state ${JSON.stringify(last)}`);
  };

  return {
    on,
    snapshot,
    waitUntil,
    holdSignals: () => { holdingSignals = true; },
    releaseSignals: () => {
      holdingSignals = false;
      while (heldSignals.length > 0) heldSignals.shift()!();
    },
    join: async (id: string, loud = false) => {
      if (!pages.has(id)) await open(id, loud);
      else await on(id, (next: boolean) => { (window as any).loud = next; }, loud);
      await on(id, () => (window as any).call.startHuddle('s1'));
      await waitUntil(id, `${id} joins call`, (state) => state.active, 5_000);
    },
    leave: async (id: string) => {
      await on(id, () => (window as any).call.leaveHuddle());
      const deadline = Date.now() + 5_000;
      while (room.includes(id) && Date.now() < deadline) await wait(20);
      assert.ok(!room.includes(id), `${id} left the room`);
    },
    setLoud: (id: string, loud: boolean) => on(id, (next: boolean) => (window as any).setLoud(next), loud),
  };
}

test('loud then quiet turns the speaking ring on and off again', async (t) => {
  const call = await aCall(t);
  await call.join('ada', false);
  await call.join('ben', true);

  await call.waitUntil('ada', 'remote ring turns on', (s) => s.speaking.ben === true);
  await call.setLoud('ben', false);
  await call.waitUntil('ada', 'remote ring turns off', (s) => s.speaking.ben === false);

  await call.setLoud('ada', true);
  await call.waitUntil('ada', 'local ring turns on', (s) => s.speaking.ada === true);
  await call.setLoud('ada', false);
  await call.waitUntil('ada', 'local ring turns off', (s) => s.speaking.ada === false);
});

test('a stream arriving after the peer is already counted turns the ring on', async (t) => {
  const call = await aCall(t);
  await call.join('ada', false);
  call.holdSignals();
  await call.join('ben', true);

  const counted = await call.waitUntil(
    'ada',
    'peer is counted before stream arrives',
    (s) => s.peersSize === 1 && s.remoteStreamsSize === 0,
    5_000,
  );
  await call.waitUntil(
    'ada',
    'effect ran frames while peer had no stream yet',
    (s) => s.rafCalls >= counted.rafCalls + 20 && s.remoteStreamsSize === 0,
    5_000,
  );

  call.releaseSignals();
  await call.waitUntil('ada', 'ring comes on once remote stream arrives', (s) => s.remoteStreamsSize === 1 && s.speaking.ben === true);
});

test('leaving while loud clears the ring, keeps others working, and rejoining with a new stream works again', async (t) => {
  const call = await aCall(t);
  await call.join('ada', false);
  await call.join('ben', true);
  await call.join('cleo', true);

  await call.waitUntil('ada', 'both remote rings turn on', (s) => s.speaking.ben === true && s.speaking.cleo === true);
  // Keep the callback itself. A destroyed peer may remove all its listeners.
  await call.on('ada', () => {
    const peer = (window as any).call.getStreams().peers.get('ben');
    (window as any).lateStream = peer.listeners('stream')[0];
  });

  await call.leave('ben');
  await call.waitUntil('ada', 'departed ring clears while other stays on', (s) => !('ben' in s.speaking) && s.speaking.cleo === true, 5_000);

  // A late stream event on a dropped peer must neither play audio nor repopulate remoteStreams.
  const stale = await call.on('ada', async () => {
    const fake = await (window as any).makeToneStream(true);
    const beforeAudio = (window as any).audioCount;
    (window as any).lateStream(fake.stream);
    const afterAudio = (window as any).audioCount;
    fake.stop();
    return { beforeAudio, afterAudio };
  }) as { beforeAudio: number; afterAudio: number };
  assert.equal(stale.afterAudio, stale.beforeAudio, 'stale peer does not start audio playback');
  const afterLate = await call.snapshot('ada');
  await call.waitUntil('ada', 'frames after late callback', (s) => s.rafCalls > afterLate.rafCalls + 4);
  assert.equal((await call.snapshot('ada')).remoteStreamsSize, 1, 'only Cleo has a stream');

  await call.setLoud('cleo', false);
  await call.waitUntil('ada', 'remaining person ring turns off', (s) => s.speaking.cleo === false);
  await call.setLoud('cleo', true);
  await call.waitUntil('ada', 'remaining person ring turns back on', (s) => s.speaking.cleo === true);

  await call.join('ben', true);
  await call.waitUntil('ada', 'rejoined person ring works with new stream', (s) => s.speaking.ben === true && s.speaking.cleo === true);

  // Replacing a stream in place while the old stream is still loud drops the old analyser and listens to the new one.
  await call.on('ada', async () => {
    const replacement = await (window as any).makeToneStream(false);
    (window as any).replacement = replacement;
    (window as any).call.getStreams().peers.get('ben').emit('stream', replacement.stream);
  });
  await call.waitUntil('ada', 'replaced stream clears old loud analyser', (s) => !s.speaking.ben, 5_000);
  await call.on('ada', () => (window as any).replacement.setLoud(true));
  await call.waitUntil('ada', 'replacement stream turns ring back on', (s) => s.speaking.ben === true);
  await call.on('ada', () => {
    (window as any).replacement.setLoud(false);
    (window as any).replacement.stop();
  });
});

test('a second stream replaces the sound and leaving detaches every player', async (t) => {
  const call = await aCall(t);
  await call.join('ada', false);
  await call.join('ben', true);
  await call.waitUntil('ada', 'Ben is speaking', (s) => s.speaking.ben === true);
  const playing = await call.on('ada', async () => {
    const w = window as any;
    const peer = w.call.getStreams().peers.get('ben');
    w.replacement = await w.makeToneStream(true);
    peer.emit('stream', w.replacement.stream);
    peer.emit('stream', new MediaStream()); // A stream without sound must leave the microphone alone.
    const sources = w.players.map((p: HTMLAudioElement) => p.srcObject).filter(Boolean);
    return { count: sources.length, replaced: sources[0] === w.replacement.stream };
  });
  assert.deepEqual(playing, { count: 1, replaced: true });
  await call.leave('ada');
  assert.equal(await call.on('ada', () => {
    const w = window as any;
    const detached = w.players.every((p: HTMLAudioElement) => p.paused && p.srcObject === null);
    w.replacement.stop();
    return detached;
  }), true);
});

test('leaving the call and unmounting stop animation frames and close the audio context', async (t) => {
  const call = await aCall(t);
  await call.join('ada', true);
  await call.join('ben', true);

  await call.waitUntil('ada', 'rings turn on during call', (s) => s.speaking.ada === true && s.speaking.ben === true);
  const running = await call.snapshot('ada');
  await call.waitUntil('ada', 'frames run while in a call', (s) => s.rafCalls > running.rafCalls);

  await call.leave('ada');
  await call.waitUntil(
    'ada',
    'leaving clears speaking state and closes AudioContext',
    (s) => !s.active && s.speakingSize === 0 && s.contextStates[0] === 'closed',
    5_000,
  );
  await wait(100);
  const afterLeave = (await call.snapshot('ada')).rafCalls;
  await wait(350);
  const laterLeave = (await call.snapshot('ada')).rafCalls;
  assert.equal(laterLeave, afterLeave, 'no more requestAnimationFrame calls after leaving the call');

  // Joining a next call creates a fresh AudioContext and tracks speaking again.
  await call.join('ada', true);
  await call.waitUntil(
    'ada',
    'next call creates a new AudioContext and tracks speaking',
    (s) => s.speaking.ada === true && s.contextStates.length === 2 && s.contextStates[1] !== 'closed',
  );

  // Unmounting during an active call closes the AudioContext and stops animation frames.
  await call.on('ada', () => (window as any).unmountCall());
  await call.waitUntil('ada', 'unmount closes AudioContext', (s) => s.contextStates[1] === 'closed', 5_000);
  await wait(100);
  const afterUnmount = (await call.snapshot('ada')).rafCalls;
  await wait(350);
  const laterUnmount = (await call.snapshot('ada')).rafCalls;
  assert.equal(laterUnmount, afterUnmount, 'no more requestAnimationFrame calls after unmount');
});
