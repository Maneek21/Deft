import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ACTIVE_WINDOW_MS, ACTIVITY_EVENTS, createLiveReader, pageIsBeingRead } from './chat-read-while-open';

function harness() {
  const page = { visibilityState: 'visible', focused: true, hasFocus() { return this.focused; } };
  const clock = { now: 1_000_000 };
  const marks: string[] = [];
  const pending: Array<{ fn: () => void; live: boolean }> = [];
  const reader = createLiveReader((key) => marks.push(key), () => page, {
    waitMs: 1000,
    now: () => clock.now,
    timers: {
      setTimeout: (fn) => { const timer = { fn, live: true }; pending.push(timer); return timer; },
      clearTimeout: (timer) => { (timer as { live: boolean }).live = false; },
    },
  });
  const tick = () => { for (const timer of pending.splice(0)) if (timer.live) timer.fn(); };
  const idle = (ms: number) => { clock.now += ms; };
  return { page, marks, reader, tick, idle };
}

test('a page is being read only while visible, focused and touched within the last minute', () => {
  const at = (visibilityState: string, focused: boolean, idleMs: number) =>
    pageIsBeingRead({ visibilityState, hasFocus: () => focused }, 0, idleMs);
  assert.equal(at('visible', true, 0), true);
  assert.equal(at('visible', true, ACTIVE_WINDOW_MS), true);
  assert.equal(at('visible', true, ACTIVE_WINDOW_MS + 1), false, 'focused but idle for over a minute is not reading');
  assert.equal(at('hidden', true, 0), false);
  assert.equal(at('visible', false, 0), false);
});

test('focused and active: a message arriving in the open chat marks it read at once', () => {
  const { marks, reader, idle } = harness();
  idle(10_000);
  reader.interacted('design');
  reader.arrived('design');
  assert.deepEqual(marks, ['design']);
});

test('focused but idle for over a minute (a laptop left open in a meeting): nothing is marked, so the alert goes', () => {
  const { marks, reader, idle, tick } = harness();
  idle(ACTIVE_WINDOW_MS + 1);
  for (let i = 0; i < 3; i += 1) reader.arrived('ops');
  tick();
  reader.returned('ops');
  assert.deepEqual(marks, [], 'regaining focus without touching the page reads nothing');
});

test('coming back after idle marks the chat read on the first interaction', () => {
  const { marks, reader, idle } = harness();
  idle(5 * ACTIVE_WINDOW_MS);
  reader.arrived('ops');
  assert.deepEqual(marks, []);
  reader.interacted('ops');
  assert.deepEqual(marks, ['ops']);
  reader.interacted('ops');
  assert.deepEqual(marks, ['ops'], 'further interaction with nothing new marks nothing');
});

test('a burst of messages marks once at once and once more at the end, not per message', () => {
  const { marks, reader, tick } = harness();
  for (let i = 0; i < 5; i += 1) reader.arrived('design');
  assert.deepEqual(marks, ['design']);
  tick();
  assert.deepEqual(marks, ['design', 'design']);
  tick();
  assert.deepEqual(marks, ['design', 'design'], 'quiet after the burst');
});

test('nothing is marked while the tab is hidden or the window is behind another app', () => {
  const { page, marks, reader } = harness();
  page.visibilityState = 'hidden';
  reader.arrived('design');
  page.visibilityState = 'visible';
  page.focused = false;
  reader.arrived('dm-ana');
  assert.deepEqual(marks, []);
});

test('coming back marks what arrived while away, only for the chat still open', () => {
  const { page, marks, reader } = harness();
  page.focused = false;
  reader.arrived('design');
  page.focused = true;
  reader.returned('ops');
  assert.deepEqual(marks, [], 'another chat is open now: opening design later marks it, as today');
  reader.returned('design');
  assert.deepEqual(marks, ['design'], 'regaining focus within a minute of the last interaction');
});

test('the end-of-burst mark is not sent for a person who left or went idle meanwhile', () => {
  const { page, marks, reader, tick, idle } = harness();
  reader.arrived('design');
  reader.arrived('design');
  page.visibilityState = 'hidden';
  tick();
  assert.deepEqual(marks, ['design']);
  page.visibilityState = 'visible';
  reader.returned('design');
  assert.deepEqual(marks, ['design', 'design']);

  reader.arrived('design');
  idle(ACTIVE_WINDOW_MS + 1);
  tick();
  tick();
  assert.deepEqual(marks, ['design', 'design'], 'gone idle before the trailing mark');
});

test('dispose stops a waiting mark', () => {
  const { marks, reader, tick } = harness();
  reader.arrived('design');
  reader.arrived('design');
  reader.dispose();
  tick();
  assert.deepEqual(marks, ['design']);
});

test('the channel view and the thread panel both listen for every activity event', () => {
  assert.deepEqual([...ACTIVITY_EVENTS], ['pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart']);
  for (const file of ['../app/(app)/layout.tsx', '../components/thread-panel.tsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /createLiveReader\(/, file);
    assert.match(source, /for \(const event of ACTIVITY_EVENTS\) window\.addEventListener\(event, onActivity, \{ capture: true, passive: true \}\)/, file);
    assert.match(source, /for \(const event of ACTIVITY_EVENTS\) window\.removeEventListener\(event, onActivity, \{ capture: true \}\)/, file);
  }
});
