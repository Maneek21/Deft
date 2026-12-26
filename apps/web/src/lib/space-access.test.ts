import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_ROOM_ACCESS_MESSAGE,
  isScopedSpaceListKey,
  isSpaceCacheKey,
  isSpaceOpen,
  leavingRoom,
  mustLeaveLostSpace,
  onSpaceAccessLost,
  dropSpaceThread,
  LostSpaceLedger,
  readdReopen,
  readSpaceListThroughLedger,
  showsNoAccessNotice,
  withoutSpace,
} from './space-access';
import { chatViewFor } from './public-spaces';
import { sessionSWRKey } from './session-cache';
import { clearSessionLocalData } from './session-local-data';

function fakeSocket() {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    on: (event: string, l: (data: unknown) => void) => { (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(l); },
    off: (event: string, l: (data: unknown) => void) => { listeners.get(event)?.delete(l); },
    deliver: (event: string, data: unknown) => { for (const l of [...(listeners.get(event) ?? [])]) l(data); },
    count: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
  };
}

test('W2-LIFE-003: access-lost and archive events reach the handler with the space id only', () => {
  const socket = fakeSocket();
  const seen: Array<[string, string]> = [];
  const stop = onSpaceAccessLost(socket, (id, reason) => seen.push([id, reason]));
  socket.deliver('space:access_lost', { space_id: 'room-a' });
  socket.deliver('space:deleted', { id: 'room-b' });
  socket.deliver('space:access_lost', { id: 'wrong-shape' });
  socket.deliver('space:access_lost', null);
  socket.deliver('space:deleted', { space_id: 'wrong-shape' });
  assert.deepEqual(seen, [['room-a', 'removed'], ['room-b', 'archived']]);
  stop();
  assert.equal(socket.count(), 0);
  socket.deliver('space:access_lost', { space_id: 'room-c' });
  assert.equal(seen.length, 2);
});

test('W2-LIFE-003: losing a space drops it from the list, badges, active space and open thread', () => {
  const state = {
    spaces: [{ id: 'room-a', name: 'Secret' }, { id: 'room-b', name: 'Kept' }],
    activeSpaceId: 'room-a',
    unreadCounts: new Map([['room-a', 3], ['room-b', 1]]),
    mentionCounts: new Map([['room-a', 1]]),
    threadMessage: { id: 'm1', space_id: 'room-a', content: 'CANARY-OLD' },
  };
  const next = withoutSpace(state, 'room-a');
  assert.deepEqual(next.spaces.map((s) => s.id), ['room-b']);
  assert.equal(next.activeSpaceId, null);
  assert.deepEqual([...next.unreadCounts], [['room-b', 1]]);
  assert.deepEqual([...next.mentionCounts], []);
  assert.equal(next.threadMessage, null);
  assert.doesNotMatch(JSON.stringify({ ...next, unreadCounts: [...next.unreadCounts] }), /room-a|CANARY-OLD/);
  // The original state is not mutated; another space's thread is kept.
  assert.equal(state.unreadCounts.get('room-a'), 3);
  const other = withoutSpace({ ...state, activeSpaceId: 'room-b', threadMessage: { id: 'm2', space_id: 'room-b', content: 'kept' } }, 'room-a');
  assert.equal(other.activeSpaceId, 'room-b');
  assert.equal(other.threadMessage?.id, 'm2');
  // A thread opened without its space recorded goes with the room that was open.
  const unlabelled = { id: 'm3', content: 'CANARY-OLD' } as { id: string; space_id?: string; content: string };
  assert.equal(withoutSpace({ ...state, threadMessage: unlabelled }, 'room-a').threadMessage, null);
  assert.equal(withoutSpace({ ...state, activeSpaceId: 'room-b', threadMessage: unlabelled }, 'room-a').threadMessage?.id, 'm3');
  assert.equal(dropSpaceThread(unlabelled, 'room-a', true), null);
  assert.equal(dropSpaceThread(unlabelled, 'room-a', false), unlabelled);
});

test('W2-LIFE-003: the lost space is open when the chat URL names it, or it is active with none named', () => {
  assert.equal(isSpaceOpen('/chat', '?space=room-a', 'room-b', 'room-a'), true);
  assert.equal(isSpaceOpen('/chat', '?space=room-b&thread=t', 'room-a', 'room-a'), false);
  assert.equal(isSpaceOpen('/chat', '', 'room-a', 'room-a'), true);
  assert.equal(isSpaceOpen('/tasks', '?space=room-a', 'room-a', 'room-a'), false);
});

test('W2-LIFE-003: the screen leaves a lost private room or archive; a member keeps a public room as preview', () => {
  assert.equal(mustLeaveLostSpace('removed', { type: 'private' }, true), true);
  assert.equal(mustLeaveLostSpace('removed', { type: 'dm' }, true), true);
  assert.equal(mustLeaveLostSpace('removed', { type: 'public' }, false), true, 'a guest cannot read a public room it left');
  assert.equal(mustLeaveLostSpace('removed', undefined, true), true);
  assert.equal(mustLeaveLostSpace('removed', { type: 'public' }, true), false);
  assert.equal(mustLeaveLostSpace('archived', { type: 'public' }, true), true);
});

test('W2-LIFE-003: cached content keys of the lost space are found, other spaces are kept', () => {
  assert.equal(isSpaceCacheKey('/api/agent/actions/pending-by-space?space_id=room-a', 'room-a'), true);
  assert.equal(isSpaceCacheKey('/api/work-intents?space_id=room-a&limit=100', 'room-a'), true);
  assert.equal(isSpaceCacheKey('/api/spaces/room-a/canvas', 'room-a'), true);
  assert.equal(isSpaceCacheKey('/api/messages/room-a?cursor=x', 'room-a'), true);
  assert.equal(isSpaceCacheKey('/api/work-intents?space_id=room-ab&limit=100', 'room-a'), false);
  assert.equal(isSpaceCacheKey('/api/spaces/room-ab/canvas', 'room-a'), false);
  assert.equal(isSpaceCacheKey(['/api/spaces/room-a'], 'room-a'), false);
  assert.equal(isSpaceCacheKey('/api/spaces/room-a', ''), false);
});

test('W2-LIFE-003: the chat page shows the no-access notice instead of the lost room, until another room is opened', () => {
  assert.equal(NO_ROOM_ACCESS_MESSAGE, 'You no longer have access to this room');
  assert.equal(showsNoAccessNotice('room-a', 'room-a'), true);
  assert.equal(showsNoAccessNotice(null, 'room-a'), true);
  assert.equal(showsNoAccessNotice('room-b', 'room-a'), false);
  assert.equal(showsNoAccessNotice('room-a', null), false);
  // After the drop the lost room is not joined, so without the notice it would
  // fall to the read-only preview; with the notice the page shows the message.
  assert.equal(chatViewFor('room-a', ['room-b'], 'room-a'), 'preview');
});

test('W2-LIFE-003: a list read started before a loss cannot bring the space back; a re-add can', () => {
  const ledger = new LostSpaceLedger();
  const rooms = [{ id: 'room-a' }, { id: 'room-b' }];
  const before = ledger.mark();
  ledger.lose('room-a');
  assert.deepEqual(ledger.filterRead(rooms, before).map((r) => r.id), ['room-b'], 'stale read (e.g. the first load) drops the lost room');
  assert.equal(ledger.isLost('room-a'), true);
  // A loss of an unrelated room does not touch another room's re-add.
  ledger.regain('room-a');
  const afterReadd = ledger.mark();
  ledger.lose('room-z');
  assert.equal(ledger.isLost('room-a'), false);
  assert.deepEqual(ledger.filterRead(rooms, afterReadd).map((r) => r.id), ['room-a', 'room-b']);
  // Removed again while the re-add's read is in flight: that read drops it.
  ledger.lose('room-a');
  assert.deepEqual(ledger.filterRead(rooms, afterReadd).map((r) => r.id), ['room-b']);
  assert.equal(ledger.isLost('room-a'), true);
  // A read started after the loss that still lists the room means it was re-added.
  const fresh = ledger.mark();
  assert.deepEqual(ledger.filterRead(rooms, fresh).map((r) => r.id), ['room-a', 'room-b']);
  assert.equal(ledger.isLost('room-a'), false);
});

test('W2-LIFE-003: a re-added room reopens once any list read shows it, whichever read that is', () => {
  assert.equal(readdReopen(null, ['room-a'], 'room-a'), 'none');
  // The re-add's own read was superseded (e.g. by an unrelated archive's read) and returned nothing.
  assert.equal(readdReopen('room-a', ['room-b'], 'room-a'), 'wait');
  // The superseding read lists the room: reopen.
  assert.equal(readdReopen('room-a', ['room-b', 'room-a'], 'room-a'), 'reopen');
  // The person moved on (notice cleared or another room's notice): forget it.
  assert.equal(readdReopen('room-a', ['room-a'], null), 'drop');
  assert.equal(readdReopen('room-a', ['room-a'], 'room-z'), 'drop');
});

test('W2-LIFE-003: re-adding the person brings the room back as chat', () => {
  const state = { spaces: [{ id: 'room-b' }], activeSpaceId: null, unreadCounts: new Map(), mentionCounts: new Map(), threadMessage: null };
  const reloaded = { ...state, spaces: [...state.spaces, { id: 'room-a' }] };
  assert.equal(chatViewFor('room-a', reloaded.spaces.map((s) => s.id), 'room-a'), 'chat');
});

// B4 fix round 2 (ruling 14): a screen's own scoped chat list (the Inbox's chat names) drops a lost chat as the layout's list does.

test("B4: the scoped chat list keys are found; a chat's own keys and other lists are not", () => {
  assert.equal(isScopedSpaceListKey(sessionSWRKey('scope-a', '/api/spaces')), true);
  assert.equal(isScopedSpaceListKey(sessionSWRKey('scope-b', '/api/spaces')), true);
  assert.equal(isScopedSpaceListKey(sessionSWRKey('scope-a', '/api/spaces/room-a')), false);
  assert.equal(isScopedSpaceListKey(sessionSWRKey('scope-a', '/api/spaces?archived=1')), false);
  assert.equal(isScopedSpaceListKey(sessionSWRKey('scope-a', '/api/members')), false);
  assert.equal(isScopedSpaceListKey('/api/spaces'), false, "an unscoped key is the layout's own read, not a cached list");
  assert.equal(isScopedSpaceListKey(undefined), false);
  assert.equal(isScopedSpaceListKey(['/api/spaces']), false);
});

test("B4: a chat list read through the loss record can't bring back a chat lost while it was in flight", async () => {
  const ledger = new LostSpaceLedger();
  let answer!: (spaces: Array<{ id: string; name: string }>) => void;
  const inFlight = readSpaceListThroughLedger(ledger, () => new Promise<Array<{ id: string; name: string }>>((resolve) => { answer = resolve; }));
  // Lost while the read is in flight; the server's answer, from before the loss, still lists it.
  ledger.lose('room-design');
  answer([{ id: 'room-design', name: 'design' }, { id: 'room-b', name: 'b' }]);
  assert.deepEqual((await inFlight).map((space) => space.id), ['room-b']);
  // A read that starts after the loss and still finds it: the person was added back.
  const later = await readSpaceListThroughLedger(ledger, async () => [{ id: 'room-design', name: 'design' }]);
  assert.deepEqual(later.map((space) => space.id), ['room-design']);
  // Without a record (no layout), the answer is kept as it is.
  assert.deepEqual((await readSpaceListThroughLedger(undefined, async () => [{ id: 'x', name: 'x' }])).map((space) => space.id), ['x']);
});

test('a room that one person was leaving is not one that the next person leaves', () => {
  leavingRoom.begin('room-a');
  assert.equal(leavingRoom.has('room-a'), true);
  clearSessionLocalData();
  assert.equal(leavingRoom.has('room-a'), false);
});
