import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveReader, pageIsBeingRead } from './chat-read-while-open';

function harness() {
  const page = { visibilityState: 'visible', focused: true, hasFocus() { return this.focused; } };
  const marks: string[] = [];
  const pending: Array<{ fn: () => void; live: boolean }> = [];
  const reader = createLiveReader((key) => marks.push(key), () => page, 1000, {
    setTimeout: (fn) => { const timer = { fn, live: true }; pending.push(timer); return timer; },
    clearTimeout: (timer) => { (timer as { live: boolean }).live = false; },
  });
  const tick = () => { for (const timer of pending.splice(0)) if (timer.live) timer.fn(); };
  return { page, marks, reader, tick };
}

test('a page is being read only while it is visible and has focus', () => {
  assert.equal(pageIsBeingRead({ visibilityState: 'visible', hasFocus: () => true }), true);
  assert.equal(pageIsBeingRead({ visibilityState: 'hidden', hasFocus: () => true }), false);
  assert.equal(pageIsBeingRead({ visibilityState: 'visible', hasFocus: () => false }), false);
});

test('a message arriving in the open chat marks it read at once', () => {
  const { marks, reader } = harness();
  reader.arrived('design');
  assert.deepEqual(marks, ['design']);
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
  assert.deepEqual(marks, ['design']);
  reader.returned('design');
  assert.deepEqual(marks, ['design'], 'coming back with nothing new marks nothing');
});

test('the end-of-burst mark is not sent for a page left in the meantime', () => {
  const { page, marks, reader, tick } = harness();
  reader.arrived('design');
  reader.arrived('design');
  page.visibilityState = 'hidden';
  tick();
  assert.deepEqual(marks, ['design']);
  page.visibilityState = 'visible';
  reader.returned('design');
  assert.deepEqual(marks, ['design', 'design']);
});

test('dispose stops a waiting mark', () => {
  const { marks, reader, tick } = harness();
  reader.arrived('design');
  reader.arrived('design');
  reader.dispose();
  tick();
  assert.deepEqual(marks, ['design']);
});
