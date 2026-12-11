import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ACTIVE_WINDOW_MS, ACTIVITY_EVENTS, CHAT_LIST_SHOWN_EVENT, CHAT_SHOWN_EVENT, announceShown, createActivityFilter, createLiveReader, newestShown, pageIsBeingRead, roomListShown, setRoomListShown, shownFor } from './chat-read-while-open';

function harness(openAt: string | null = 'design') {
  const page = { visibilityState: 'visible', focused: true, open: openAt as string | null, hasFocus() { return this.focused; } };
  const clock = { now: 1_000_000 };
  const marks: string[] = [];
  const throughs: string[] = [];
  const pending: Array<{ fn: () => void; live: boolean }> = [];
  const reader = createLiveReader((key, through) => { marks.push(key); throughs.push(`${key}:${through}`); }, () => page, () => page.open, {
    waitMs: 1000,
    now: () => clock.now,
    timers: {
      setTimeout: (fn) => { const timer = { fn, live: true }; pending.push(timer); return timer; },
      clearTimeout: (timer) => { (timer as { live: boolean }).live = false; },
    },
  });
  const tick = () => { for (const timer of pending.splice(0)) if (timer.live) timer.fn(); };
  const idle = (ms: number) => { clock.now += ms; };
  let n = 0;
  /** A message from someone else arrives in chat `key` (the one on screen). */
  const arrive = (key: string) => { n += 1; reader.arrived(key, `m${String(n)}`); return `m${String(n)}`; };
  return { page, marks, throughs, reader, tick, idle, arrive };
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

test('focused and active: a message arriving in the open chat marks it read at once, up to that message', () => {
  const { marks, throughs, reader, idle, arrive } = harness();
  idle(10_000);
  reader.interacted();
  const id = arrive('design');
  assert.deepEqual(marks, ['design']);
  assert.deepEqual(throughs, [`design:${id}`]);
});

test('focused but idle for over a minute (a laptop left open in a meeting): nothing is marked, so the alert goes', () => {
  const { page, marks, reader, idle, tick, arrive } = harness('ops');
  idle(ACTIVE_WINDOW_MS + 1);
  for (let i = 0; i < 3; i += 1) arrive('ops');
  tick();
  reader.returned();
  assert.deepEqual(marks, [], 'regaining focus without touching the page reads nothing');
  page.focused = true;
  assert.deepEqual(marks, []);
});

test('coming back after idle marks the chat read on the first interaction, up to the newest message', () => {
  const { marks, throughs, reader, idle, arrive } = harness('ops');
  idle(5 * ACTIVE_WINDOW_MS);
  arrive('ops');
  const newest = arrive('ops');
  assert.deepEqual(marks, []);
  reader.interacted();
  assert.deepEqual(marks, ['ops']);
  assert.deepEqual(throughs, [`ops:${newest}`]);
  reader.interacted();
  assert.deepEqual(marks, ['ops'], 'further interaction with nothing new marks nothing');
});

test('a burst of messages marks once at once and once more at the end, not per message', () => {
  const { marks, throughs, tick, arrive } = harness();
  const first = arrive('design');
  let last = first;
  for (let i = 0; i < 4; i += 1) last = arrive('design');
  assert.deepEqual(marks, ['design']);
  tick();
  assert.deepEqual(marks, ['design', 'design']);
  assert.deepEqual(throughs, [`design:${first}`, `design:${last}`]);
  tick();
  assert.deepEqual(marks, ['design', 'design'], 'quiet after the burst');
});

test('nothing is marked while the tab is hidden or the window is behind another app', () => {
  const { page, marks, arrive } = harness();
  page.visibilityState = 'hidden';
  arrive('design');
  page.visibilityState = 'visible';
  page.focused = false;
  arrive('design');
  assert.deepEqual(marks, []);
});

test('coming back marks what arrived while away, only for the chat still open', () => {
  const { page, marks, reader, arrive } = harness();
  page.focused = false;
  arrive('design');
  page.focused = true;
  page.open = 'ops';
  reader.returned();
  assert.deepEqual(marks, [], 'another chat is open now: opening design later marks it, as today');
  page.open = 'design';
  reader.returned();
  assert.deepEqual(marks, ['design'], 'regaining focus within a minute of the last interaction');
});

test('the end-of-burst mark is not sent for a person who left or went idle meanwhile', () => {
  const { page, marks, reader, tick, idle, arrive } = harness();
  arrive('design');
  arrive('design');
  page.visibilityState = 'hidden';
  tick();
  assert.deepEqual(marks, ['design']);
  page.visibilityState = 'visible';
  reader.returned();
  assert.deepEqual(marks, ['design', 'design']);

  arrive('design');
  idle(ACTIVE_WINDOW_MS + 1);
  tick();
  tick();
  assert.deepEqual(marks, ['design', 'design'], 'gone idle before the trailing mark');
});

test('switching to another chat before the end of a burst does not mark the chat left behind', () => {
  const { page, marks, reader, tick, arrive } = harness();
  arrive('design');
  arrive('design');
  page.open = 'ops';
  tick();
  assert.deepEqual(marks, ['design'], 'the end-of-burst mark for design is not sent once ops is open');
  reader.interacted();
  assert.deepEqual(marks, ['design'], 'touching ops does not read design');
  page.open = 'design';
  reader.interacted();
  assert.deepEqual(marks, ['design', 'design'], 'back on design: read up to what arrived there');
});

test('dispose stops a waiting mark', () => {
  const { marks, reader, tick, arrive } = harness();
  arrive('design');
  arrive('design');
  reader.dispose();
  tick();
  assert.deepEqual(marks, ['design']);
});

test('the page scrolling itself, a still mouse and script events are not the person', () => {
  assert.equal(ACTIVITY_EVENTS.includes('scroll' as never), false, 'new messages scroll the chat by themselves');
  const counts = createActivityFilter();
  assert.equal(counts({ type: 'pointermove', isTrusted: true, screenX: 100, screenY: 100 }), false, 'the first report only says where the pointer is');
  assert.equal(counts({ type: 'pointermove', isTrusted: true, screenX: 100, screenY: 100 }), false, 'content moving under a still mouse');
  assert.equal(counts({ type: 'pointermove', isTrusted: true, screenX: 104, screenY: 100 }), true, 'the mouse moved');
  assert.equal(counts({ type: 'keydown', isTrusted: false }), false, 'made by script');
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'touchmove']) assert.equal(counts({ type, isTrusted: true }), true, type);
});

test('auto-scrolling to a new message on an idle laptop reads nothing', () => {
  const { marks, reader, idle, arrive } = harness('ops');
  const counts = createActivityFilter();
  idle(ACTIVE_WINDOW_MS + 1);
  arrive('ops');
  // What the page does by itself when the message is drawn: content moves under the resting pointer.
  for (const event of [{ type: 'pointermove', isTrusted: true, screenX: 700, screenY: 400 }, { type: 'pointermove', isTrusted: true, screenX: 700, screenY: 400 }]) {
    if (counts(event)) reader.interacted();
  }
  assert.deepEqual(marks, []);
});

test('the channel view and the thread panel both listen for every activity event, through the filter', () => {
  assert.deepEqual([...ACTIVITY_EVENTS], ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'touchmove']);
  for (const file of ['../app/(app)/layout.tsx', '../components/thread-panel.tsx']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(source, /createLiveReader\(/, file);
    assert.match(source, /const personActed = createActivityFilter\(\);/, file);
    assert.match(source, /const onActivity = \(event: Event\) => \{ if \(personActed\(event as PointerEvent\)\) reader\.interacted\(\); \};/, file);
    assert.match(source, /for \(const event of ACTIVITY_EVENTS\) window\.addEventListener\(event, onActivity, \{ capture: true, passive: true \}\)/, file);
    assert.match(source, /for \(const event of ACTIVITY_EVENTS\) window\.removeEventListener\(event, onActivity, \{ capture: true \}\)/, file);
    assert.match(source, /window\.addEventListener\(CHAT_SHOWN_EVENT, onShown\);/, file);
    assert.match(source, /window\.removeEventListener\(CHAT_SHOWN_EVENT, onShown\);/, file);
  }
  assert.match(readFileSync(new URL('../components/space-chat.tsx', import.meta.url), 'utf8'),
    /const newest = newestShown\(read\.messages\);\s+if \(newest\) announceShown\(window, \{ kind: 'room', key: spaceId, messageId: newest\.id, createdAt: newest\.createdAt \}\);/,
    'the room catch-up announces what it put on screen');
  assert.match(readFileSync(new URL('../components/thread-panel.tsx', import.meta.url), 'utf8'),
    /const newestReply = newestShown\(fetched, \{ replies: true \}\);\s+if \(newestReply\) announceShown\(window, \{ kind: 'thread', key: messageId, messageId: newestReply\.id, createdAt: newestReply\.createdAt \}\);/,
    'the thread catch-up announces what it put on screen');
});

test('messages put on screen by a reconnect catch-up are read like arrivals, by the same rules', () => {
  assert.equal(newestShown([
    { id: 'a', created_at: '2026-12-09T10:00:00.000Z' },
    { id: 'reply', created_at: '2026-12-09T10:00:09.000Z', parent_id: 'a' },
    { id: 'b', created_at: '2026-12-09T10:00:05.000Z' },
  ])?.id, 'b', 'a room counts its own messages, not thread replies');
  assert.deepEqual(newestShown([{ id: 'r1', created_at: '2026-12-09T10:00:00.000Z', parent_id: 'p' }, { id: 'r2', created_at: '2026-12-09T10:00:01.000Z', parent_id: 'p' }], { replies: true }),
    { id: 'r2', createdAt: '2026-12-09T10:00:01.000Z' });
  assert.equal(newestShown([]), null);

  const seen: Event[] = [];
  announceShown({ dispatchEvent: (event: Event) => { seen.push(event); return true; } }, { kind: 'room', key: 'design', messageId: 'b' });
  assert.equal(seen[0].type, CHAT_SHOWN_EVENT);
  assert.deepEqual(shownFor(seen[0], 'room'), { kind: 'room', key: 'design', messageId: 'b' });
  assert.equal(shownFor(seen[0], 'thread'), null, 'a thread reader ignores a room announcement');

  const { marks, throughs, reader, idle } = harness('design');
  idle(ACTIVE_WINDOW_MS + 1);
  reader.arrived('design', 'b');
  assert.deepEqual(marks, [], 'idle: a caught-up message stays unread');
  reader.interacted();
  assert.deepEqual(throughs, ['design:b'], 'the first interaction reads up to it');
});

test('a catch-up announced after a newer live message never moves the reader back', () => {
  const { marks, throughs, reader, idle, tick } = harness('design');
  idle(ACTIVE_WINDOW_MS + 1);
  reader.arrived('design', 'B', '2026-12-09T10:00:05.000Z');
  // The reconnect read started before B and ends at A.
  reader.arrived('design', 'A', '2026-12-09T10:00:01.000Z');
  assert.deepEqual(marks, []);
  reader.interacted();
  assert.deepEqual(throughs, ['design:B'], 'read up to B, the newest on screen');
  reader.arrived('design', 'C', '2026-12-09T10:00:09.000Z');
  reader.arrived('design', 'D');
  tick();
  assert.equal(throughs.at(-1), 'design:D', 'a live message with no time is still taken as the newest');
});

test('messages in the same millisecond are all read up to, whatever order they were announced in', () => {
  const { throughs, reader, idle } = harness('design');
  idle(ACTIVE_WINDOW_MS + 1);
  const sameMillisecond = '2026-12-09T10:00:05.000Z';
  reader.arrived('design', 'B', sameMillisecond);
  reader.arrived('design', 'A', sameMillisecond);
  reader.arrived('design', 'B', sameMillisecond);
  reader.interacted();
  assert.deepEqual(throughs, ['design:B', 'design:A'], 'both sent: the server keeps whichever is really last');
});

/** The layout's room reader, as wired in layout.tsx: arrivals gated on the visited room, reading on the shown list. */
function layoutRoomReader(visited: () => string | null) {
  const page = { visibilityState: 'visible', hasFocus: () => true };
  const clock = { now: 1_000_000 };
  const throughs: string[] = [];
  const events = new EventTarget();
  const openChat = () => { const spaceId = visited(); return spaceId && roomListShown(spaceId) ? spaceId : null; };
  const reader = createLiveReader((key, through) => { throughs.push(`${key}:${through}`); }, () => page, openChat, {
    now: () => clock.now,
    timers: { setTimeout: () => ({}), clearTimeout: () => undefined },
  });
  const onMessage = (spaceId: string, id: string, createdAt?: string) => { if (spaceId === visited()) reader.arrived(spaceId, id, createdAt); };
  const onShown = (event: Event) => { const shown = shownFor(event, 'room'); if (shown && shown.key === visited()) reader.arrived(shown.key, shown.messageId, shown.createdAt); };
  events.addEventListener(CHAT_SHOWN_EVENT, onShown);
  events.addEventListener(CHAT_LIST_SHOWN_EVENT, () => reader.returned());
  return { throughs, events, reader, onMessage, idle: (ms: number) => { clock.now += ms; } };
}

test('a room on its Docs tab reads nothing; what arrived is read when the person goes back to its Chat tab', () => {
  const { throughs, events, reader, onMessage, idle } = layoutRoomReader(() => 'design');
  try {
    setRoomListShown(events, 'design', true);
    setRoomListShown(events, 'design', false); // the Docs tab
    onMessage('design', 'm1', '2026-12-10T10:00:00.000Z');
    announceShown(events, { kind: 'room', key: 'design', messageId: 'm2', createdAt: '2026-12-10T10:00:01.000Z' }); // a reconnect catch-up
    onMessage('design', 'm0', '2026-12-10T09:59:59.000Z'); // an older one announced late
    reader.interacted(); // browsing the documents
    assert.deepEqual(throughs, [], 'the message list is out of sight');
    idle(ACTIVE_WINDOW_MS + 1);
    // Back to Chat, in the browser's order: the press (an activity) comes before the list is shown.
    reader.interacted();
    assert.deepEqual(throughs, []);
    setRoomListShown(events, 'design', true);
    assert.deepEqual(throughs, ['design:m2'], 'read up to the newest that arrived while hidden');
  } finally {
    setRoomListShown(events, 'design', false);
    reader.dispose();
  }
});

test('the list coming back on screen reads nothing for a person who is not at the page', () => {
  const { throughs, events, reader, onMessage, idle } = layoutRoomReader(() => 'design');
  try {
    onMessage('design', 'm1', '2026-12-10T10:00:00.000Z');
    idle(ACTIVE_WINDOW_MS + 1);
    setRoomListShown(events, 'design', true); // the room view mounts on an idle screen
    assert.deepEqual(throughs, []);
    reader.interacted(); // they are back
    assert.deepEqual(throughs, ['design:m1']);
  } finally {
    setRoomListShown(events, 'design', false);
    reader.dispose();
  }
});

test('a visited room whose view is not mounted (a preview, a lost-access notice) is never read', () => {
  const { throughs, reader, onMessage } = layoutRoomReader(() => 'ops');
  try {
    onMessage('ops', 'm1');
    reader.interacted();
    assert.equal(roomListShown('ops'), false);
    assert.deepEqual(throughs, []);
  } finally {
    reader.dispose();
  }
});

test('the room view says when its list is shown, before paint, and the layout reads only such a room', () => {
  const chat = readFileSync(new URL('../components/space-chat.tsx', import.meta.url), 'utf8');
  assert.match(chat, /useLayoutEffect\(\(\) => \{\s+setRoomListShown\(window, spaceId, activeTab === 'chat'\);\s+return \(\) => setRoomListShown\(window, spaceId, false\);\s+\}, \[spaceId, activeTab\]\);/);
  const layout = readFileSync(new URL('../app/(app)/layout.tsx', import.meta.url), 'utf8');
  assert.match(layout, /return spaceId && roomListShown\(spaceId\) \? spaceId : null;/);
  assert.match(layout, /if \(data\.space_id === roomOnPage\(\)\) reader\.arrived\(/, 'arrivals in the visited room are kept while its list is hidden');
  assert.match(layout, /if \(shown && shown\.key === roomOnPage\(\)\) reader\.arrived\(/);
  assert.match(layout, /window\.addEventListener\(CHAT_LIST_SHOWN_EVENT, onReturn\);/);
  assert.match(layout, /window\.removeEventListener\(CHAT_LIST_SHOWN_EVENT, onReturn\);/);
});
