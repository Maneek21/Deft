import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSessionCacheScope,
  getActiveSessionCacheScope,
  getActiveSessionRole,
  isActiveSessionCacheKey,
  onActiveSessionCacheScopeChange,
  onActiveSessionRoleChange,
  sessionSWRKey,
  sessionSWRPath,
  sessionSWRScope,
  setActiveSessionCacheScope,
  setActiveSessionRole,
} from './session-cache';

function token(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
}

test('session cache scope isolates account, organization, server session, and local relogin epoch', () => {
  const first = createSessionCacheScope({
    accessToken: token({ id: 'user-a', org_id: 'org-a', sid: 'session-a' }),
    authenticatedUserId: 'user-a',
    authenticatedOrgId: 'org-a',
    authEpoch: 1,
  });
  const replacement = createSessionCacheScope({
    accessToken: token({ id: 'user-b', org_id: 'org-b', sid: 'session-b' }),
    authenticatedUserId: 'user-b',
    authenticatedOrgId: 'org-b',
    authEpoch: 2,
  });
  const reloginWithoutSid = createSessionCacheScope({
    accessToken: token({ id: 'user-a', org_id: 'org-a' }),
    authenticatedUserId: 'user-a',
    authenticatedOrgId: 'org-a',
    authEpoch: 3,
  });
  const secondReloginWithoutSid = createSessionCacheScope({
    accessToken: token({ id: 'user-a', org_id: 'org-a' }),
    authenticatedUserId: 'user-a',
    authenticatedOrgId: 'org-a',
    authEpoch: 4,
  });

  assert.notEqual(first, replacement);
  assert.notEqual(reloginWithoutSid, secondReloginWithoutSid);
});

test('JWT claims only refine a scope when they match the authenticated user and organization', () => {
  const mismatched = createSessionCacheScope({
    accessToken: token({ id: 'attacker', org_id: 'other-org', sid: 'forged-session' }),
    authenticatedUserId: 'user-a',
    authenticatedOrgId: 'org-a',
    authEpoch: 7,
  });
  assert.match(mismatched, /org-a:user-a:legacy:7/u);
  assert.doesNotMatch(mismatched, /forged-session/u);
});

test('access-token rotation inside one authenticated session keeps the cache namespace stable', () => {
  const first = createSessionCacheScope({
    accessToken: token({ id: 'user-a', org_id: 'org-a', sid: 'session-a', exp: 10 }),
    authenticatedUserId: 'user-a',
    authenticatedOrgId: 'org-a',
    authEpoch: 5,
  });
  const rotated = createSessionCacheScope({
    accessToken: token({ id: 'user-a', org_id: 'org-a', sid: 'session-a', exp: 20 }),
    authenticatedUserId: 'user-a',
    authenticatedOrgId: 'org-a',
    authEpoch: 5,
  });
  assert.equal(first, rotated);
});

test('late old-session results remain unreachable from the replacement-session key', () => {
  const oldScope = 'org-a:user-a:session-a:1';
  const newScope = 'org-b:user-b:session-b:2';
  const oldKey = sessionSWRKey(oldScope, '/api/modules');
  const newKey = sessionSWRKey(newScope, '/api/modules');
  assert.ok(oldKey && newKey);

  const cache = new Map<string, unknown>();
  cache.set(oldKey, { modules: [{ id: 'private-a' }] });
  assert.equal(cache.get(newKey), undefined);
  assert.equal(sessionSWRPath(oldKey), '/api/modules');
});

test('global invalidation can target only the active session, including infinite keys', () => {
  const active = 'org-a:user-a:session-a:1';
  const inactive = 'org-b:user-b:session-b:2';
  setActiveSessionCacheScope(active);
  assert.equal(getActiveSessionCacheScope(), active);

  const activeKey = sessionSWRKey(active, '/api/modules/contacts/records');
  const inactiveKey = sessionSWRKey(inactive, '/api/modules/contacts/records');
  assert.ok(activeKey && inactiveKey);
  assert.equal(isActiveSessionCacheKey(activeKey), true);
  assert.equal(isActiveSessionCacheKey(`${INFINITE_PREFIX}${activeKey}`), true);
  assert.equal(isActiveSessionCacheKey(inactiveKey), false);
  assert.equal(sessionSWRScope(activeKey), active);

  setActiveSessionCacheScope(null);
  assert.equal(isActiveSessionCacheKey(activeKey), false);
});

test('nested setActiveSessionCacheScope transitions are delivered in chronological order without stale replays', (t) => {
  setActiveSessionCacheScope('scope-a');
  const firstEvents: string[] = [];
  const secondEvents: string[] = [];

  const unsubFirst = onActiveSessionCacheScopeChange((nextScope, prevScope) => {
    firstEvents.push(`${String(prevScope)}->${String(nextScope)}`);
    if (nextScope === 'scope-b') {
      setActiveSessionCacheScope('scope-c');
    }
  });
  const unsubSecond = onActiveSessionCacheScopeChange((nextScope, prevScope) => {
    secondEvents.push(`${String(prevScope)}->${String(nextScope)}`);
  });
  t.after(() => {
    unsubFirst();
    unsubSecond();
    setActiveSessionCacheScope(null);
  });

  setActiveSessionCacheScope('scope-b');
  assert.equal(getActiveSessionCacheScope(), 'scope-c');
  assert.deepEqual(firstEvents, ['scope-a->scope-b', 'scope-b->scope-c']);
  assert.deepEqual(secondEvents, ['scope-a->scope-b', 'scope-b->scope-c']);

  // Round-trip nested transition (scope-x -> scope-y -> scope-z -> scope-y) also stays strictly ordered.
  firstEvents.length = 0;
  secondEvents.length = 0;
  unsubFirst();
  unsubSecond();

  setActiveSessionCacheScope('scope-x');
  const roundTripFirst: string[] = [];
  const roundTripSecond: string[] = [];
  let triggeredRoundTrip = false;
  const unsubRt1 = onActiveSessionCacheScopeChange((nextScope, prevScope) => {
    roundTripFirst.push(`${String(prevScope)}->${String(nextScope)}`);
    if (nextScope === 'scope-y' && !triggeredRoundTrip) {
      triggeredRoundTrip = true;
      setActiveSessionCacheScope('scope-z');
      setActiveSessionCacheScope('scope-y');
    }
  });
  const unsubRt2 = onActiveSessionCacheScopeChange((nextScope, prevScope) => {
    roundTripSecond.push(`${String(prevScope)}->${String(nextScope)}`);
  });
  t.after(() => {
    unsubRt1();
    unsubRt2();
    setActiveSessionCacheScope(null);
  });

  setActiveSessionCacheScope('scope-y');
  assert.equal(getActiveSessionCacheScope(), 'scope-y');
  assert.deepEqual(roundTripFirst, [
    'scope-x->scope-y',
    'scope-y->scope-z',
    'scope-z->scope-y',
  ]);
  assert.deepEqual(roundTripSecond, [
    'scope-x->scope-y',
    'scope-y->scope-z',
    'scope-z->scope-y',
  ]);
});

test('nested setActiveSessionRole transitions are delivered in chronological order with active scope', (t) => {
  setActiveSessionCacheScope('org-1:u-1:s1:1');
  const firstEvents: string[] = [];
  const secondEvents: string[] = [];

  const unsubFirst = onActiveSessionRoleChange((nextRole, prevRole, scope) => {
    firstEvents.push(`${String(prevRole)}->${String(nextRole)}@${String(scope)}`);
    if (nextRole === 'member') {
      setActiveSessionRole('guest');
    }
  });
  const unsubSecond = onActiveSessionRoleChange((nextRole, prevRole, scope) => {
    secondEvents.push(`${String(prevRole)}->${String(nextRole)}@${String(scope)}`);
  });
  t.after(() => {
    unsubFirst();
    unsubSecond();
    setActiveSessionCacheScope(null);
    setActiveSessionRole(null);
  });

  setActiveSessionRole('member');
  assert.equal(getActiveSessionRole(), 'guest');
  assert.deepEqual(firstEvents, [
    'null->member@org-1:u-1:s1:1',
    'member->guest@org-1:u-1:s1:1',
  ]);
  assert.deepEqual(secondEvents, [
    'null->member@org-1:u-1:s1:1',
    'member->guest@org-1:u-1:s1:1',
  ]);
});

const INFINITE_PREFIX = '$inf$';
