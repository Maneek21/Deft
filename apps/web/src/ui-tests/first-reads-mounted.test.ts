import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

// A page load at a room's address: the sign-in check, the room list and the room's messages are asked for together
// (lib/first-reads.ts). The real sign-in provider, app layout, chat page and API client in a browser; only the network,
// the socket and the Next.js pieces are replaced, and each answer is let through when the test says so.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const ME = '/api/auth/me';
const ROOMS = '/api/spaces';
const MESSAGES = '/api/messages/room-1';
const SAID = 'The boat leaves at nine';
const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, scroll, replace, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const ENTRY = `import { createRoot } from 'react-dom/client';
import { Providers } from '@/app/providers';
import AppLayout from '@/app/(app)/layout';
import ChatPage from '@/app/(app)/chat/page';
import { getSocket } from '@/lib/socket';
// The server's answer to a join arrives as a message of its own, never in the same turn as the request.
const socket = getSocket();
const emit = socket.emit;
socket.emit = (event, ...args) => emit(event, ...args.map((arg) => typeof arg === 'function' ? (...reply) => setTimeout(() => arg(...reply), 0) : arg));
createRoot(document.getElementById('root')).render(<Providers><AppLayout><ChatPage /></AppLayout></Providers>);`;

const session = (sid: string, version = 'v1', id = 'viewer') => `h.${Buffer.from(JSON.stringify({ id, org_id: 'org', sid, version })).toString('base64url')}.s`;
const room = { id: 'room-1', name: 'harbour', type: 'private', description: null, topic: null, is_default: true };
const message = (content: string) => ({
  id: 'm1', space_id: 'room-1', user_id: 'mate', user_name: 'Mate', user_avatar: null, user_kind: 'human', content, parent_id: null,
  is_pinned: false, is_deleted: false, edited_at: null, metadata: null, created_at: '2026-12-14T10:00:00.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], files: [],
});
const me = (id = 'viewer') => ({ user: { id, name: 'Viewer', email: 'viewer@example.test', timezone: 'Europe/Paris', role: 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } });

let browser: any;
let js = '';
before(async () => {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife',
    jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@': path.join(web, 'src'),
    },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      // The socket is the stand-in for the sign-in provider too, which imports it by a relative path.
      b.onResolve({ filter: /^\.\/socket$/ }, () => ({ path: path.join(web, 'test/mounted/deft-socket.ts') }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

/** Status 0: the connection is lost. */
type Answer = { status?: number; body: unknown };
type Server = Record<string, (token: string) => Answer | Promise<Answer>>;

/** Opens `at` signed in. `asked` lists every request, `server` answers the ones a test names; the rest are empty. `kept` is what the browser keeps from before. */
async function open(t: any, at: string, server: Server, tokens: { access: string | null; refresh: string | null } = { access: session('one'), refresh: session('one') }, kept: Record<string, string> = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const asked: string[] = [];
  const errors: string[] = [];
  /** Each time the page leaves for the sign-in page. */
  const left: string[] = [];
  page.on('console', (line: any) => { if (line.text().includes('redirecting to login')) left.push(line.text()); });
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
    if (request.method() === 'GET' || url.pathname === '/api/auth/refresh') asked.push(url.pathname);
    const token = String(request.headers().authorization ?? '').slice(7);
    const known: Server = { [ME]: () => ({ body: me() }), [ROOMS]: () => ({ body: [room] }), [MESSAGES]: () => ({ body: { messages: [message(SAID)], next_cursor: null } }), ...server };
    const { status = 200, body } = request.method() === 'GET' || known[url.pathname] ? await (known[url.pathname]?.(token) ?? { body: [] }) : { body: {} };
    if (status === 0) return route.abort().catch(() => {});
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
  });
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate(({ access, refresh, kept }: { access: string | null; refresh: string | null; kept: Record<string, string> }) => {
    if (access) localStorage.setItem('deft-access-token', access);
    if (refresh) localStorage.setItem('deft-refresh-token', refresh);
    for (const [key, value] of Object.entries(kept)) localStorage.setItem(key, value);
  }, { ...tokens, kept });
  await page.addScriptTag({ content: js });
  const count = (what: string) => asked.filter((one) => one === what).length;
  const until = async (done: () => boolean, what: string) => {
    for (const end = Date.now() + 5000; !done();) {
      assert.ok(Date.now() < end, `${what}; asked: ${asked.join(', ')}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return { page, asked, errors, left, count, until };
}
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}
/** Time for an answer that was let through to reach the page. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
const text = (page: any): Promise<string> => page.locator('body').innerText();

test('the check, the rooms and the messages are asked for together, and nothing shows before the check answers', async (t) => {
  const check = gate();
  const { page, count, until, errors } = await open(t, '/chat?space=room-1', { [ME]: async () => { await check.opened; return { body: me() }; } });
  await until(() => count(ME) === 1 && count(ROOMS) === 1 && count(MESSAGES) === 1, 'all three asked');
  await settle();
  const before = await text(page);
  assert.ok(!before.includes(SAID) && !before.includes('harbour'), 'no room and no message before the check has answered');
  check.open();
  await page.getByText(SAID).waitFor();
  assert.equal(count(ROOMS), 1, 'the rooms are read once');
  assert.deepEqual(errors, []);
});

test('the messages read ahead are shown without waiting for the catch-up read that follows them', async (t) => {
  let reads = 0;
  const catchUp = gate();
  t.after(catchUp.open);
  const { page, until } = await open(t, '/chat?space=room-1', { [MESSAGES]: async () => {
    if (++reads > 1) await catchUp.opened;
    return { body: { messages: [message(SAID)], next_cursor: null } };
  } });
  await page.getByText(SAID).waitFor();
  await until(() => reads > 1, 'the catch-up asked');
});

test('a refused check shows nothing of what was asked for with it', async (t) => {
  const check = gate();
  const { page, count, until } = await open(t, '/chat?space=room-1', { [ME]: async () => { await check.opened; return { status: 403, body: { error: 'No', code: 'FORBIDDEN' } }; } });
  await until(() => count(MESSAGES) === 1, 'the messages asked');
  check.open();
  await settle();
  const shown = await text(page);
  assert.ok(!shown.includes(SAID) && !shown.includes('harbour'));
});

test('an address that names no room, or not as an id, waits for the check', async (t) => {
  for (const at of ['/dashboard?space=room-1', '/chat?space=..%2Fauth%2Fme']) {
    const check = gate();
    const { asked, count, until } = await open(t, at, { [ME]: async () => { await check.opened; return { body: me() }; } });
    await until(() => count(ME) === 1, 'the check asked');
    await settle();
    assert.deepEqual(asked, [ME], at);
    check.open();
  }
});

/** Where the browser keeps the room /chat opens by itself, for one person in one workspace. */
const keptFor = (id = 'viewer', org = 'org') => `deft-chat-opens:${org}:${id}`;
const other = (id: string, name: string) => ({ ...room, id, name, is_default: false });

test('/chat reads the rooms with the check, and from the second visit the messages of the room it opens', async (t) => {
  const first = await open(t, '/chat', {});
  await first.page.getByText(SAID).waitFor();
  assert.equal(await first.page.evaluate((key: string) => localStorage.getItem(key), keptFor()), 'room-1');

  for (const [kept, asked] of [[{}, [ME, ROOMS]], [{ [keptFor()]: 'room-1' }, [ME, MESSAGES, ROOMS]]] as const) {
    const check = gate();
    const visit = await open(t, '/chat', { [ME]: async () => { await check.opened; return { body: me() }; } }, undefined, kept);
    await visit.until(() => visit.count(ROOMS) === 1, 'the rooms asked');
    await settle();
    assert.deepEqual([...visit.asked].sort(), [...asked].sort());
    assert.ok(!(await text(visit.page)).includes(SAID), 'nothing shows before the check has answered');
    check.open();
    await visit.page.getByText(SAID).waitFor();
    assert.equal(visit.count(ROOMS), 1, 'the rooms are read once');
    assert.deepEqual(visit.errors, []);
  }
});

test('/chat opens the same room as without a kept one; a kept room that is gone says nothing and is replaced', async (t) => {
  for (const status of [200, 403, 404]) {
    const { page, count, errors } = await open(t, '/chat', {
      [ROOMS]: () => ({ body: [other('room-2', 'jetty'), room] }),
      '/api/messages/room-2': () => (status === 200 ? { body: { messages: [message('Said in the other room')], next_cursor: null } } : { status, body: { error: 'Not a member of this space', code: 'FORBIDDEN' } }),
    }, undefined, { [keptFor()]: 'room-2' });
    await page.getByText(SAID).waitFor();
    await settle();
    const shown = await text(page);
    assert.ok(!shown.includes('Said in the other room') && !shown.includes('Not a member') && !shown.includes('access'), shown);
    assert.equal(count('/api/messages/room-2'), 1);
    assert.equal(await page.evaluate((key: string) => localStorage.getItem(key), keptFor()), 'room-1');
    assert.deepEqual(errors, []);
  }
});

test('a kept room is asked for only by its own person in its own workspace, as an id, and not under a link to a message or thread', async (t) => {
  for (const [at, kept] of [
    ['/chat', { [keptFor('other')]: 'room-1', [keptFor('viewer', 'elsewhere')]: 'room-1' }],
    ['/chat', { [keptFor()]: '../auth/me' }],
    ['/chat?message=m-9', { [keptFor()]: 'room-1' }],
    ['/chat?thread=m-9', { [keptFor()]: 'room-1' }],
  ] as const) {
    const check = gate();
    const { asked, count, until } = await open(t, at, { [ME]: async () => { await check.opened; return { body: me() }; } }, undefined, kept as Record<string, string>);
    await until(() => count(ROOMS) === 1, 'the rooms asked');
    await settle();
    assert.deepEqual([...asked].sort(), [ME, ROOMS].sort(), at);
    check.open();
  }
});

test('rooms read while another person signs in are kept for neither', async (t) => {
  const rooms = gate();
  const next = session('two', 'v1', 'other');
  const { page, count, until } = await open(t, '/dashboard', { [ROOMS]: async (token) => { if (token !== next) await rooms.opened; return { body: token === next ? [] : [room] }; } });
  await until(() => count(ROOMS) === 1, 'the rooms asked');
  await page.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, next);
  rooms.open();
  await settle();
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('deft-chat-opens:'))), []);
});

test('an expired session is refreshed once for all three, whichever is refused last', async (t) => {
  for (const last of [ME, ROOMS, MESSAGES]) {
    const old = session('one');
    const late = gate();
    const expired = (path: string, body: unknown) => async (token: string): Promise<Answer> => {
      if (token !== old) return { body };
      if (path === last) await late.opened;
      return { status: 401, body: { error: 'Expired', code: 'INVALID_TOKEN' } };
    };
    const { page, count, until } = await open(t, '/chat?space=room-1', {
      '/api/auth/refresh': () => ({ body: { accessToken: session('one', 'v2'), refreshToken: session('one', 'v2') } }),
      [ME]: expired(ME, me()), [ROOMS]: expired(ROOMS, [room]), [MESSAGES]: expired(MESSAGES, { messages: [message(SAID)], next_cursor: null }),
    });
    // The other two are refreshed and sent again before the last refusal arrives.
    await until(() => [ME, ROOMS, MESSAGES].every((path) => count(path) >= (path === last ? 1 : 2)), 'two sent again');
    await settle();
    late.open();
    await page.getByText(SAID).waitFor();
    assert.equal(count('/api/auth/refresh'), 1, `one refresh when ${last} is refused last`);
  }
});

test('a room this person cannot open shows the same page as before, and none of its content', async (t) => {
  const no = () => ({ status: 403, body: { error: 'Not a member of this space', code: 'FORBIDDEN' } });
  const { page, errors } = await open(t, '/chat?space=room-2', { '/api/messages/room-2': no, '/api/spaces/room-2': no });
  await page.getByText('Select a space to start chatting').waitFor();
  assert.ok(!(await text(page)).includes(SAID));
  assert.deepEqual(errors, []);
});

test('messages that could not be read ahead are read again when the room opens', async (t) => {
  let reads = 0;
  const { page } = await open(t, '/chat?space=room-1', { [MESSAGES]: () => (++reads === 1 ? { status: 503, body: { error: 'Busy', code: 'UNAVAILABLE' } } : { body: { messages: [message(SAID)], next_cursor: null } }) });
  await page.getByText(SAID).waitFor();
});

test('signing out in another tab while the page loads shows nothing', async (t) => {
  const check = gate();
  const { page, count, until } = await open(t, '/chat?space=room-1', { [ME]: async () => { await check.opened; return { body: me() }; } });
  await until(() => count(MESSAGES) === 1, 'the messages asked');
  await page.evaluate(() => {
    const old = localStorage.getItem('deft-refresh-token');
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: 'deft-refresh-token', oldValue: old, newValue: null, storageArea: localStorage }));
  });
  check.open();
  await settle();
  const shown = await text(page);
  assert.ok(!shown.includes(SAID) && !shown.includes('harbour'));
});

test('another sign-in while the page loads reads the room again as that person', async (t) => {
  const first = session('one');
  const next = session('two', 'v1', 'other');
  const check = gate();
  const { page, count, until } = await open(t, '/chat?space=room-1', {
    [ME]: async (token) => { if (token === first) await check.opened; return { body: me(token === first ? 'viewer' : 'other') }; },
    [MESSAGES]: (token) => ({ body: { messages: [message(token === first ? SAID : 'Seen by the other person')], next_cursor: null } }),
  });
  await until(() => count(MESSAGES) === 1, 'the messages asked');
  await settle();
  await page.evaluate((token: string) => {
    const old = localStorage.getItem('deft-refresh-token');
    localStorage.setItem('deft-access-token', token);
    localStorage.setItem('deft-refresh-token', token);
    window.dispatchEvent(new StorageEvent('storage', { key: 'deft-refresh-token', oldValue: old, newValue: token, storageArea: localStorage }));
  }, next);
  await page.getByText('Seen by the other person').waitFor();
  check.open();
  await settle();
  assert.ok(!(await text(page)).includes(SAID));
});

test('rooms that answer after another person signed in are not listed for them', async (t) => {
  const first = session('one');
  const next = session('two', 'v1', 'other');
  const rooms = gate();
  const check = gate();
  const { page, count, until } = await open(t, '/dashboard', {
    [ME]: async (token) => { if (token === next) await check.opened; return { body: me(token === first ? 'viewer' : 'other') }; },
    [ROOMS]: async (token) => { if (token !== first) return { status: 503, body: { error: 'Busy', code: 'UNAVAILABLE' } }; await rooms.opened; return { body: [room] }; },
  });
  await until(() => count(ROOMS) === 1, 'the rooms asked');
  await settle();
  await page.evaluate((token: string) => {
    const old = localStorage.getItem('deft-refresh-token');
    localStorage.setItem('deft-access-token', token);
    localStorage.setItem('deft-refresh-token', token);
    window.dispatchEvent(new StorageEvent('storage', { key: 'deft-refresh-token', oldValue: old, newValue: token, storageArea: localStorage }));
  }, next);
  await until(() => count(ME) === 2, 'the other person checked');
  rooms.open();
  await settle();
  check.open();
  await settle();
  await until(() => count(ROOMS) > 1, 'the rooms of the other person asked');
  await settle();
  assert.ok(!(await text(page)).includes('harbour'));
});

test('a start with only a refresh token refreshes once, for all three', async (t) => {
  const tokens: string[] = [];
  const fresh = session('one', 'v2');
  const refresh = gate();
  const seen = (body: unknown) => (token: string) => { tokens.push(token); return { body }; };
  const { page, asked, count, until } = await open(t, '/chat?space=room-1', {
    '/api/auth/refresh': async () => { await refresh.opened; return { body: { accessToken: fresh, refreshToken: fresh } }; },
    [ME]: seen(me()), [ROOMS]: seen([room]), [MESSAGES]: seen({ messages: [message(SAID)], next_cursor: null }),
  }, { access: null, refresh: session('one') });
  await until(() => count('/api/auth/refresh') === 1, 'the refresh asked');
  await settle();
  assert.deepEqual(asked, ['/api/auth/refresh'], 'nothing is sent before the refresh answers');
  refresh.open();
  await page.getByText(SAID).waitFor();
  assert.equal(count('/api/auth/refresh'), 1);
  assert.equal(count(ROOMS), 1, 'the rooms are read once');
  assert.deepEqual([...new Set(tokens)], [fresh]);
});

test('a revoked session tries one refresh and leaves for the sign-in page once', async (t) => {
  for (const last of [ME, ROOMS, MESSAGES]) {
    const late = gate();
    const no = { status: 401, body: { error: 'Revoked', code: 'INVALID_TOKEN' } };
    const refused = (path: string) => async () => { if (path === last) await late.opened; return no; };
    const { page, left, count, until } = await open(t, '/chat?space=room-1', { '/api/auth/refresh': () => no, [ME]: refused(ME), [ROOMS]: refused(ROOMS), [MESSAGES]: refused(MESSAGES) });
    await until(() => left.length > 0, 'left for the sign-in page');
    late.open();
    await page.waitForURL('**/login?expired=1');
    await settle();
    assert.equal(count('/api/auth/refresh'), 1, `one refresh when ${last} is refused last`);
    assert.equal(left.length, 1, `one way out when ${last} is refused last`);
  }
});

test('a room link opened signed out is kept whole for after the sign-in', async (t) => {
  const { page, asked } = await open(t, '/chat?space=room-1&message=m1#m1', {}, { access: null, refresh: null });
  await page.waitForFunction(() => sessionStorage.getItem('deft-redirect-after-login') === '/chat?space=room-1&message=m1#m1');
  assert.deepEqual(asked, []);
});

test('a revoked session with only a refresh token does no more than the check alone', async (t) => {
  const no = () => ({ status: 401, body: { error: 'Revoked', code: 'INVALID_TOKEN' } });
  const seen: [number, number][] = [];
  for (const at of ['/chat', '/chat?space=room-1']) {
    const { left, count, until } = await open(t, at, { '/api/auth/refresh': no, [ME]: no, [ROOMS]: no, [MESSAGES]: no }, { access: null, refresh: session('one') });
    await until(() => left.length > 0, 'left for the sign-in page');
    await settle();
    seen.push([count('/api/auth/refresh'), left.length]);
  }
  assert.deepEqual(seen[1], seen[0], 'refreshes, and ways to the sign-in page');
});

test('after the check found the connection broken, the room is read again', async (t) => {
  for (const status of [503, 0]) {
    const check = gate();
    let broken = true;
    let version = 'before';
    const { page, count, until } = await open(t, '/chat?space=room-1', {
      [ME]: async () => { await check.opened; return broken ? { status, body: { error: 'Down', code: 'UNAVAILABLE' } } : { body: me() }; },
      [ROOMS]: () => ({ body: [{ ...room, name: `harbour-${version}` }] }),
    });
    await until(() => count(ROOMS) === 1 && count(MESSAGES) === 1, 'both asked');
    await settle();
    check.open();
    await page.getByText('Reconnecting to Deft').waitFor();
    broken = false;
    version = 'after';
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.getByText('harbour-after').first().waitFor();
    assert.equal(count(ROOMS), 2, `status ${status}`);
  }
});
