/**
 * Run: pnpm exec tsx --test apps/web/src/ui-tests/return-address.test.ts
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { forgetReturnAddress, rememberLinkAddress, rememberReturnAddress, safePostLoginDestination, sessionSeen, startPage, takeReturnAddress } from '@/lib/return-address';

function browser(t: TestContext, address: string, { refused = false, navigation = 'navigate' } = {}) {
  const url = new URL(address, 'https://deft.test');
  const kept = new Map<string, string>();
  const refuse = () => { throw new Error('storage is refused'); };
  const values: Record<string, unknown> = {
    window: { location: { pathname: url.pathname, search: url.search, hash: url.hash } },
    sessionStorage: refused ? { getItem: refuse, setItem: refuse, removeItem: refuse } : {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => { kept.set(key, value); },
      removeItem: (key: string) => { kept.delete(key); },
    },
    performance: { getEntriesByType: () => [{ type: navigation }] },
  };
  const before = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  startPage();
  t.after(() => {
    startPage();
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return kept;
}

test('a link opened signed out is kept whole and given back once', (t) => {
  browser(t, '/tasks?task=OPS-42&view=list#activity');
  rememberLinkAddress();
  assert.equal(takeReturnAddress('user-a'), '/tasks?task=OPS-42&view=list#activity');
  assert.equal(takeReturnAddress('user-a'), null);
});

test('an address left by an ended session is only for the person who had it', (t) => {
  browser(t, '/chat?space=room-1');
  rememberReturnAddress('user-a');
  assert.equal(takeReturnAddress('user-b'), null);
  assert.equal(takeReturnAddress('user-a'), null, 'gone once somebody else has signed in');
  rememberReturnAddress('user-a');
  assert.equal(takeReturnAddress('user-a'), '/chat?space=room-1');
});

test('an address kept later by a page of its own is anyone\'s, whoever had the one before', (t) => {
  const kept = browser(t, '/chat?space=room-1');
  rememberReturnAddress('user-a');
  kept.set('deft-redirect-after-login', '/oauth/authorize?client_id=local');
  assert.equal(takeReturnAddress('user-b'), '/oauth/authorize?client_id=local');
});

test('the page of an ended session is not taken for an opened link', (t) => {
  browser(t, '/chat?space=room-1');
  sessionSeen();
  rememberLinkAddress();
  assert.equal(takeReturnAddress('user-b'), null);
  startPage();
  rememberReturnAddress('user-a');
  rememberLinkAddress();
  assert.equal(takeReturnAddress('user-b'), null, 'the owner stays with the address');
});

test('a link opened with a stored session that is refused is only for the person of that session', (t) => {
  browser(t, '/tasks?task=OPS-42');
  rememberLinkAddress('user-a');
  assert.equal(takeReturnAddress('user-b'), null);
  startPage();
  rememberLinkAddress('user-a');
  assert.equal(takeReturnAddress('user-a'), '/tasks?task=OPS-42');
});

test('going back to a page after signing out does not keep it for the next person', (t) => {
  browser(t, '/d/plan', { navigation: 'back_forward' });
  rememberLinkAddress();
  assert.equal(takeReturnAddress('user-b'), null);
});

test('a sign-out forgets the address', (t) => {
  browser(t, '/tasks?task=OPS-42');
  rememberLinkAddress();
  forgetReturnAddress();
  assert.equal(takeReturnAddress('user-a'), null);
});

test('the one-time code of a connection is not kept', (t) => {
  const kept = browser(t, '/apps/connections/callback?code=one-time&state=s');
  rememberLinkAddress();
  rememberReturnAddress('user-a');
  assert.deepEqual([...kept.values()], []);
});

test('refused storage loses the address and nothing else', (t) => {
  browser(t, '/tasks?task=OPS-42', { refused: true });
  rememberLinkAddress();
  rememberReturnAddress('user-a');
  forgetReturnAddress();
  assert.equal(takeReturnAddress('user-a'), null);
});

test('only an address inside this Deft is opened', () => {
  for (const inside of ['/tasks?task=OPS-42#activity', '/chat?space=a&message=b', '/tasks?next=//other.example/x', '/tasks?q=100%25', '/drive/my%20drive', '/skills/100%25']) {
    assert.equal(safePostLoginDestination(inside), inside);
  }
  for (const outside of [
    '//other.example/x', '/\\other.example/x', '/%2Fother.example/x', '/%5Cother.example/x', '/%255Cother.example', '/%252Fother.example',
    '/.//other.example/x', '/a/..//other.example/x', '/./\\other.example', '/%2e/%2Fother.example', '/\t/other.example/x', '/\n\\other.example',
    'https://other.example/x', 'javascript:alert(1)', 'tasks', ' /tasks', '/%E0%A4%A', '/%6Cogin', '/login', '/signup/',
  ]) {
    assert.equal(safePostLoginDestination(outside), null, outside);
  }
});

test('a control character, a very long address and an address that is no page are not opened', () => {
  for (const refused of ['/ta\nsks', '/tasks\u0000', '/tasks?q=a\tb', '/tasks#\u007f', '/tasks%00', '/d/plan%0A', '/d/plan%250A', `/tasks?q=${'a'.repeat(4088)}`]) {
    assert.equal(safePostLoginDestination(refused), null, JSON.stringify(refused.slice(0, 40)));
  }
  for (const page of ['/api', '/app-experience-bootstrap', '/app-experience-bootstrap.js', '/invite', '/login', '/two-step-setup', '/signup', '/forgot-password', '/reset-password', '/confirm-email', '/stop-emails']) {
    for (const address of [page, `${page}/`, `${page}/more`, `${page}?x=1`, `${page}#x`, `${page.toUpperCase()}/x`, `/tasks/..${page}`, `/%${page.charCodeAt(1).toString(16)}${page.slice(2)}/x`]) {
      assert.equal(safePostLoginDestination(address), null, address);
    }
  }
  for (const inside of ['/invited', '/apiary/hives', '/api-notes', '/login-help', '/app-experience-bootstrap-notes', '/settings/api-access', '/d/invite', '/oauth/authorize?client_id=a', '/tasks?q=two%0Alines', `/tasks?q=${'a'.repeat(4087)}`]) {
    assert.equal(safePostLoginDestination(inside), inside);
  }
});
