import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { KEPT_ROOMS, forgetAllRoomHistory, forgetRoomHistory, forgetUnlistedRooms, visitRoomHistory } from '../lib/room-history-cache';
import { clearSessionLocalData } from '../lib/session-local-data';

const row = (id: string, space_id: string) => ({ id, space_id });
const kept = (scope: string | null, room: string) => visitRoomHistory(scope, room).kept.map((message) => message.id);
const keep = (scope: string, room: string, count = 1) => visitRoomHistory(scope, room).keep(Array.from({ length: count }, (_, i) => row(`${room}-${i}`, room)));

beforeEach(forgetAllRoomHistory);

test('a room keeps its newest page, and only its own messages', () => {
  keep('me', 'a', 130);
  assert.equal(kept('me', 'a').length, 100);
  assert.equal(kept('me', 'a').at(-1), 'a-129');
  visitRoomHistory('me', 'b').keep([row('b-1', 'b'), row('x', 'a')]);
  assert.deepEqual(kept('me', 'b'), ['b-1']);
});

test('the eight rooms opened last are kept', () => {
  for (let i = 0; i < KEPT_ROOMS; i++) keep('me', `r${i}`);
  assert.deepEqual(kept('me', 'r0'), ['r0-0']); // opened again
  keep('me', 'one-more');
  assert.deepEqual(kept('me', 'r1'), []);
  assert.deepEqual(kept('me', 'r0'), ['r0-0']);
});

test('another session, or none, gets nothing, and the first finds nothing on return', () => {
  keep('me', 'a');
  assert.deepEqual(kept(null, 'a'), []);
  assert.deepEqual(kept('other', 'a'), []);
  assert.deepEqual(kept('me', 'a'), []);
});

test('the end of the session empties it, and a visit from before keeps nothing after', () => {
  keep('me', 'a');
  const visit = visitRoomHistory('me', 'a');
  clearSessionLocalData();
  visit.keep([row('a-1', 'a')]);
  assert.deepEqual(kept('me', 'a'), []);
});

test('a room forgotten during a visit is not kept when the visit ends', () => {
  keep('me', 'a');
  keep('me', 'b');
  const visit = visitRoomHistory('me', 'a');
  forgetRoomHistory('a');
  visit.keep([row('a-1', 'a')]);
  assert.deepEqual(kept('me', 'a'), []);
  assert.deepEqual(kept('me', 'b'), ['b-0']);
  keep('me', 'a'); // added back: a new visit keeps again
  assert.deepEqual(kept('me', 'a'), ['a-0']);
});

test('rooms a list no longer has are forgotten, the open one too when its visit ends', () => {
  keep('me', 'a');
  keep('me', 'b');
  const open = visitRoomHistory('me', 'c');
  forgetUnlistedRooms(new Set(['a']));
  open.keep([row('c-1', 'c')]);
  assert.deepEqual([kept('me', 'a'), kept('me', 'b'), kept('me', 'c')], [['a-0'], [], []]);
});
