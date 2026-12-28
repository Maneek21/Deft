import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { frameScript, ORIGIN, SERVER } from '../../test/mounted/frame-harness';

// Two tabs of one browser. The first shows the real frame with the real sign-in; in the second one somebody signs in,
// which the first hears from the shared storage. Only the server and its live connection are stand-ins.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

let js = '', browser: any;
before(async () => {
  js = await frameScript(undefined, { signIn: 'real' });
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const room = (id: string, name: string) => ({ id, name, type: 'private', description: null, topic: null, is_default: false, is_archived: false });
const person = (id: string, name: string) => ({ id, name, kind: 'human', avatar_url: null });
/** What each person has: nobody else's page may name it. */
const THEIRS: Record<string, { name: string; rooms: ReturnType<typeof room>[]; people: ReturnType<typeof person>[]; unread: object[] }> = {
  ana: { name: 'Ana Ruiz', rooms: [room('room-harbor', 'harbor-client')], people: [person('ana', 'Ana Ruiz'), person('mira', 'Mira Holt')], unread: [{ space_id: 'room-harbor', unread: 3 }] },
  ben: { name: 'Ben Okoye', rooms: [room('room-lamp', 'lamp-client')], people: [person('ben', 'Ben Okoye'), person('lena', 'Lena Voss')], unread: [] },
};
const token = (id: string, sid: string, kind: string) => `h.${Buffer.from(JSON.stringify({ id, org_id: 'org-1', sid, jti: `${kind}-${sid}` })).toString('base64url')}.s`;
const said = (sent?: string): { id: string; sid: string } | null => { try { return JSON.parse(Buffer.from(sent!.split('.')[1]!, 'base64url').toString()); } catch { return null; } };

const others = new Function('window', `return ${SERVER}`) as (window: object) => (method: string, bare: string) => { status?: number; body: unknown };
function answerFor(id: string, method: string, bare: string) {
  const own = THEIRS[id]!;
  if (bare === '/api/auth/me') {
    return { body: {
      user: { ...person(id, own.name), email: `${id}@deft.test`, role: 'member', timezone: 'UTC', title: null, status_emoji: null, status_text: null, status_expires_at: null, show_read_receipts: true, appearance: null },
      org: { id: 'org-1', name: 'Deft', slug: 'deft' }, paused: null, mail: null,
    } };
  }
  if (bare === '/api/huddles/ice-servers') return { body: { ice_servers: [] } };
  return others({ __deftTestData: { spaces: own.rooms, people: own.people, unread: own.unread, unseen: 0 } })(method, bare) ?? { body: {} };
}

async function twoTabs(t: any) {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  // Who asked for what. An answer in `held` waits, one in `down` is refused.
  const asked: string[] = [];
  const held = new Map<string, Promise<void>>();
  const down = new Set<string>();
  // Access tokens whose time is over.
  const over = new Set<string>();
  await context.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== ORIGIN) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' });
    if (url.pathname === '/api/auth/refresh') {
      const { id, sid } = said(request.postDataJSON().refreshToken)!;
      asked.push(`${id} ${url.pathname}`);
      return route.fulfill({ json: { accessToken: token(id, sid, 'access-later'), refreshToken: token(id, sid, 'refresh-later') } });
    }
    const sent = request.headers().authorization;
    const id = said(sent)?.id;
    if (!id || over.has(sent.replace('Bearer ', ''))) return route.fulfill({ status: 401, json: { error: 'No', code: 'INVALID_TOKEN' } });
    const what = `${id} ${url.pathname}`;
    asked.push(request.method() === 'GET' ? what : `${request.method()} ${what}`);
    await held.get(what);
    const { status = 200, body } = down.has(what) ? { status: 503, body: { error: 'Busy', code: 'UNAVAILABLE' } } : answerFor(id, request.method(), url.pathname);
    return route.fulfill({ status, json: body }).catch(() => undefined); // Its page may be closed.
  });
  const tab = await context.newPage();
  const other = await context.newPage();
  for (const page of [tab, other]) page.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await Promise.all([tab.goto(`${ORIGIN}/chat`), other.goto(`${ORIGIN}/login`)]);
  /** What the second tab stores: a sign-in (another `sid`) or a renewal of the session (the same one). */
  const store = (id: string, sid: string, kind = 'new') => other.evaluate(([access, refresh]: string[]) => {
    localStorage.setItem('deft-access-token', access!); localStorage.setItem('deft-refresh-token', refresh!);
  }, [token(id, sid, `access-${kind}`), token(id, sid, `refresh-${kind}`)]);
  await store('ana', 'ana-1', 'first');
  await tab.evaluate(() => {
    const w = window as any;
    w.__sound = [];
    navigator.mediaDevices.getUserMedia = async () => {
      const stream = new AudioContext().createMediaStreamDestination().stream;
      w.__sound.push(...stream.getTracks());
      return stream;
    };
  });
  await tab.addScriptTag({ content: js });
  const sidebar = (name: string) => tab.locator('aside').getByText(name, { exact: true }).first();
  await sidebar('harbor-client').waitFor();
  const deliver = (event: string, payload: object) => tab.evaluate(([e, p]: any) => (window as any).__lines.at(-1).deliver(e, p), [event, payload]);
  return {
    tab, store, deliver, sidebar, down, over,
    /** How often this person asked for it. */
    count: (id: string, address: string) => asked.filter((one) => one === `${id} ${address}`).length,
    /** The person's next answers from there wait until the returned function is called. */
    hold: (id: string, address: string) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      held.set(`${id} ${address}`, promise);
      return () => { held.delete(`${id} ${address}`); resolve(); };
    },
    connected: (nth: number) => tab.waitForFunction((n: number) => (window as any).__lines[n - 1]?.connected, nth),
    presence: () => tab.evaluate(() => [...(window as any).__chat().presence]),
    /** What the frame held each time it was drawn for this person. */
    pictures: (id: string) => tab.evaluate((who: string) => (window as any).__pictures.filter((one: any) => one.person === who).map((one: any) => one.kept), id) as Promise<string[]>,
    ring: (id: string, space: { id: string; name: string }, by: string) => deliver('huddle:ring', { huddle_id: id, space_id: space.id, space_name: space.name, created_by_name: by, participants: [{ user_id: 'x', user_name: by, muted: false }] }),
    rings: () => tab.getByText('started a huddle'),
    // Without styles both are there, the phone's and the wide screen's.
    inCall: () => tab.getByRole('button', { name: 'Leave huddle', exact: true }),
    lines: () => tab.evaluate(() => (window as any).__lines.map((line: any) => line.connected)),
    sound: () => tab.evaluate(() => (window as any).__sound.map((track: MediaStreamTrack) => track.readyState)),
  };
}
type Tabs = Awaited<ReturnType<typeof twoTabs>>;

const ONCE = ['/api/auth/me', '/api/spaces', '/api/spaces/unread', '/api/members'];
const harbor = THEIRS.ana!.rooms[0]!;
const lamp = THEIRS.ben!.rooms[0]!;

async function joinCall(f: Tabs) {
  await f.ring('call-1', harbor, 'Mira Holt');
  await f.tab.getByRole('button', { name: 'Join', exact: true }).dispatchEvent('click');
  await f.tab.waitForFunction(() => (window as any).__lines.at(-1).sent.some(([event]: string[]) => event === 'huddle:join'));
  await f.deliver('huddle:joined', { huddle_id: 'call-1', space_id: harbor.id, participants: [{ user_id: 'ana', user_name: 'Ana Ruiz', muted: false }] });
  await f.inCall().first().waitFor();
  assert.deepEqual(await f.sound(), ['live']);
}

test('somebody else signs in in another tab: nothing of the person before is left, and calls ring for the new one', async (t) => {
  const f = await twoTabs(t);
  await f.ring('call-1', harbor, 'Mira Holt');
  await f.deliver('presence:init', [{ user_id: 'mira', status: 'online' }]);
  await f.rings().waitFor();
  await f.tab.evaluate(() => (window as any).__chat().setThreadMessage({
    id: 'm-1', content: 'The price for harbor', space_id: 'room-harbor', user_id: 'mira', user_name: 'Mira Holt', user_avatar: null, is_deleted: false, edited_at: null, created_at: '2026-12-01T09:00:00.000Z',
  }));
  await f.tab.waitForFunction(() => { const chat = (window as any).__chat(); return chat.threadMessage && chat.unreadCounts.size && chat.presence.size && chat.spaces.length; });

  await f.store('ben', 'ben-1');
  await f.sidebar('lamp-client').waitFor();
  // From the first picture of the new person on, not only at the end.
  const seen = await f.pictures('ben');
  assert.ok(seen.length > 0);
  for (const kept of seen) assert.doesNotMatch(kept, /harbor|mira|price/i);
  assert.equal(await f.rings().count(), 0);
  assert.doesNotMatch(await f.tab.locator('body').innerText(), /harbor|Mira/);
  assert.deepEqual(await f.lines(), [false, true], 'the connection of the person before is closed');

  await f.ring('call-2', lamp, 'Lena Voss');
  await f.rings().waitFor();
});

test('each of the two loads their page once, over one connection', async (t) => {
  const f = await twoTabs(t);
  const loadedOnce = async (id: string) => {
    while (f.count(id, '/api/spaces/unread') === 0) await f.tab.waitForTimeout(20);
    await f.tab.waitForTimeout(500);
    assert.deepEqual(ONCE.map((address) => `${f.count(id, address)} ${address}`), ONCE.map((address) => `1 ${address}`), id);
  };
  await loadedOnce('ana');
  assert.deepEqual(await f.lines(), [true]);
  await f.store('ben', 'ben-1');
  await f.sidebar('lamp-client').waitFor();
  await loadedOnce('ben');
  assert.deepEqual(await f.lines(), [false, true]);
});

test('what the new connection says before the next person is confirmed is kept for them', async (t) => {
  const f = await twoTabs(t);
  const confirm = f.hold('ben', '/api/auth/me');
  await f.store('ben', 'ben-1');
  await f.connected(2);
  await f.deliver('presence:init', [{ user_id: 'lena', status: 'online' }]); // The server says it once.
  confirm();
  await f.sidebar('lamp-client').waitFor();
  assert.deepEqual(await f.presence(), [['lena', 'online']]);
  assert.deepEqual(await f.lines(), [false, true]);
});

test('a list of rooms that answers after somebody else signed in is not shown to them, also when theirs fails', async (t) => {
  const f = await twoTabs(t);
  const answer = f.hold('ana', '/api/spaces');
  const confirm = f.hold('ben', '/api/auth/me');
  f.down.add('ben /api/spaces');
  const before = f.count('ana', '/api/spaces');
  await f.tab.evaluate(() => { void (window as any).__chat().refreshSpaces(); });
  while (f.count('ana', '/api/spaces') === before) await f.tab.waitForTimeout(20);
  await f.store('ben', 'ben-1');
  await f.connected(2);
  const answered = f.tab.waitForResponse((response: any) => new URL(response.url()).pathname === '/api/spaces');
  answer();
  await answered;
  await f.tab.waitForTimeout(200);
  confirm();
  await f.tab.waitForFunction(() => (window as any).__pictures.some((one: any) => one.person === 'ben'));
  while (f.count('ben', '/api/spaces') === 0) await f.tab.waitForTimeout(20);
  await f.tab.waitForTimeout(200);
  for (const kept of await f.pictures('ben')) assert.doesNotMatch(kept, /harbor|mira/i);
  assert.doesNotMatch(await f.tab.locator('body').innerText(), /harbor|Mira/);
});

test('whoever waits for the rooms gets none when the session ends before the unread counts come', async (t) => {
  const f = await twoTabs(t);
  const answer = f.hold('ana', '/api/spaces/unread');
  const before = f.count('ana', '/api/spaces/unread');
  await f.tab.evaluate(() => { (window as any).__rooms = (window as any).__chat().refreshSpaces(); });
  while (f.count('ana', '/api/spaces/unread') === before) await f.tab.waitForTimeout(20);
  await f.store('ben', 'ben-1');
  await f.sidebar('lamp-client').waitFor();
  answer();
  assert.equal(await f.tab.evaluate(() => (window as any).__rooms), null); // A direct chat of the person before would open.
});

test('somebody else signs in in another tab while a call runs here: the call ends, and the microphone with it', async (t) => {
  const f = await twoTabs(t);
  await joinCall(f);
  await f.store('ben', 'ben-1');
  await f.sidebar('lamp-client').waitFor();
  assert.deepEqual(await f.sound(), ['ended']);
  assert.equal(await f.inCall().count(), 0);
  assert.doesNotMatch(await f.tab.locator('body').innerText(), /huddle/i, 'nor a word about the call of the person before');
});

test('a renewal of the same sign-in, in another tab or here after hours, leaves the call, an open thread and half a sentence as they are', async (t) => {
  const f = await twoTabs(t);
  await joinCall(f);
  await f.tab.locator('#half').fill('Half a sent');
  await f.tab.evaluate(() => {
    (document.querySelector('#half') as any).__same = true;
    (window as any).__chat().setThreadMessage({ id: 'm-1', content: 'The price', space_id: 'room-harbor', user_id: 'mira', user_name: 'Mira Holt', user_avatar: null, is_deleted: false, edited_at: null, created_at: '2026-12-01T09:00:00.000Z' });
  });
  const stored = (kind: string) => f.tab.waitForFunction((next: string) => localStorage.getItem('deft-access-token') === next, token('ana', 'ana-1', kind));
  const asItWas = async (when: string) => {
    await f.tab.waitForTimeout(500);
    assert.deepEqual(await f.tab.evaluate(() => {
      const half = document.querySelector('#half') as any;
      return { half: half.value, sameBox: half.__same === true, thread: (window as any).__chat().threadMessage?.content, room: (window as any).__chat().spaces[0]?.name };
    }), { half: 'Half a sent', sameBox: true, thread: 'The price', room: 'harbor-client' }, when);
    assert.deepEqual(await f.sound(), ['live'], when);
    assert.notEqual(await f.inCall().count(), 0, when);
    assert.deepEqual(await f.lines(), [true], when);
  };
  await f.store('ana', 'ana-1', 'renewed');
  await stored('access-renewed');
  await asItWas('renewed in another tab');

  // The laptop wakes up: the token's time is over, the page is looked at again and asks who is signed in.
  f.over.add(token('ana', 'ana-1', 'access-renewed'));
  const before = f.count('ana', '/api/auth/me');
  await f.tab.evaluate(() => {
    for (const event of ['focus', 'online']) window.dispatchEvent(new Event(event));
    document.dispatchEvent(new Event('visibilitychange'));
    void (window as any).__checkSignIn();
    void (window as any).__chat().refreshSpaces();
  });
  await stored('access-later');
  while (f.count('ana', '/api/auth/me') === before) await f.tab.waitForTimeout(20);
  assert.equal(f.count('ana', '/api/auth/refresh'), 1);
  await asItWas('renewed here');
});

test('the same person signs in again in another tab: their rooms are back, and calls ring', async (t) => {
  const f = await twoTabs(t);
  await f.store('ana', 'ana-2');
  await f.tab.waitForFunction(() => (window as any).__lines.length === 2);
  await f.sidebar('harbor-client').waitFor();
  await f.ring('call-3', harbor, 'Mira Holt');
  await f.rings().waitFor();
});
