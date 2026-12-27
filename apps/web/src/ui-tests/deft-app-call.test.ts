/**
 * The invitation to a call in the phone app: the page rings only where the phone does not ring by itself
 * (lib/deft-app.ts appPushRings), and only while the invitation is still there.
 *
 * Run: pnpm --filter @deft/web exec tsx --test src/ui-tests/deft-app-call.test.ts
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { act, createElement } from 'react';
import { openPage } from './appearance-dom';
import { settled } from './appearance-server';
import { HuddleRingToast } from '@/components/huddle-ring-toast';
import { clearSessionLocalData, sessionHeldBy } from '@/lib/session-local-data';

type Ring = Parameters<typeof HuddleRingToast>[0]['rings'][0];
const RING = { id: 'r1', huddle_id: 'h1', space_id: 's1', space_name: 'yard', created_by_name: 'Kai Moreno', participants: [{}] } as unknown as Ring;
const noop = () => {};

async function setup(t: TestContext, phoneRings: () => Promise<boolean>) {
  const page = openPage({ path: '/chat' });
  let sounds = 0;
  const put = (name: string, value: unknown) => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => { if (saved) Object.defineProperty(globalThis, name, saved); else delete (globalThis as Record<string, unknown>)[name]; });
  };
  // Without locks: a call holds them a moment longer than its test (lib/call-ring.ts), and the next one would wait.
  put('navigator', { userAgent: 'test' });
  put('IntersectionObserver', class { observe() {} disconnect() {} });
  put('AudioContext', class {
    state = 'running'; currentTime = 0; destination = {};
    constructor() { sounds += 1; }
    createGain = () => ({ gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} });
    createOscillator = () => ({ frequency: {}, connect() {}, start() {}, stop() {} });
    close = async () => {};
  });
  sessionHeldBy('ana');
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(page.window.document.body.appendChild(page.window.document.createElement('div')));
  const show = (rings: Ring[]) => act(async () => {
    root.render(createElement(HuddleRingToast, { rings, spaces: [], busy: false, phoneRings, onJoin: noop, onDismiss: noop }));
    await settled();
  });
  const close = () => act(async () => { root.unmount(); await settled(); });
  t.after(async () => { await close(); sessionHeldBy(undefined); page.close(); });
  await show([RING]);
  return { page, show, close, sounds: () => sounds };
}

test('the phone rings by itself: the page is silent; else, and when nobody can say, the page rings once', async (t) => {
  for (const [name, phoneRings, sounds] of [
    ['the phone rings', async () => true, 0],
    ['it does not', async () => false, 1],
    ['nobody can say', async () => { throw new Error('no answer'); }, 1],
  ] as Array<[string, () => Promise<boolean>, number]>) await t.test(name, async (one) => {
    const f = await setup(one, phoneRings);
    assert.equal(f.sounds(), sounds);
    await f.show([{ ...RING }]);
    assert.equal(f.sounds(), sounds);
  });
});

for (const how of ['dismissed', 'signed out, and somebody else signed in', 'the session refused by the server, the page not left yet']) test(`${how} while the server is asked: nothing rings, and nothing is kept for the next person`, async (t) => {
  let answer: (rings: boolean) => void = noop;
  const f = await setup(t, () => new Promise((resolve) => { answer = resolve; }));
  assert.equal(f.sounds(), 0, 'still asking');
  if (how === 'dismissed') await f.show([]);
  else if (how.startsWith('the session')) clearSessionLocalData();
  else {
    await f.close();
    sessionHeldBy('ben');
  }
  await act(async () => { answer(false); await settled(); });
  assert.equal(f.sounds(), 0);
  assert.equal(f.page.stored('deft-call-rang'), null);
});
