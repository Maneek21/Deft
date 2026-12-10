/**
 * Blind tester, round 3 (PR #781): a room is "on screen" only while its
 * message list is shown. Models the layout's live-reader wiring exactly as
 * apps/web/src/app/(app)/layout.tsx does it, and SpaceChat's list-shown
 * layout effect as apps/web/src/components/space-chat.tsx does it:
 *
 *  - roomOnPage(): the visited room (path /chat + active space), gates arrivals;
 *  - openChat(): roomOnPage() while roomListShown(it), gates reading;
 *  - CHAT_LIST_SHOWN_EVENT calls reader.returned().
 *
 * Pure: no DOM. Window events go through an EventTarget; activity events are
 * handed to the layout's activity handler as plain objects (an EventTarget
 * would make them untrusted).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ACTIVE_WINDOW_MS,
  CHAT_LIST_SHOWN_EVENT,
  CHAT_SHOWN_EVENT,
  announceShown,
  createActivityFilter,
  createLiveReader,
  roomListShown,
  setRoomListShown,
  shownFor,
  type ActivityEvent,
} from './chat-read-while-open';

const ME = 'me';
let roomCounter = 0;
// The list-shown record is module-wide: every test uses rooms of its own.
const room = (name: string) => `r3-${name}-${++roomCounter}-${Math.random().toString(36).slice(2, 8)}`;
const iso = (ms: number) => new Date(ms).toISOString();

function harness({ start = 1_700_000_000_000, path = '/chat', active = null as string | null } = {}) {
  let clock = start;
  const pending: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  const timers = {
    setTimeout: (fn: () => void, ms: number) => { const t = { at: clock + ms, fn, cancelled: false }; pending.push(t); return t; },
    clearTimeout: (handle: unknown) => { (handle as { cancelled: boolean }).cancelled = true; },
  };
  const win = new EventTarget();
  const page = { visibilityState: 'visible', focused: true, hasFocus() { return this.focused; } };
  const location = { pathname: path };
  const activeSpaceIdRef = { current: active };
  const marks: Array<[string, string]> = [];
  const markTimes: number[] = [];
  let listShownEvents = 0;

  // ---- layout.tsx, verbatim in shape ----
  const roomOnPage = () => (location.pathname.startsWith('/chat') ? activeSpaceIdRef.current : null);
  const openChat = () => {
    const spaceId = roomOnPage();
    return spaceId && roomListShown(spaceId) ? spaceId : null;
  };
  const reader = createLiveReader((spaceId, through) => { marks.push([spaceId, through]); markTimes.push(clock); }, () => page, openChat, { now: () => clock, timers });
  const onMessage = (data: { id?: string; space_id?: string; user_id?: string; parent_id?: string | null; created_at?: string }) => {
    if (!data.id || !data.space_id || data.user_id === ME || data.parent_id) return;
    if (data.space_id === roomOnPage()) reader.arrived(data.space_id, data.id, data.created_at);
  };
  const onShown = (event: Event) => {
    const shown = shownFor(event, 'room');
    if (shown && shown.key === roomOnPage()) reader.arrived(shown.key, shown.messageId, shown.createdAt);
  };
  const onReturn = () => reader.returned();
  const personActed = createActivityFilter();
  const onActivity = (event: ActivityEvent) => { if (personActed(event)) reader.interacted(); };
  const countShown = () => { listShownEvents += 1; };
  win.addEventListener(CHAT_LIST_SHOWN_EVENT, countShown);
  win.addEventListener(CHAT_SHOWN_EVENT, onShown);
  win.addEventListener(CHAT_LIST_SHOWN_EVENT, onReturn);
  win.addEventListener('focus', onReturn);
  win.addEventListener('visibilitychange', onReturn);

  // ---- space-chat.tsx: useLayoutEffect(() => { set(spaceId, tab==='chat'); return () => set(spaceId,false) }, [spaceId, activeTab]) ----
  let mounted: { spaceId: string; tab: 'chat' | 'docs' } | null = null;
  const applyListEffect = (next: { spaceId: string; tab: 'chat' | 'docs' } | null) => {
    if (mounted) setRoomListShown(win, mounted.spaceId, false); // cleanup of the previous run
    mounted = next;
    if (next) setRoomListShown(win, next.spaceId, next.tab === 'chat');
  };

  const h = {
    win, page, location, marks, markTimes, reader,
    get listShownEvents() { return listShownEvents; },
    get now() { return clock; },
    /** Visit a room: the layout's ref is set during its render, before the room view's layout effect. */
    visit(spaceId: string, tab: 'chat' | 'docs' = 'chat') { location.pathname = '/chat'; activeSpaceIdRef.current = spaceId; applyListEffect({ spaceId, tab }); },
    /** The same SpaceChat, another room: its tab is reset to Chat by a later (passive) effect. */
    switchRoomKeepingView(spaceId: string) {
      const tab = mounted?.tab ?? 'chat';
      activeSpaceIdRef.current = spaceId;
      applyListEffect({ spaceId, tab });
      if (tab !== 'chat') applyListEffect({ spaceId, tab: 'chat' });
    },
    /** The Chat/Docs tab, pressed by the person: pointerdown first, then the render's layout effect. */
    pressTab(tab: 'chat' | 'docs', { trusted = true } = {}) {
      onActivity({ type: 'pointerdown', isTrusted: trusted });
      if (mounted) applyListEffect({ spaceId: mounted.spaceId, tab });
    },
    /** A tab change without any input (the room-change reset, a script). */
    setTabSilently(tab: 'chat' | 'docs') { if (mounted) applyListEffect({ spaceId: mounted.spaceId, tab }); },
    /** The room view goes away while the room stays active (preview, lost access). */
    unmountRoomView() { applyListEffect(null); },
    leaveChat(pathname = '/docs') { applyListEffect(null); location.pathname = pathname; },
    message(spaceId: string, id: string, at: number, extra: { user_id?: string; parent_id?: string | null } = {}) {
      onMessage({ id, space_id: spaceId, user_id: extra.user_id ?? 'alice', parent_id: extra.parent_id ?? null, created_at: iso(at) });
    },
    act(event: ActivityEvent = { type: 'pointerdown', isTrusted: true }) { onActivity(event); },
    focus() { page.focused = true; win.dispatchEvent(new Event('focus')); },
    blur() { page.focused = false; },
    hide() { page.visibilityState = 'hidden'; win.dispatchEvent(new Event('visibilitychange')); },
    show() { page.visibilityState = 'visible'; win.dispatchEvent(new Event('visibilitychange')); },
    advance(ms: number) {
      const until = clock + ms;
      for (;;) {
        pending.sort((a, b) => a.at - b.at);
        const next = pending.find((t) => !t.cancelled && t.at <= until);
        if (!next) break;
        pending.splice(pending.indexOf(next), 1);
        clock = next.at;
        next.fn();
      }
      clock = until;
    },
    pendingTimers() { return pending.filter((t) => !t.cancelled).length; },
    dispose() { applyListEffect(null); reader.dispose(); },
  };
  return h;
}

// ───────────────────────── list shown: the basic rule ─────────────────────────

test('r3: a message arriving while the Docs tab hides the list is not read, though the person is active', () => {
  const A = room('docs');
  const h = harness();
  h.visit(A);
  h.pressTab('docs');
  assert.equal(roomListShown(A), false);
  h.advance(5_000);
  h.act();
  h.message(A, 'm1', h.now);
  h.advance(3_000);
  assert.deepEqual(h.marks, [], 'nothing is read while the list is hidden');
  h.dispose();
});

test('r3: pressing the Chat tab reads what arrived on Docs: the press comes first, then the list is shown', () => {
  const A = room('press');
  const h = harness();
  h.visit(A);
  h.pressTab('docs');
  h.advance(10_000);
  h.message(A, 'm1', h.now);
  h.advance(200_000); // idle for well over a minute on Docs
  assert.deepEqual(h.marks, []);
  h.pressTab('chat');
  assert.deepEqual(h.marks, [[A, 'm1']], 'read at once, through the kept message');
  h.advance(5_000);
  assert.deepEqual(h.marks, [[A, 'm1']], 'and once only');
  h.dispose();
});

test('r3: the list shown without any interaction by a person idle for over a minute reads nothing; the first interaction does', () => {
  const A = room('idle-shown');
  const h = harness();
  h.visit(A, 'docs');
  h.message(A, 'm1', h.now);
  h.advance(ACTIVE_WINDOW_MS + 1);
  h.setTabSilently('chat');
  assert.equal(roomListShown(A), true);
  assert.deepEqual(h.marks, [], 'the list came back but the person is not at it');
  h.advance(30 * 60_000);
  assert.deepEqual(h.marks, []);
  h.act({ type: 'keydown', isTrusted: true });
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.dispose();
});

test('r3: the list shown exactly at the edge of the 60 s window still reads; one millisecond later does not', () => {
  const A = room('edge-in');
  const h = harness();
  h.visit(A, 'docs');
  h.act();
  h.message(A, 'm1', h.now);
  h.advance(ACTIVE_WINDOW_MS);
  h.setTabSilently('chat');
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.dispose();

  const B = room('edge-out');
  const g = harness();
  g.visit(B, 'docs');
  g.act();
  g.message(B, 'n1', g.now);
  g.advance(ACTIVE_WINDOW_MS + 1);
  g.setTabSilently('chat');
  assert.deepEqual(g.marks, []);
  g.dispose();
});

test('r3: an untrusted press on the Chat tab is not activity', () => {
  const A = room('untrusted');
  const h = harness();
  h.visit(A, 'docs');
  h.message(A, 'm1', h.now);
  h.advance(ACTIVE_WINDOW_MS + 5_000);
  h.pressTab('chat', { trusted: false });
  assert.equal(roomListShown(A), true);
  assert.deepEqual(h.marks, [], 'a script click does not show a person');
  h.act({ type: 'pointermove', isTrusted: true, screenX: 10, screenY: 10 }); // first move: nothing to compare with
  h.act({ type: 'pointermove', isTrusted: true, screenX: 10, screenY: 10 }); // same place
  assert.deepEqual(h.marks, [], 'a pointermove at the same screen position is not activity');
  h.act({ type: 'pointermove', isTrusted: true, screenX: 11, screenY: 10 });
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.dispose();
});

test('r3: content scrolling by itself is not one of the activity events', async () => {
  const { ACTIVITY_EVENTS } = await import('./chat-read-while-open');
  assert.equal((ACTIVITY_EVENTS as readonly string[]).includes('scroll'), false);
  for (const name of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) {
    assert.ok((ACTIVITY_EVENTS as readonly string[]).includes(name), name);
  }
});

test('r3: the list shown while the window has no focus reads nothing; focus right after the press does', () => {
  const A = room('focus');
  const h = harness();
  h.visit(A, 'docs');
  h.message(A, 'm1', h.now);
  h.advance(5_000);
  h.blur();
  h.pressTab('chat'); // e.g. a press that lands while another window keeps focus
  assert.deepEqual(h.marks, [], 'not focused: not read');
  h.advance(2_000);
  h.focus();
  assert.deepEqual(h.marks, [[A, 'm1']], 'focus within the minute after an interaction reads it');
  h.dispose();
});

test('r3: visibility and focus returns do nothing while the list is still hidden', () => {
  const A = room('hidden-returns');
  const h = harness();
  h.visit(A, 'docs');
  h.message(A, 'm1', h.now);
  h.hide();
  h.show();
  h.blur();
  h.focus();
  h.act();
  h.act({ type: 'wheel', isTrusted: true });
  assert.deepEqual(h.marks, []);
  h.pressTab('chat');
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.dispose();
});

test('r3: the page hidden when the list comes back: read when it is visible again, if the person was active within the minute', () => {
  const A = room('hidden-page');
  const h = harness();
  h.visit(A, 'docs');
  h.message(A, 'm1', h.now);
  h.act();
  h.page.visibilityState = 'hidden';
  h.setTabSilently('chat');
  assert.deepEqual(h.marks, []);
  h.advance(10_000);
  h.show();
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.dispose();
});

// ───────────────────────── bursts and hiding ─────────────────────────

test('r3: a burst on the Chat tab marks at once and once more at the end, through the newest', () => {
  const A = room('burst');
  const h = harness();
  h.visit(A);
  h.message(A, 'm1', h.now);
  h.advance(100); h.message(A, 'm2', h.now);
  h.advance(100); h.message(A, 'm3', h.now);
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.advance(1_000);
  assert.deepEqual(h.marks, [[A, 'm1'], [A, 'm3']]);
  h.dispose();
});

test('r3: the Docs tab opened mid-burst: the burst-end mark is not sent; the Chat tab press reads it', () => {
  const A = room('burst-docs');
  const h = harness();
  h.visit(A);
  h.message(A, 'm1', h.now);
  h.advance(100); h.message(A, 'm2', h.now);
  h.advance(100); h.pressTab('docs');
  h.advance(100); h.message(A, 'm3', h.now);
  h.advance(5_000);
  assert.deepEqual(h.marks, [[A, 'm1']], 'never for a list no longer on screen');
  h.pressTab('chat');
  assert.deepEqual(h.marks, [[A, 'm1'], [A, 'm3']]);
  h.advance(5_000);
  assert.equal(h.marks.length, 2);
  h.dispose();
});

test('r3: back on Chat inside the wait of an earlier mark: read once, at the end of that wait', () => {
  const A = room('inside-wait');
  const h = harness();
  h.visit(A);
  h.message(A, 'm1', h.now); // marked at t=0
  h.advance(100); h.pressTab('docs');
  h.advance(100); h.message(A, 'm2', h.now);
  h.advance(100); h.pressTab('chat');
  const atPress = h.now;
  h.advance(2_000);
  assert.deepEqual(h.marks, [[A, 'm1'], [A, 'm2']]);
  assert.ok(h.markTimes[1]! - atPress <= 1_000, 'within one wait of the press');
  h.dispose();
});

test('r3: hide and show the list repeatedly with nothing new: no extra marks', () => {
  const A = room('flip');
  const h = harness();
  h.visit(A);
  h.message(A, 'm1', h.now);
  h.advance(2_000);
  for (let i = 0; i < 4; i++) { h.pressTab('docs'); h.advance(10); h.pressTab('chat'); h.advance(2_000); }
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.dispose();
});

// ───────────────────────── the list-shown event itself ─────────────────────────

test('r3: setRoomListShown announces only a change to shown; repeated "shown" or "hidden" says nothing', () => {
  const A = room('event');
  const target = new EventTarget();
  const seen: unknown[] = [];
  target.addEventListener(CHAT_LIST_SHOWN_EVENT, (event) => seen.push((event as CustomEvent).detail));
  setRoomListShown(target, A, true);
  setRoomListShown(target, A, true);
  assert.deepEqual(seen, [{ spaceId: A }]);
  setRoomListShown(target, A, false);
  setRoomListShown(target, A, false);
  assert.equal(seen.length, 1);
  assert.equal(roomListShown(A), false);
  setRoomListShown(target, A, true);
  assert.equal(seen.length, 2);
  assert.equal(roomListShown(A), true);
  setRoomListShown(target, A, false);
});

test('r3: the list shown before the event is dispatched (returned() sees it on screen)', () => {
  const A = room('order');
  const target = new EventTarget();
  let shownDuringEvent: boolean | null = null;
  target.addEventListener(CHAT_LIST_SHOWN_EVENT, () => { shownDuringEvent = roomListShown(A); });
  setRoomListShown(target, A, true);
  assert.equal(shownDuringEvent, true);
  setRoomListShown(target, A, false);
});

test('r3: one room shown does not make another shown', () => {
  const A = room('one'); const B = room('other');
  const target = new EventTarget();
  setRoomListShown(target, A, true);
  assert.equal(roomListShown(B), false);
  setRoomListShown(target, A, false);
});

// ───────────────────────── room switches and views without the room ─────────────────────────

test('r3: switching rooms while on Docs: the old room\'s kept message is not read in the new room, and is read on return to it', () => {
  const A = room('switch-a'); const B = room('switch-b');
  const h = harness();
  h.visit(A, 'docs');
  h.message(A, 'a1', h.now);
  h.advance(1_000);
  h.switchRoomKeepingView(B); // tab is reset to Chat for B
  assert.equal(roomListShown(A), false);
  assert.equal(roomListShown(B), true);
  h.act();
  assert.deepEqual(h.marks, [], 'A is not on screen');
  h.message(A, 'a2', h.now); // A is no longer visited: not recorded
  h.message(B, 'b1', h.now);
  assert.deepEqual(h.marks, [[B, 'b1']]);
  h.advance(2_000);
  h.switchRoomKeepingView(A);
  assert.deepEqual(h.marks, [[B, 'b1'], [A, 'a1']], 'only through what reached the screen while A was visited');
  h.dispose();
});

test('r3: a message for another room never reads the room on screen', () => {
  const A = room('mine'); const B = room('theirs');
  const h = harness();
  h.visit(A);
  h.message(B, 'b1', h.now);
  h.advance(2_000);
  assert.deepEqual(h.marks, []);
  h.dispose();
});

test('r3: a /chat view without the room view (preview, lost access) is not on screen; the room view coming back reads', () => {
  const A = room('no-view');
  const h = harness();
  h.visit(A);
  h.unmountRoomView(); // e.g. the lost-access notice replaces SpaceChat while A stays active
  assert.equal(roomListShown(A), false);
  h.act();
  h.message(A, 'm1', h.now);
  h.advance(5_000);
  h.act();
  assert.deepEqual(h.marks, [], 'not read while no list is shown');
  h.visit(A); // access back: SpaceChat mounts on Chat
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.dispose();
});

test('r3: off /chat entirely, arrivals for the active room are not kept for a mark through them', () => {
  const A = room('off-chat');
  const h = harness();
  h.visit(A);
  h.leaveChat('/docs');
  h.message(A, 'm1', h.now);
  h.act();
  h.visit(A);
  assert.deepEqual(h.marks, [], 'the room visit reads it ("up to now"), not the live reader');
  h.dispose();
});

test('r3: the room view unmounted mid-burst: no burst-end mark', () => {
  const A = room('unmount-burst');
  const h = harness();
  h.visit(A);
  h.message(A, 'm1', h.now);
  h.advance(10); h.message(A, 'm2', h.now);
  h.unmountRoomView();
  h.advance(5_000);
  assert.deepEqual(h.marks, [[A, 'm1']]);
  h.dispose();
});

test('r3: own messages, thread replies and id-less events are ignored by the room reader, also while hidden', () => {
  const A = room('ignored');
  const h = harness();
  h.visit(A, 'docs');
  h.message(A, 'own', h.now, { user_id: ME });
  h.message(A, 'reply', h.now, { parent_id: 'p1' });
  h.pressTab('chat');
  assert.deepEqual(h.marks, []);
  h.dispose();
});

// ───────────────────────── catch-up announcements and time order ─────────────────────────

test('r3: a catch-up announced while the list is hidden is kept and read when it is shown', () => {
  const A = room('catchup');
  const h = harness();
  h.visit(A, 'docs');
  announceShown(h.win, { kind: 'room', key: A, messageId: 'c9', createdAt: iso(h.now) });
  h.advance(1_000);
  assert.deepEqual(h.marks, []);
  h.pressTab('chat');
  assert.deepEqual(h.marks, [[A, 'c9']]);
  h.dispose();
});

test('r3: a thread announcement or one for another room is not a room arrival', () => {
  const A = room('ann-a'); const B = room('ann-b');
  const h = harness();
  h.visit(A, 'docs');
  announceShown(h.win, { kind: 'thread', key: A, messageId: 't1', createdAt: iso(h.now) });
  announceShown(h.win, { kind: 'room', key: B, messageId: 'b1', createdAt: iso(h.now) });
  h.win.dispatchEvent(new CustomEvent(CHAT_SHOWN_EVENT, { detail: { kind: 'room', key: A, messageId: 42 } }));
  h.pressTab('chat');
  assert.deepEqual(h.marks, []);
  h.dispose();
});

test('r3: an older catch-up announced after a newer live message, while hidden, never moves the mark back', () => {
  const A = room('older');
  const h = harness();
  h.visit(A, 'docs');
  const t0 = h.now;
  h.message(A, 'live-new', t0 + 500);
  announceShown(h.win, { kind: 'room', key: A, messageId: 'catchup-old', createdAt: iso(t0 + 100) });
  h.pressTab('chat');
  assert.deepEqual(h.marks, [[A, 'live-new']]);
  h.dispose();
});

test('r3: a newer catch-up after an older live message, while hidden, is the one read through', () => {
  const A = room('newer');
  const h = harness();
  h.visit(A, 'docs');
  const t0 = h.now;
  h.message(A, 'live-old', t0);
  announceShown(h.win, { kind: 'room', key: A, messageId: 'catchup-new', createdAt: iso(t0 + 900) });
  h.pressTab('chat');
  assert.deepEqual(h.marks, [[A, 'catchup-new']]);
  h.dispose();
});

test('r3: messages of the same millisecond kept while hidden are all read through, each once', () => {
  const A = room('same-ms');
  const h = harness();
  h.visit(A, 'docs');
  const t0 = h.now;
  h.message(A, 'x1', t0);
  h.message(A, 'x2', t0);
  announceShown(h.win, { kind: 'room', key: A, messageId: 'x2', createdAt: iso(t0) }); // repeated: not doubled
  h.pressTab('chat');
  assert.deepEqual(h.marks.slice().sort(), [[A, 'x1'], [A, 'x2']]);
  h.advance(5_000);
  assert.equal(h.marks.length, 2);
  h.dispose();
});

test('r3: an older message after a newer one in the same burst does not replace it at the burst end', () => {
  const A = room('burst-order');
  const h = harness();
  h.visit(A);
  const t0 = h.now;
  h.message(A, 'n1', t0);
  h.message(A, 'n3', t0 + 300);
  h.message(A, 'n2', t0 + 200);
  h.advance(1_000);
  assert.deepEqual(h.marks, [[A, 'n1'], [A, 'n3']]);
  h.dispose();
});

test('r3: after dispose, the list shown again marks nothing', () => {
  const A = room('dispose');
  const h = harness();
  h.visit(A, 'docs');
  h.message(A, 'm1', h.now);
  h.reader.dispose();
  h.pressTab('chat');
  assert.deepEqual(h.marks, []);
  h.dispose();
});

// ───────────────────────── wiring that cannot be run here ─────────────────────────

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('r3 source: the room view sets its list shown in a layout effect from the Chat tab, and hidden on cleanup', () => {
  const text = source('../components/space-chat.tsx');
  const effect = /useLayoutEffect\(\(\) => \{\s*setRoomListShown\(window, spaceId, activeTab === 'chat'\);\s*return \(\) => setRoomListShown\(window, spaceId, false\);\s*\}, \[spaceId, activeTab\]\);/;
  assert.match(text, effect);
  assert.match(text, /import \{[^}]*\bsetRoomListShown\b[^}]*\} from '@\/lib\/chat-read-while-open'/);
});

test('r3 source: the layout gates arrivals on the visited room and reading on the shown list, and returns on the list-shown event', () => {
  const text = source('../app/(app)/layout.tsx');
  assert.match(text, /const roomOnPage = \(\) => \(window\.location\.pathname\.startsWith\('\/chat'\) \? activeSpaceIdRef\.current : null\);/);
  assert.match(text, /return spaceId && roomListShown\(spaceId\) \? spaceId : null;/);
  assert.match(text, /createLiveReader\(\(spaceId, through\) => \{ void markSpaceRead\(spaceId, through\); \}, \(\) => document, openChat\)/);
  assert.match(text, /if \(data\.space_id === roomOnPage\(\)\) reader\.arrived\(/);
  assert.match(text, /if \(shown && shown\.key === roomOnPage\(\)\) reader\.arrived\(/);
  assert.match(text, /window\.addEventListener\(CHAT_LIST_SHOWN_EVENT, onReturn\);/);
  assert.match(text, /window\.removeEventListener\(CHAT_LIST_SHOWN_EVENT, onReturn\);/);
  assert.doesNotMatch(text, /window\.addEventListener\('scroll'/);
});

test('r3 source: only the joined room view marks its list shown (not the public preview)', () => {
  assert.doesNotMatch(source('../components/public-space-preview.tsx'), /setRoomListShown|CHAT_LIST_SHOWN_EVENT/);
  const page = source('../app/(app)/chat/page.tsx');
  assert.doesNotMatch(page, /setRoomListShown/);
  assert.match(page, /view === 'chat' && effectiveSpaceId && activeSpace \? \(\s*<SpaceChat/);
});
