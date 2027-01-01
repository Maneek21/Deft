/**
 * Run: pnpm exec tsx --test apps/web/src/lib/api-auth.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { api, hasStoredSessionChanged, refreshAccessToken, sendFile, SessionRefreshUnavailableError } from './api';
import {
  adoptSessionIfCurrent,
  AuthRequestGeneration,
  isCrossTabSessionReplacement,
  isCurrentRefreshStorageEvent,
  revokeWebSessionBestEffort,
  safePostLoginDestination,
} from './auth-context';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length() {
    return this.values.size;
  }

  clear() {
    this.values.clear();
  }

  getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

function installBrowserGlobals(t: test.TestContext, pathname: string) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  const location = { pathname, href: pathname };

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location },
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: local,
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: session,
  });

  t.after(() => {
    for (const [name, descriptor] of [
      ['window', originalWindow],
      ['localStorage', originalLocalStorage],
      ['sessionStorage', originalSessionStorage],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });

  return { local, session, location };
}

test('an invalid login returns its 401 without entering session-expiry handling', async (t) => {
  const browser = installBrowserGlobals(t, '/login');
  const originalFetch = globalThis.fetch;
  let transportCalls = 0;
  globalThis.fetch = (async () => {
    transportCalls += 1;
    return new Response(JSON.stringify({ error: 'Invalid credentials' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  t.mock.method(console, 'warn', () => {});
  api.clearTokens();

  const response = await api.post('/api/auth/login', {
    email: 'audit@example.invalid',
    password: 'wrong-password',
  });

  assert.equal(response.status, 401);
  assert.equal(transportCalls, 1);
  assert.equal(browser.location.href, '/login', 'the login page must remain mounted');
  assert.equal(browser.session.getItem('deft-redirect-after-login'), null);
});

for (const failure of ['network', 'unavailable', 'invalid-response'] as const) {
  test(`a ${failure} during token refresh preserves the login and does not replay a write`, async (t) => {
    const browser = installBrowserGlobals(t, '/apps/inbox');
    const originalFetch = globalThis.fetch;
    let writes = 0, refreshes = 0;
    globalThis.fetch = (async (input) => {
      if (String(input).endsWith('/api/auth/refresh')) {
        refreshes++;
        if (failure === 'network') throw new TypeError('Failed to fetch');
        return new Response(failure === 'invalid-response' ? '{}' : null, { status: failure === 'unavailable' ? 503 : 200 });
      }
      writes++;
      return new Response(null, { status: 401 });
    }) as typeof fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    api.setTokens('existing-access', 'existing-refresh');
    await assert.rejects(api.post('/api/private-write', { value: 'unsent' }), { name: 'SessionRefreshUnavailableError' });
    assert.equal(writes, 1);
    assert.equal(refreshes, 1);
    assert.equal(browser.local.getItem('deft-refresh-token'), 'existing-refresh');
    assert.equal(browser.location.href, '/apps/inbox');
  });
}

test('an explicitly denied refresh still clears the login and preserves the return route', async (t) => {
  const browser = installBrowserGlobals(t, '/apps/inbox');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ code: 'INVALID_TOKEN' }, { status: 401 })) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  t.mock.method(console, 'warn', () => {});
  api.setTokens('existing-access', 'existing-refresh');
  assert.equal((await api.get('/api/private-read')).status, 401);
  assert.equal(browser.local.getItem('deft-refresh-token'), null);
  assert.equal(browser.location.href, '/login?expired=1');
  assert.equal(browser.session.getItem('deft-redirect-after-login'), '/apps/inbox');
});

for (const [what, answer] of Object.entries({
  'an empty 401': () => new Response(null, { status: 401 }), 'a page': () => new Response('<html>', { status: 403 }),
  'another code': () => Response.json({ code: 'BLOCKED' }, { status: 403 }),
})) {
  test(`a refresh answered by something in between with ${what} keeps the login`, async (t) => {
    const browser = installBrowserGlobals(t, '/apps/inbox');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => (String(input).endsWith('/api/auth/refresh') ? answer() : new Response(null, { status: 401 }))) as typeof fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    api.setTokens('existing-access', 'existing-refresh');
    await assert.rejects(api.get('/api/private-read'), { name: 'SessionRefreshUnavailableError' });
    assert.equal(browser.local.getItem('deft-refresh-token'), 'existing-refresh');
    assert.equal(browser.location.href, '/apps/inbox');
  });
}

test('cold-start refresh failure dispatches no resource request and a later call recovers the same session', async (t) => {
  const browser = installBrowserGlobals(t, '/apps/inbox');
  const token = (jti: string) => `header.${btoa(JSON.stringify({id:'user',org_id:'org',sid:'session',jti}))}.signature`;
  const refresh = token('refresh'), access = token('access');
  const originalFetch = globalThis.fetch;
  let unavailable = true, resources = 0;
  globalThis.fetch = (async (input) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      if (unavailable) return new Response(null, {status:503});
      return new Response(JSON.stringify({accessToken:access, refreshToken:token('rotated')}));
    }
    resources++;
    return new Response(null, {status:200});
  }) as typeof fetch;
  t.after(() => {globalThis.fetch=originalFetch;});
  api.clearTokens(); browser.local.setItem('deft-refresh-token',refresh);
  await assert.rejects(api.get('/api/auth/me'), {name:'SessionRefreshUnavailableError'});
  assert.equal(resources,0);
  assert.equal(browser.local.getItem('deft-refresh-token'),refresh);
  unavailable=false;
  assert.equal((await api.get('/api/auth/me')).status,200);
  assert.equal(resources,1);
  assert.equal(browser.location.href,'/apps/inbox');
});

test('a protected resource still refreshes the session and retries once', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  const token = (jti: string) => {
    const encoded = btoa(JSON.stringify({ id: 'user', org_id: 'org', sid: 'session', jti })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const staleAccess = token('stale-access');
  const storedRefresh = token('stored-refresh');
  const freshAccess = token('fresh-access');
  const freshRefresh = token('fresh-refresh');
  const originalFetch = globalThis.fetch;
  const authorizations: Array<string | null> = [];
  let protectedCalls = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/auth/refresh')) {
      return new Response(JSON.stringify({
        accessToken: freshAccess,
        refreshToken: freshRefresh,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    protectedCalls += 1;
    authorizations.push(new Headers(init?.headers).get('Authorization'));
    return new Response(null, { status: protectedCalls === 1 ? 401 : 200 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  api.setTokens(staleAccess, storedRefresh);

  const response = await api.get('/api/tasks');

  assert.equal(response.status, 200);
  assert.equal(protectedCalls, 2);
  assert.deepEqual(authorizations, [`Bearer ${staleAccess}`, `Bearer ${freshAccess}`]);
  assert.equal(browser.local.getItem('deft-access-token'), freshAccess);
  assert.equal(browser.location.href, '/tasks');
});

test('a request that is given up while the session is renewed is not sent again', async (t) => {
  const browser = installBrowserGlobals(t, '/inbox');
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const token = (n: number) => `h.${Buffer.from(JSON.stringify({ id: 'u', org_id: 'o', sid: 's', n })).toString('base64url')}.s`;
  api.setTokens(token(1), token(2));
  const stop = new AbortController();
  let arrived = 0;
  let renewals = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      renewals += 1;
      stop.abort();
      return Response.json({ accessToken: token(3), refreshToken: token(4) });
    }
    init?.signal?.throwIfAborted();
    arrived += 1;
    return Response.json({ code: 'UNAUTHORIZED' }, { status: 401 });
  }) as typeof fetch;

  await assert.rejects(api.post('/api/attention/mark-all-seen', { lane: 'updates' }, { signal: stop.signal }), { name: 'AbortError' });
  assert.equal(renewals, 1);
  assert.equal(arrived, 1);
  assert.equal(browser.local.getItem('deft-access-token'), token(3), 'the session is renewed all the same');
});

test('a protected request with only a refresh token starts once under the refreshed same session', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  const token = (jti: string) => {
    const encoded = btoa(JSON.stringify({ id: 'user', org_id: 'org', sid: 'session', jti })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const storedRefresh = token('stored-refresh');
  const freshAccess = token('fresh-access');
  const freshRefresh = token('fresh-refresh');
  const originalFetch = globalThis.fetch;
  const resourceAuthorizations: Array<string | null> = [];
  let refreshCalls = 0;
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      return new Response(JSON.stringify({ accessToken: freshAccess, refreshToken: freshRefresh }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    resourceAuthorizations.push(new Headers(init?.headers).get('Authorization'));
    return new Response(JSON.stringify({ tasks: [] }), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  api.clearTokens();
  browser.local.setItem('deft-refresh-token', storedRefresh);
  const response = await api.get('/api/tasks');

  assert.equal(response.status, 200);
  assert.equal(refreshCalls, 1);
  assert.deepEqual(resourceAuthorizations, [`Bearer ${freshAccess}`]);
  assert.equal(browser.local.getItem('deft-access-token'), freshAccess);
  assert.equal(browser.local.getItem('deft-refresh-token'), freshRefresh);
});

test('a login replacement during proactive refresh prevents the generic request from starting under the new session', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  const token = (claims: Record<string, string>) => {
    const encoded = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const oldRefresh = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session', jti: 'refresh' });
  const oldRotatedAccess = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session', jti: 'rotated-access' });
  const oldRotatedRefresh = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session', jti: 'rotated-refresh' });
  const newAccess = token({ id: 'new-user', org_id: 'new-org', sid: 'new-session', jti: 'access' });
  const newRefresh = token({ id: 'new-user', org_id: 'new-org', sid: 'new-session', jti: 'refresh' });
  const originalFetch = globalThis.fetch;
  let releaseRefresh!: (response: Response) => void;
  let refreshCalls = 0;
  const resourceAuthorizations: Array<string | null> = [];
  globalThis.fetch = ((input, init) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      return new Promise<Response>(resolve => { releaseRefresh = resolve; });
    }
    resourceAuthorizations.push(new Headers(init?.headers).get('Authorization'));
    return Promise.resolve(new Response(JSON.stringify({ created: true }), { status: 200 }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  api.clearTokens();
  browser.local.setItem('deft-refresh-token', oldRefresh);
  const pending = api.post('/api/tasks', { title: 'must stay with the initiating session' });
  assert.equal(refreshCalls, 1);
  api.setTokens(newAccess, newRefresh);
  releaseRefresh(new Response(JSON.stringify({ accessToken: oldRotatedAccess, refreshToken: oldRotatedRefresh }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));

  assert.equal((await pending).status, 401);
  assert.deepEqual(resourceAuthorizations, [], 'the old request must not begin under the replacement session');
  assert.equal(browser.local.getItem('deft-access-token'), newAccess);
  assert.equal(browser.local.getItem('deft-refresh-token'), newRefresh);
});

test('a login replacement during proactive refresh prevents an upload from starting under the new session', async (t) => {
  const browser = installBrowserGlobals(t, '/notes');
  const token = (claims: Record<string, string>) => {
    const encoded = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const oldRefresh = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session', jti: 'refresh' });
  const oldRotatedAccess = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session', jti: 'rotated-access' });
  const oldRotatedRefresh = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session', jti: 'rotated-refresh' });
  const newAccess = token({ id: 'new-user', org_id: 'new-org', sid: 'new-session', jti: 'access' });
  const newRefresh = token({ id: 'new-user', org_id: 'new-org', sid: 'new-session', jti: 'refresh' });
  const originalFetch = globalThis.fetch;
  let releaseRefresh!: (response: Response) => void;
  let refreshCalls = 0;
  const uploadAuthorizations: Array<string | null> = [];
  globalThis.fetch = ((input, init) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      return new Promise<Response>(resolve => { releaseRefresh = resolve; });
    }
    uploadAuthorizations.push(new Headers(init?.headers).get('Authorization'));
    return Promise.resolve(new Response(JSON.stringify({ uploaded: true }), { status: 200 }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  api.clearTokens();
  browser.local.setItem('deft-refresh-token', oldRefresh);
  const pending = api.upload('/api/upload', new File(['old-session-private-data'], 'private.txt'));
  assert.equal(refreshCalls, 1);
  api.setTokens(newAccess, newRefresh);
  releaseRefresh(new Response(JSON.stringify({ accessToken: oldRotatedAccess, refreshToken: oldRotatedRefresh }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));

  assert.equal((await pending).status, 401);
  assert.deepEqual(uploadAuthorizations, [], 'the old upload must not begin under the replacement session');
  assert.equal(browser.local.getItem('deft-access-token'), newAccess);
  assert.equal(browser.local.getItem('deft-refresh-token'), newRefresh);
});

test('post-login destinations allow local workspace routes and reject auth loops or unsafe URLs', () => {
  assert.equal(
    safePostLoginDestination('/tasks?task=OPS-42#activity'),
    '/tasks?task=OPS-42#activity',
  );
  assert.equal(safePostLoginDestination('/oauth/authorize?client_id=local'), '/oauth/authorize?client_id=local');

  for (const value of [
    '/login',
    '/login?next=/tasks',
    '/signup/',
    '/forgot-password',
    '/reset-password?token=secret',
    '//evil.example/path',
    '/\\evil.example/path',
    'https://evil.example/path',
    'javascript:alert(1)',
    '',
    null,
  ]) {
    assert.equal(safePostLoginDestination(value), null, String(value));
  }
});

test('concurrent callers share a rotation and a late response cannot undo logout', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  const originalFetch = globalThis.fetch;
  let finish!: (response: Response) => void;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    return new Promise<Response>((resolve) => { finish = resolve; });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens('old', 'old-refresh');
  const first = refreshAccessToken();
  const second = refreshAccessToken();
  assert.equal(calls, 1);
  api.clearTokens();
  finish(new Response(JSON.stringify({ accessToken: 'late', refreshToken: 'late-refresh' })));
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  assert.equal(browser.local.getItem('deft-access-token'), null);
});

test('a tab waiting for the refresh lock reuses the completed rotation from another tab', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; throw new Error('Unexpected duplicate rotation'); }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(webToken('session', 'access-old'), webToken('session', 'refresh-old'));
  Object.defineProperty(window, 'navigator', { value: { locks: { request: async (_name: string, callback: () => Promise<string | null>) => {
    browser.local.setItem('deft-access-token', webToken('session', 'access-other'));
    browser.local.setItem('deft-refresh-token', webToken('session', 'refresh-other'));
    return callback();
  } } } });
  assert.equal(await refreshAccessToken(), webToken('session', 'access-other'));
  assert.equal(api.getAccessToken(), webToken('session', 'access-other'));
  assert.equal(calls, 0);
});

test('best-effort logout posts the captured refresh token with a bounded signal', async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  await revokeWebSessionBestEffort('captured-refresh', (async (input, init) => {
    request = { url: String(input), init };
    return new Response(null, { status: 200 });
  }) as typeof fetch, 100);

  assert.equal(request?.url.endsWith('/api/auth/logout'), true);
  assert.deepEqual(JSON.parse(String(request?.init?.body)), { refreshToken: 'captured-refresh' });
  assert.equal(request?.init?.signal instanceof AbortSignal, true);
});

test('best-effort logout resolves when its request exceeds the timeout', async () => {
  const started = Date.now();
  await revokeWebSessionBestEffort('captured-refresh', ((_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  })) as typeof fetch, 10);
  assert.ok(Date.now() - started < 500);
});

test('auth generations reject a pre-logout response and an older login response', () => {
  const generation = new AuthRequestGeneration();
  const initialMe = generation.capture();
  generation.advance(); // logout
  assert.equal(generation.isCurrent(initialMe), false, 'logout must invalidate the pending /me response');

  const firstLoginMe = generation.advance(); // first login starts
  const secondLoginMe = generation.advance(); // newer login starts
  assert.equal(generation.isCurrent(firstLoginMe), false, 'the older identity response cannot win');
  assert.equal(generation.isCurrent(secondLoginMe), true);
});

test('a session handed back after a sign-out or another sign-in is not installed', () => {
  const generation = new AuthRequestGeneration();
  const installed: string[] = [];
  const beforeLogout = generation.capture();
  generation.advance(); // logout while two-step setup was finishing
  assert.equal(adoptSessionIfCurrent(generation, { generation: beforeLogout, identity: null }, null, () => installed.push('late')), false);
  const current = { generation: generation.capture(), identity: null };
  // Another tab signed someone in: storage changed before this tab heard of it.
  assert.equal(adoptSessionIfCurrent(generation, current, 'user-b:org:session-b', () => installed.push('other tab')), false);
  assert.equal(adoptSessionIfCurrent(generation, current, null, () => installed.push('current')), true);
  assert.deepEqual(installed, ['current']);
});

test('cross-tab session replacement differs from seamless refresh rotation', () => {
  const token = (claims: Record<string, string>) => {
    const encoded = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const first = token({ id: 'user-a', org_id: 'org-a', sid: 'session-a', jti: 'one' });
  const rotated = token({ id: 'user-a', org_id: 'org-a', sid: 'session-a', jti: 'two' });
  const otherLogin = token({ id: 'user-b', org_id: 'org-a', sid: 'session-b', jti: 'three' });

  assert.equal(isCrossTabSessionReplacement(first, rotated), false);
  assert.equal(isCrossTabSessionReplacement(rotated, otherLogin), true);
  assert.equal(isCrossTabSessionReplacement(null, otherLogin), true);
  assert.equal(isCrossTabSessionReplacement(otherLogin, null), false);
});

test('queued storage events cannot overwrite a newer refresh token', () => {
  assert.equal(isCurrentRefreshStorageEvent('stale-rotation', 'new-login'), false);
  assert.equal(isCurrentRefreshStorageEvent(null, 'new-login'), false);
  assert.equal(isCurrentRefreshStorageEvent('new-login', 'new-login'), true);
  assert.equal(isCurrentRefreshStorageEvent(null, null), true);
});

test('storage that cannot be read tells of no other session', (t) => {
  const { local } = installBrowserGlobals(t, '/chat');
  local.getItem = () => { throw new Error('The operation is insecure.'); };
  assert.equal(hasStoredSessionChanged('a-token'), false);
  assert.equal(hasStoredSessionChanged(null), false);
});

test('a late 401 from an old session cannot refresh, replay, or clear a newer login', async (t) => {
  const browser = installBrowserGlobals(t, '/tasks');
  const token = (claims: Record<string, string>) => {
    const encoded = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const oldAccess = token({ id: 'old-user', org_id: 'org', sid: 'old-session' });
  const oldRefresh = token({ id: 'old-user', org_id: 'org', sid: 'old-session' });
  const newAccess = token({ id: 'new-user', org_id: 'org', sid: 'new-session' });
  const newRefresh = token({ id: 'new-user', org_id: 'org', sid: 'new-session' });
  const originalFetch = globalThis.fetch;
  let release!: (response: Response) => void;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    return new Promise<Response>(resolve => { release = resolve; });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  api.setTokens(oldAccess, oldRefresh);
  const pending = api.post('/api/tasks', { title: 'must not replay as another user' });
  api.setTokens(newAccess, newRefresh);
  release(new Response(null, { status: 401 }));

  assert.equal((await pending).status, 401);
  assert.equal(calls, 1);
  assert.equal(browser.local.getItem('deft-access-token'), newAccess);
  assert.equal(browser.local.getItem('deft-refresh-token'), newRefresh);
});

test('a late upload 401 from an old session cannot refresh or replay the file as a newer login', async (t) => {
  const browser = installBrowserGlobals(t, '/notes');
  const token = (claims: Record<string, string>) => {
    const encoded = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const oldAccess = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session' });
  const oldRefresh = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session' });
  const newAccess = token({ id: 'new-user', org_id: 'new-org', sid: 'new-session' });
  const newRefresh = token({ id: 'new-user', org_id: 'new-org', sid: 'new-session' });
  const originalFetch = globalThis.fetch;
  let release!: (response: Response) => void;
  let uploadCalls = 0;
  let refreshCalls = 0;
  globalThis.fetch = ((input) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      return Promise.resolve(new Response(JSON.stringify({ accessToken: newAccess, refreshToken: newRefresh }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    }
    uploadCalls += 1;
    if (uploadCalls === 1) return new Promise<Response>(resolve => { release = resolve; });
    return Promise.resolve(new Response(JSON.stringify({ uploaded: true }), { status: 200 }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  api.setTokens(oldAccess, oldRefresh);
  const pending = api.upload('/api/upload', new File(['old-session-private-data'], 'private.txt'));
  api.setTokens(newAccess, newRefresh);
  release(new Response(null, { status: 401 }));

  assert.equal((await pending).status, 401);
  assert.equal(uploadCalls, 1, 'the old upload must not replay under the replacement session');
  assert.equal(refreshCalls, 0, 'the old upload must not rotate the replacement session');
  assert.equal(browser.local.getItem('deft-access-token'), newAccess);
  assert.equal(browser.local.getItem('deft-refresh-token'), newRefresh);
});

test('a same-session upload 401 refreshes and retries the original FormData once', async (t) => {
  const browser = installBrowserGlobals(t, '/notes');
  const token = (jti: string) => {
    const encoded = btoa(JSON.stringify({ id: 'user', org_id: 'org', sid: 'session', jti })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const staleAccess = token('stale-access');
  const storedRefresh = token('stored-refresh');
  const freshAccess = token('fresh-access');
  const freshRefresh = token('fresh-refresh');
  const originalFetch = globalThis.fetch;
  const uploadAuthorizations: Array<string | null> = [];
  const uploadBodies: Array<BodyInit | null | undefined> = [];
  let uploadCalls = 0;
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      return new Response(JSON.stringify({ accessToken: freshAccess, refreshToken: freshRefresh }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    uploadCalls += 1;
    uploadAuthorizations.push(new Headers(init?.headers).get('Authorization'));
    uploadBodies.push(init?.body);
    return new Response(null, { status: uploadCalls === 1 ? 401 : 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  api.setTokens(staleAccess, storedRefresh);
  const response = await api.upload('/api/upload', new File(['same-session-data'], 'same.txt'));

  assert.equal(response.status, 200);
  assert.equal(uploadCalls, 2);
  assert.deepEqual(uploadAuthorizations, [`Bearer ${staleAccess}`, `Bearer ${freshAccess}`]);
  assert.equal(uploadBodies[0], uploadBodies[1], 'the one permitted retry reuses the original FormData');
  assert.equal(browser.local.getItem('deft-access-token'), freshAccess);
  assert.equal(browser.local.getItem('deft-refresh-token'), freshRefresh);
});

test('a late successful upload from an old session does not refresh, retry, or change a newer login', async (t) => {
  const browser = installBrowserGlobals(t, '/notes');
  const token = (claims: Record<string, string>) => {
    const encoded = btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `header.${encoded}.signature`;
  };
  const oldAccess = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session' });
  const oldRefresh = token({ id: 'old-user', org_id: 'old-org', sid: 'old-session' });
  const newAccess = token({ id: 'new-user', org_id: 'new-org', sid: 'new-session' });
  const newRefresh = token({ id: 'new-user', org_id: 'new-org', sid: 'new-session' });
  const originalFetch = globalThis.fetch;
  let release!: (response: Response) => void;
  let uploadCalls = 0;
  let refreshCalls = 0;
  globalThis.fetch = ((input) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    uploadCalls += 1;
    return new Promise<Response>(resolve => { release = resolve; });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  api.setTokens(oldAccess, oldRefresh);
  const pending = api.upload('/api/upload', new File(['old-session-private-data'], 'private.txt'));
  api.setTokens(newAccess, newRefresh);
  release(new Response(JSON.stringify({ uploaded: true }), { status: 200 }));

  assert.equal((await pending).status, 200, 'a completed old-session effect retains its original server result');
  assert.equal(uploadCalls, 1);
  assert.equal(refreshCalls, 0);
  assert.equal(browser.local.getItem('deft-access-token'), newAccess);
  assert.equal(browser.local.getItem('deft-refresh-token'), newRefresh);
});

/** Two windows without a shared lock: the other one stores its answer while this one waits for its own. */
test('a window that renewed at the same time as another stays signed in when its own answer comes late', async (t) => {
  const browser = installBrowserGlobals(t, '/chat');
  const token = (jti: string) => `header.${btoa(JSON.stringify({ id: 'user', org_id: 'org', sid: 'session', jti }))}.signature`;
  const originalFetch = globalThis.fetch;
  let finish!: (response: Response) => void;
  let sent = 0;
  globalThis.fetch = ((input) => {
    if (String(input).endsWith('/api/auth/refresh')) return new Promise<Response>((resolve) => { finish = resolve; });
    sent += 1;
    return Promise.resolve(new Response(null, { status: sent === 1 ? 401 : 200 }));
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  api.setTokens(token('access-old'), token('refresh-old'));
  const pending = api.get('/api/tasks');
  await new Promise((resolve) => setImmediate(resolve));
  browser.local.setItem('deft-access-token', token('access-other'));
  browser.local.setItem('deft-refresh-token', token('refresh-new'));
  finish(new Response(JSON.stringify({ accessToken: token('access-late'), refreshToken: token('refresh-new') })));
  assert.equal((await pending).status, 200);
  assert.equal(browser.location.href, '/chat', 'nobody is sent to the sign-in page');
  assert.equal(browser.local.getItem('deft-refresh-token'), token('refresh-new'));
});

const webToken = (sid: string, jti: string, id = 'user') => `header.${btoa(JSON.stringify({ id, org_id: 'org', sid, jti }))}.signature`;

/** A renewal whose answer arrives after storage has changed to what `then` says; every write to storage from then on is listed. */
async function renewWhile(t: test.TestContext, then: (local: Storage) => void) {
  const browser = installBrowserGlobals(t, '/chat');
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const writes: string[] = [];
  globalThis.fetch = (async () => {
    then(browser.local);
    for (const method of ['setItem', 'removeItem'] as const) {
      const real = browser.local[method].bind(browser.local) as (...args: string[]) => void;
      browser.local[method] = (...args: string[]) => { if (args[0]!.endsWith('-token')) writes.push(args.join('=')); real(...args); };
    }
    return new Response(JSON.stringify({ accessToken: webToken('session', 'access-late'), refreshToken: webToken('session', 'refresh-late') }));
  }) as typeof fetch;
  api.setTokens(webToken('session', 'access-old'), webToken('session', 'refresh-old'));
  return { browser, writes, answer: await refreshAccessToken() };
}

test('what another window renewed is used from storage, and storage is not written', async (t) => {
  const { answer, writes } = await renewWhile(t, (local) => {
    local.setItem('deft-access-token', webToken('session', 'access-other'));
    local.setItem('deft-refresh-token', webToken('session', 'refresh-other'));
  });
  assert.equal(answer, webToken('session', 'access-other'));
  assert.equal(api.getAccessToken(), answer);
  assert.deepEqual(writes, []);
});

test('an access token of someone else beside a refresh token of this session is not taken over', async (t) => {
  const { answer, writes } = await renewWhile(t, (local) => {
    local.setItem('deft-access-token', webToken('session-2', 'access-theirs', 'someone-else'));
    local.setItem('deft-refresh-token', webToken('session', 'refresh-other'));
  });
  assert.equal(answer, null);
  assert.equal(api.getAccessToken(), webToken('session', 'access-old'));
  assert.deepEqual(writes, []);
});

test('a sign-out and a new sign-in between the two reads: nothing is taken over and the new sign-in stays', async (t) => {
  const theirs = { access: webToken('session-2', 'access-theirs', 'someone-else'), refresh: webToken('session-2', 'refresh-theirs', 'someone-else') };
  const { browser, answer, writes } = await renewWhile(t, (local) => {
    local.setItem('deft-access-token', webToken('session', 'access-other'));
    local.setItem('deft-refresh-token', webToken('session', 'refresh-other'));
    const read = local.getItem.bind(local);
    local.getItem = (key: string) => {
      const value = read(key);
      if (key !== 'deft-refresh-token') return value;
      local.getItem = read;
      const [write, remove] = [MemoryStorage.prototype.setItem.bind(local), MemoryStorage.prototype.removeItem.bind(local)];
      remove('deft-access-token');
      remove('deft-refresh-token');
      write('deft-access-token', theirs.access);
      write('deft-refresh-token', theirs.refresh);
      return value;
    };
  });
  assert.equal(answer, null);
  assert.equal(api.getAccessToken(), webToken('session', 'access-old'));
  assert.deepEqual(writes, []);
  assert.equal(browser.local.getItem('deft-access-token'), theirs.access);
  assert.equal(browser.local.getItem('deft-refresh-token'), theirs.refresh);
});

const ofTheirs = (n = 1) => ({ access: webToken('session-2', `access-theirs-${n}`, 'someone-else'), refresh: webToken('session-2', `refresh-theirs-${n}`, 'someone-else') });
type Pair = { access: string; refresh: string };
const store = (local: Storage, { access, refresh }: Pair) => {
  local.setItem('deft-access-token', access);
  local.setItem('deft-refresh-token', refresh);
};

/** This window's turn to renew comes after `then` has changed storage. The server refuses everything but a renewal. */
function waitWhile(t: test.TestContext, then: (local: Storage) => void) {
  const browser = installBrowserGlobals(t, '/chat');
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const renewals: string[] = [];
  const sent: Array<string | null> = [];
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      renewals.push(JSON.parse(String(init!.body)).refreshToken);
      return new Response(null, { status: 500 });
    }
    sent.push(new Headers(init?.headers).get('Authorization'));
    return new Response(null, { status: 401 });
  }) as typeof fetch;
  let waited = false;
  Object.defineProperty(window, 'navigator', { configurable: true, value: { locks: { request: async (_name: string, callback: () => Promise<string | null>) => {
    if (!waited) then(browser.local);
    waited = true;
    return callback();
  } } } });
  const mine = { access: webToken('session', 'access-old'), refresh: webToken('session', 'refresh-old') };
  const stored = () => ({ access: browser.local.getItem('deft-access-token'), refresh: browser.local.getItem('deft-refresh-token') });
  return { browser, renewals, sent, mine, stored };
}

test('a window that waited while its session was renewed twice uses the newest tokens and sends nothing', async (t) => {
  const f = waitWhile(t, (local) => {
    for (const n of [1, 2]) store(local, { access: webToken('session', `access-${n}`), refresh: webToken('session', `refresh-${n}`) });
  });
  api.setTokens(f.mine.access, f.mine.refresh);
  assert.equal(await refreshAccessToken(), webToken('session', 'access-2'));
  assert.equal(api.getAccessToken(), webToken('session', 'access-2'));
  assert.deepEqual(f.renewals, []);
});

test('a window that waited while someone else signed in takes nothing over, and their sign-in stays', async (t) => {
  const f = waitWhile(t, (local) => store(local, ofTheirs()));
  api.setTokens(f.mine.access, f.mine.refresh);
  assert.equal(await refreshAccessToken(), null);
  assert.equal(api.getAccessToken(), f.mine.access);
  assert.deepEqual(f.stored(), ofTheirs());
  assert.deepEqual(f.renewals, []);
});

test('a window that waited: someone else signs in between its two reads, and nothing is taken over', async (t) => {
  const f = waitWhile(t, (local) => {
    store(local, { access: webToken('session', 'access-1'), refresh: webToken('session', 'refresh-1') });
    const read = local.getItem.bind(local);
    local.getItem = (key: string) => {
      const value = read(key);
      if (key === 'deft-refresh-token') {
        local.getItem = read;
        store(local, ofTheirs());
      }
      return value;
    };
  });
  api.setTokens(f.mine.access, f.mine.refresh);
  assert.equal(await refreshAccessToken(), null);
  assert.equal(api.getAccessToken(), f.mine.access);
  assert.deepEqual(f.stored(), ofTheirs());
});

test('a window where nobody was signed in does not take over the sign-in that comes while it waits', async (t) => {
  const f = waitWhile(t, (local) => store(local, ofTheirs()));
  api.clearTokens();
  assert.equal(await refreshAccessToken(), null);
  assert.equal(api.getAccessToken(), null);
  assert.deepEqual(f.stored(), ofTheirs());
});

for (const [how, begin] of [
  ['with its access token run out', (mine: Pair) => api.setTokens(mine.access, mine.refresh)],
  ['with only a refresh token', (mine: Pair) => { api.clearTokens(); localStorage.setItem('deft-refresh-token', mine.refresh); }],
  ['with nobody signed in', () => api.clearTokens()],
] as const) {
  for (const [what, ask] of [
    ['a request', () => api.post('/api/tasks', { title: 'mine' })],
    ['an upload', () => api.upload('/api/upload', new File(['mine'], 'mine.txt'))],
  ] as const) {
    test(`${what} ${how} that waits while someone else signs in: not sent as them, and they stay signed in`, async (t) => {
      const f = waitWhile(t, (local) => store(local, ofTheirs()));
      begin(f.mine);
      assert.equal((await ask()).status, 401);
      assert.ok(!f.sent.includes(`Bearer ${ofTheirs().access}`));
      assert.deepEqual(f.stored(), ofTheirs());
      assert.equal(f.browser.location.href, '/chat', 'nobody is sent to the sign-in page');
      assert.deepEqual(f.renewals, []);
    });
  }
}

function trackFileSends(t: test.TestContext, statuses: number[] = []) {
  const sentAs: Array<string | undefined> = [];
  class Request {
    status = 401; responseText = ''; upload = {}; onload = () => {}; private as?: string;
    open() {}
    setRequestHeader(name: string, value: string) { if (name === 'Authorization') this.as = value; }
    send() { this.status = statuses[sentAs.length] ?? 401; sentAs.push(this.as); setImmediate(() => this.onload()); }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'XMLHttpRequest');
  Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: Request });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'XMLHttpRequest', original); else delete (globalThis as Record<string, unknown>).XMLHttpRequest; });
  return sentAs;
}

test('a file that waits while someone else signs in is not sent as them', async (t) => {
  const f = waitWhile(t, (local) => store(local, ofTheirs()));
  const sentAs = trackFileSends(t);
  api.clearTokens();
  f.browser.local.setItem('deft-refresh-token', f.mine.refresh);
  assert.equal((await sendFile('/api/drives/file', new Blob(['mine']))).status, 401);
  assert.deepEqual(sentAs, []);
  assert.deepEqual(f.stored(), ofTheirs());
});

for (const halfWritten of [true, false]) {
  test(`parallel Drive refusals keep a ${halfWritten ? 'partial' : 'complete'} renewal in another window`, async (t) => {
    const f = waitWhile(t, () => {});
    const renewed = { access: webToken('session', 'access-new'), refresh: halfWritten ? f.mine.refresh : webToken('session', 'refresh-new') };
    const sent = trackFileSends(t);
    api.setTokens(f.mine.access, f.mine.refresh);
    let renewals = 0;
    globalThis.fetch = async () => {
      renewals++;
      store(f.browser.local, renewed);
      // Both files were sent together. Let the second 401 join the first renewal.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return Response.json({ code: 'INVALID_TOKEN' }, { status: 401 });
    };
    const answers = await Promise.all(['first', 'second'].map(name => sendFile('/api/drives/file', new Blob([name]))));
    assert.deepEqual(answers.map(answer => answer.status), [401, 401]);
    assert.equal(renewals, 1);
    assert.deepEqual(sent, [`Bearer ${f.mine.access}`, `Bearer ${f.mine.access}`]);
    assert.deepEqual(f.stored(), renewed);
    assert.equal(f.browser.location.href, '/chat');
  });
}

test('a late Drive refusal keeps a sign-in renewed in another window', async (t) => {
  const f = waitWhile(t, () => {});
  const renewed = { access: webToken('session', 'access-new'), refresh: webToken('session', 'refresh-new') };
  const sent = trackFileSends(t);
  api.setTokens(f.mine.access, f.mine.refresh);
  globalThis.fetch = async () => {
    store(f.browser.local, renewed);
    return Response.json({ code: 'INVALID_TOKEN' }, { status: 401 });
  };
  assert.equal((await sendFile('/api/drives/file', new Blob(['mine']))).status, 401);
  assert.deepEqual(sent, [`Bearer ${f.mine.access}`]);
  assert.deepEqual(f.stored(), renewed);
  assert.equal(f.browser.location.href, '/chat');
});

test('a Drive upload without a sign-in sends no file', async (t) => {
  installBrowserGlobals(t, '/drives');
  api.clearTokens();
  const sent = trackFileSends(t);
  assert.equal((await sendFile('/api/drives/file', new Blob(['mine']))).status, 401);
  assert.deepEqual(sent, []);
});

test('cancelling a Drive upload during a failed renewal keeps the cancellation', async (t) => {
  const controller = new AbortController();
  const f = waitWhile(t, () => controller.abort());
  const sent = trackFileSends(t);
  api.clearTokens();
  f.browser.local.setItem('deft-refresh-token', f.mine.refresh);
  const answer = await sendFile('/api/drives/file', new Blob(['mine']), { signal: controller.signal });
  assert.deepEqual(answer, { status: 0, body: null, aborted: true });
  assert.deepEqual(sent, []);
});

for (const retry of [false, true]) {
  const when = retry ? 'after a 401' : 'before sending';
  test(`a refused Drive renewal ${when} returns to sign-in and stops later files`, async (t) => {
    const f = waitWhile(t, () => {});
    const sent = trackFileSends(t);
    api.clearTokens();
    f.browser.local.setItem('deft-refresh-token', f.mine.refresh);
    if (retry) f.browser.local.setItem('deft-access-token', f.mine.access);
    let renewals = 0;
    globalThis.fetch = async () => {
      renewals++;
      return Response.json({ code: 'INVALID_TOKEN' }, { status: 401 });
    };
    for (const name of ['first', 'next']) {
      assert.equal((await sendFile('/api/drives/file', new Blob([name]))).status, 401);
    }
    assert.deepEqual(sent, retry ? [`Bearer ${f.mine.access}`] : []);
    assert.equal(renewals, 1);
    assert.deepEqual(f.stored(), { access: null, refresh: null });
    assert.equal(f.browser.location.href, '/login?expired=1');
    const cancelled = await sendFile('/api/drives/file', new Blob(), { signal: AbortSignal.abort() });
    assert.deepEqual(cancelled, { status: 0, body: null, aborted: true });
  });

  test(`a Drive upload stops when renewal fails ${when}`, async (t) => {
    const f = waitWhile(t, () => {});
    const sent = trackFileSends(t);
    api.clearTokens();
    f.browser.local.setItem('deft-refresh-token', f.mine.refresh);
    if (retry) f.browser.local.setItem('deft-access-token', f.mine.access);
    await assert.rejects(sendFile('/api/drives/file', new Blob(['mine'])), SessionRefreshUnavailableError);
    assert.deepEqual(sent, retry ? [`Bearer ${f.mine.access}`] : []);
    assert.deepEqual(f.renewals, [f.mine.refresh]);
    assert.equal(f.stored().refresh, f.mine.refresh);
  });

  test(`a Drive upload uses the renewed sign-in ${when}`, async (t) => {
    const renewed = { access: webToken('session', 'access-new'), refresh: webToken('session', 'refresh-new') };
    const f = waitWhile(t, local => store(local, renewed));
    const sent = trackFileSends(t, retry ? [401, 201] : [201]);
    api.clearTokens();
    f.browser.local.setItem('deft-refresh-token', f.mine.refresh);
    if (retry) f.browser.local.setItem('deft-access-token', f.mine.access);
    assert.equal((await sendFile('/api/drives/file', new Blob(['mine']))).status, 201);
    assert.deepEqual(sent, (retry ? [f.mine.access, renewed.access] : [renewed.access]).map(value => `Bearer ${value}`));
  });
}

test('someone who signs in while the session before still waits to renew gets a renewal of their own', async (t) => {
  const browser = installBrowserGlobals(t, '/chat');
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  t.mock.method(console, 'warn', () => {});
  const asked: string[] = [];
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/api/auth/refresh')) {
      asked.push(JSON.parse(String(init!.body)).refreshToken);
      return new Response(JSON.stringify({ accessToken: ofTheirs(2).access, refreshToken: ofTheirs(2).refresh }));
    }
    return new Response(null, { status: new Headers(init?.headers).get('Authorization') === `Bearer ${ofTheirs(2).access}` ? 200 : 401 });
  }) as typeof fetch;
  let first!: () => void;
  let turn: Promise<unknown> = new Promise<void>((resolve) => { first = resolve; });
  Object.defineProperty(window, 'navigator', { value: { locks: { request: (_name: string, callback: () => Promise<string | null>) => {
    const mine = turn.then(callback);
    turn = mine.catch(() => {});
    return mine;
  } } } });
  api.setTokens(webToken('session', 'access-old'), webToken('session', 'refresh-old'));
  const before = refreshAccessToken();
  api.setTokens(ofTheirs().access, ofTheirs().refresh);
  const theirs = api.get('/api/tasks');
  await new Promise((resolve) => setImmediate(resolve));
  first();
  assert.equal(await before, null);
  assert.equal((await theirs).status, 200);
  assert.deepEqual(asked, [ofTheirs().refresh]);
  assert.equal(browser.local.getItem('deft-refresh-token'), ofTheirs(2).refresh);
  assert.equal(browser.location.href, '/chat');
});

// Another window stores a new sign-in one token after the other, and this one is refused in between.
const MIXED: Record<string, (local: Storage) => void> = {
  'the access token of a new sign-in': (local) => local.setItem('deft-access-token', ofTheirs().access),
  'the refresh token of a new sign-in': (local) => local.setItem('deft-refresh-token', ofTheirs().refresh),
  'the access token, after a sign-out': (local) => { local.removeItem('deft-refresh-token'); local.setItem('deft-access-token', ofTheirs().access); },
  'the refresh token, after a sign-out': (local) => { local.removeItem('deft-access-token'); local.setItem('deft-refresh-token', ofTheirs().refresh); },
};
for (const [what, half] of Object.entries(MIXED)) {
  for (const when of ['before', 'during'] as const) {
    for (const [how, ask] of [
      ['a request', () => api.post('/api/tasks', { title: 'mine' })],
      ['an upload', () => api.upload('/api/upload', new File(['mine'], 'mine.txt'))],
    ] as const) {
      test(`${how} is refused, and ${when} the renewal another window has stored only ${what}: nothing is cleared`, async (t) => {
        const browser = installBrowserGlobals(t, '/chat');
        const originalFetch = globalThis.fetch;
        t.after(() => { globalThis.fetch = originalFetch; });
        t.mock.method(console, 'warn', () => {});
        let renewals = 0;
        globalThis.fetch = (async (input) => {
          const renewal = String(input).endsWith('/api/auth/refresh');
          if (renewal) renewals += 1;
          if (renewal === (when === 'during')) half(browser.local);
          return Response.json({ code: 'INVALID_TOKEN' }, { status: 401 });
        }) as typeof fetch;
        api.setTokens(webToken('session', 'access-old'), webToken('session', 'refresh-old'));
        const stored = () => ['deft-access-token', 'deft-refresh-token'].map((key) => browser.local.getItem(key));
        assert.equal((await ask()).status, 401);
        const left = stored();
        assert.ok(left.includes(ofTheirs().access) || left.includes(ofTheirs().refresh), 'the new sign-in stays');
        assert.equal(browser.location.href, '/chat', 'nobody is sent to the sign-in page');
        assert.equal(renewals, when === 'during' ? 1 : 0);
      });
    }
  }
}

test('a renewal that ends while another window stores a new sign-in writes nothing', async (t) => {
  const { answer, writes } = await renewWhile(t, MIXED['the access token of a new sign-in']!);
  assert.equal(answer, null);
  assert.deepEqual(writes, []);
});
