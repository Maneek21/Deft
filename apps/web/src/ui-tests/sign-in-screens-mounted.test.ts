import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import NotFound from '@/app/not-found';
import { serverScopes } from './server-scopes';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Two things a person does on the sign-in family of pages (170), in Chromium with the API answered by page.route:
// - L-121, the access page: the ready choice that is marked is always the one the ticked boxes are, and what
//   "Allow access" sends is what is ticked.
// - L-122, Settings → Profile: turning two-step verification on can be cancelled before anything is saved.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  // One router and one set of search params for the life of the page, as Next gives.
  'next/navigation': 'const router = { push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }; const params = new URLSearchParams(window.location.search); export const usePathname = () => window.location.pathname; export const useRouter = () => router; export const useSearchParams = () => params;',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}
const SESSION = { access: token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a1' }), refresh: token({ id: 'user-a', org_id: 'org', sid: 'session-a', jti: 'a2' }) };

let browser: any;
/** The app's real styles, for the checks that are about where things stand and what colour they are. */
let css = '';
before(async () => {
  css = await appStyles(['src/app/oauth/authorize/page.tsx', 'src/app/not-found.tsx', 'src/components/auth-screen.tsx']);
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function bundle(importLine: string, element: string): Promise<string> {
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
${importLine};
import { AuthProvider } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(${element})));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

type Seen = Array<{ method: string; path: string; body: any }>;

type Reply = { status?: number; body: unknown } | null;
async function open(url: string, script: string, answer: (path: string, method: string) => Reply | Promise<Reply>, html = '<div id="root"></div>') {
  const context = await browser.newContext();
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const seen: Seen = [];
  await tab.route('**/*', (route: any) => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin !== 'http://127.0.0.1') return route.abort();
    if (target.pathname === new URL(url).pathname) return route.fulfill({ contentType: 'text/html', body: html });
    seen.push({ method: request.method(), path: target.pathname, body: request.postData() ? JSON.parse(request.postData()) : null });
    void (async () => {
      const reply = await answer(target.pathname, request.method()) ?? (target.pathname === '/api/auth/me'
        ? { body: { user: { id: 'user-a', name: 'Ada', email: 'ada@example.test', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } } }
        : null);
      if (!reply) return route.abort();
      return route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body) });
    })().catch(() => {});
  });
  await tab.goto(url);
  await tab.evaluate(({ access, refresh }: { access: string; refresh: string }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', refresh);
  }, SESSION);
  await tab.addScriptTag({ content: script });
  return { tab, seen, close: () => context.close() };
}

const SERVER = serverScopes('REMOTE_MCP_AUTHORIZATION_SCOPES');
const DEFAULT_READ = serverScopes('REMOTE_MCP_DEFAULT_READ_SCOPES');

/** The access page, with the server's answer to "what does this app ask for". */
async function openAccess(answer: { scopes: string[]; available_scopes: string[]; mode?: 'deft-choice' | 'client-requested'; cannot_give?: string } | null, hold?: Promise<void>) {
  const page = path.join(web, 'src/app/oauth/authorize/page.tsx');
  const f = await open('http://127.0.0.1/oauth/authorize?client_id=c1', await bundle(`import Page from ${JSON.stringify(page)}`, 'Page'), async (route, method) => {
    if (route === '/api/oauth/authorize/preview') {
      await hold;
      if (!answer) return { status: 400, body: { error_description: 'Unknown client' } };
      return { body: { issuer: 'http://127.0.0.1', client: { client_id: 'c1', client_name: 'Helper', client_uri: null, logo_uri: null }, resource: 'http://127.0.0.1/mcp', scopes: answer.scopes, available_scopes: answer.available_scopes, scope_selection_mode: answer.mode ?? 'deft-choice', profile: 'default', cannot_give: answer.cannot_give } };
    }
    // Stops the test here: an answer with a redirect would leave the page.
    if (route === '/api/oauth/authorize' && method === 'POST') return { status: 400, body: { error_description: 'stopped by the test' } };
    return null;
  }, appHtml({ theme: 'light', css }));
  const readOnly = f.tab.getByRole('button', { name: 'Read only' });
  const full = f.tab.getByRole('button', { name: /^(Full workspace|Requested access)$/ });
  return {
    ...f,
    readOnly,
    full,
    marked: async () => [await readOnly.getAttribute('aria-pressed'), await full.getAttribute('aria-pressed')],
    /** Where the two ready choices stand: a press must not move one under the pointer. */
    edges: async () => [(await readOnly.boundingBox())!.x, (await full.boundingBox())!.x],
    box: (scope: string) => f.tab.getByRole('checkbox', { name: new RegExp(scope) }),
    // The drawn box stands for the hidden input, and the whole row with its words is the target.
    tick: (scope: string) => f.tab.locator('label').filter({ hasText: scope }).click(),
    ticked: () => f.tab.getByRole('checkbox').evaluateAll((boxes: Element[]) => boxes.filter((box) => (box as HTMLInputElement).checked).length),
  };
}

test('L-121: every permission has its own box, the marked choice follows them, and what is ticked is what is sent', async () => {
  const f = await openAccess({ scopes: DEFAULT_READ, available_scopes: SERVER });
  try {
    await f.readOnly.waitFor();
    assert.equal(await f.tab.getByRole('checkbox').count(), SERVER.length, 'as many boxes as permissions');
    // The server's first answer is not all the reads, so neither ready choice is the one.
    assert.deepEqual(await f.marked(), ['false', 'false']);
    await f.tab.getByText(`${DEFAULT_READ.length} of ${SERVER.length} permissions on`).waitFor();

    const edges = await f.edges();
    await f.readOnly.click();
    assert.deepEqual(await f.marked(), ['true', 'false']);
    assert.deepEqual(await f.edges(), edges, 'neither button moved');

    await f.full.click();
    assert.deepEqual(await f.marked(), ['false', 'true']);
    assert.deepEqual(await f.edges(), edges, 'neither button moved');
    await f.tab.getByText(`${SERVER.length} of ${SERVER.length} permissions on`).waitFor();
    await f.tab.getByText('Run reviewed App actions as you').waitFor();

    const actions = SERVER.filter((scope) => !scope.startsWith('read:') && scope !== 'offline_access');
    assert.ok(actions.includes('invoke:apps'));
    for (const scope of actions) await f.tick(scope);
    assert.deepEqual(await f.marked(), ['true', 'false'], 'every action off is read only');
    await f.tab.getByText('Knowledge access').waitFor();

    await f.tab.getByRole('button', { name: 'Allow access' }).click();
    const failure = f.tab.getByRole('alert').filter({ hasText: 'stopped by the test' });
    await failure.waitFor();
    // Where the person is looking: just above the button they pressed, not at the top of a long card.
    const gap = (await f.tab.getByRole('button', { name: 'Allow access' }).boundingBox())!.y - (await failure.boundingBox())!.y;
    assert.ok(gap > 0 && gap < 120, `${gap}px`);
    const sent = f.seen.find((call) => call.method === 'POST' && call.path === '/api/oauth/authorize');
    assert.deepEqual(sent?.body, { client_id: 'c1', scope: SERVER.filter((scope) => !actions.includes(scope)).join(' ') });
  } finally {
    await f.close();
  }
});

test('L-121: running App actions is an action, with its own box, apart from reading Apps', async () => {
  const both = ['read:apps', 'invoke:apps'];
  const f = await openAccess({ scopes: both, available_scopes: both, mode: 'client-requested' });
  try {
    await f.readOnly.waitFor();
    assert.equal(await f.tab.getByRole('checkbox').count(), 2);
    assert.deepEqual(await f.marked(), ['false', 'true']);
    await f.tab.getByText('Workspace helper access').waitFor();

    await f.readOnly.click();
    assert.deepEqual(await f.marked(), ['true', 'false']);
    assert.equal(await f.box('invoke:apps').isChecked(), false);
    assert.equal(await f.ticked(), 1);
    await f.tab.getByText('Knowledge access').waitFor();
    await f.tab.getByRole('listitem').filter({ hasText: 'Cannot: Run App actions' }).waitFor();

    // A partial choice of its own.
    await f.tick('read:apps');
    await f.tick('invoke:apps');
    assert.deepEqual(await f.marked(), ['false', 'false']);
    await f.tab.getByText('1 of 2 permissions on').waitFor();
    await f.tab.getByText('Workspace helper access').waitFor();
    assert.equal(await f.tab.getByText('can read your', { exact: false }).count(), 0, 'nothing is read');

    await f.tab.getByRole('button', { name: 'Allow access' }).click();
    await f.tab.getByRole('alert').filter({ hasText: 'stopped by the test' }).waitFor();
    const sent = f.seen.find((call) => call.method === 'POST' && call.path === '/api/oauth/authorize');
    assert.deepEqual(sent?.body, { client_id: 'c1', scope: 'invoke:apps' });
  } finally {
    await f.close();
  }
});

test('the access page names the workspace and the person, counts what can change, and follows a switch in another window', async () => {
  const page = path.join(web, 'src/app/oauth/authorize/page.tsx');
  const scopes = ['read:tasks', 'read:wiki', 'write:tasks', 'write:messages'];
  let now = { workspace: { id: 'org-1', name: 'Harbor Lane', logo_url: null as string | null }, person: { id: 'user-a', name: 'Ada' } };
  const f = await open('http://127.0.0.1/oauth/authorize?client_id=c1', await bundle(`import Page from ${JSON.stringify(page)}`, 'Page'), async (route, method) => {
    if (route === '/api/oauth/authorize/preview') return { body: { issuer: 'http://127.0.0.1', client: { client_id: 'c1', client_name: 'Helper', client_uri: null, logo_uri: null },
      ...now, has_other_workspaces: true, resource: 'http://127.0.0.1/mcp', scopes, available_scopes: scopes, scope_selection_mode: 'client-requested', profile: 'default' } };
    if (route === '/api/oauth/authorize' && method === 'POST') {
      now = { ...now, workspace: { id: 'org-2', name: 'North Pier', logo_url: null } };
      return { status: 409, body: { error: 'You are now signed in to another workspace or account. Check the page and choose again.', code: 'SESSION_CHANGED' } };
    }
    return null;
  }, appHtml({ theme: 'light', css }));
  try {
    const allow = f.tab.getByRole('button', { name: 'Allow access' });
    await allow.waitFor();
    await f.tab.getByText('Signed in as Ada').waitFor();
    await f.tab.getByText(/more than one workspace\. This connects only Harbor Lane\./).waitFor();
    const beside = () => allow.evaluate((button: Element) => document.getElementById(button.getAttribute('aria-describedby')!)!.textContent);
    assert.equal(await beside(), 'This connects Helper to Harbor Lane as Ada.');

    const changes = f.tab.getByRole('group', { name: 'Can change: 2' });
    assert.equal(await changes.getByRole('checkbox').count(), 2);
    assert.equal(await f.tab.getByRole('group', { name: 'Can only read: 2' }).getByRole('checkbox').count(), 2);
    assert.equal(await f.tab.getByRole('checkbox', { checked: true }).count(), 4, 'what the app asked for');
    await f.tab.getByRole('button', { name: 'Read only' }).click();
    await f.tab.getByRole('group', { name: 'Can change: 0 of 2' }).waitFor();

    await allow.click();
    await f.tab.getByRole('alert').filter({ hasText: 'now signed in to another workspace' }).waitFor();
    assert.equal(await beside(), 'This connects Helper to North Pier as Ada.');
    assert.equal(await f.tab.getByText('Harbor Lane').count(), 0);
    const sent = f.seen.find((call) => call.method === 'POST' && call.path === '/api/oauth/authorize')!.body as Record<string, string>;
    assert.deepEqual([sent.shown_workspace_id, sent.shown_user_id, sent.scope], ['org-1', 'user-a', 'read:tasks read:wiki']);
  } finally {
    await f.close();
  }
});

type Shown = { app?: string; workspace: string; person: string; email: string; role: string; scopes?: string[] };
const ASKED = ['read:tasks', 'write:tasks', 'write:workspace'];
/** The access page of `first`. A press finds the session of `then`; `reload` is how its answer comes. */
async function openAs(first: Shown, then?: Shown, reload: () => Promise<Reply> | null = () => null) {
  const page = path.join(web, 'src/app/oauth/authorize/page.tsx');
  let now = first;
  const f = await open('http://127.0.0.1/oauth/authorize?client_id=c1', await bundle(`import Page from ${JSON.stringify(page)}`, 'Page'), async (route, method) => {
    // The page's own copy of who is signed in stays the first one until another window tells it.
    if (route === '/api/auth/me') return { body: { user: { id: now.person, name: now.person, email: now.email, timezone: 'UTC', role: now.role }, org: { id: now.workspace, name: now.workspace, slug: 'org' } } };
    if (route === '/api/oauth/authorize/preview') {
      const held = now === first ? null : await reload();
      if (held) return held;
      const scopes = now.scopes ?? ASKED;
      return { body: { issuer: 'http://127.0.0.1', client: { client_id: 'c1', client_name: now.app ?? 'Helper', client_uri: null, logo_uri: null },
        workspace: { id: now.workspace, name: now.workspace, logo_url: null }, person: { id: now.person, name: now.person, email: now.email, role: now.role },
        has_other_workspaces: true, resource: 'http://127.0.0.1/mcp', scopes, available_scopes: scopes, scope_selection_mode: 'deft-choice', profile: 'default' } };
    }
    if (route === '/api/oauth/authorize' && method === 'POST') {
      if (!then || now === then) return { status: 400, body: { error_description: 'stopped by the test' } };
      now = then;
      return { status: 409, body: { error: 'You are now signed in to another workspace or account. Check the page and choose again.', code: 'SESSION_CHANGED' } };
    }
    return null;
  }, appHtml({ theme: 'light', css }));
  const allow = f.tab.getByRole('button', { name: 'Allow access' });
  await allow.waitFor();
  return {
    ...f, allow,
    text: () => f.tab.locator('main').innerText() as Promise<string>,
    changed: f.tab.getByRole('alert').filter({ hasText: 'now signed in to another workspace' }),
    switchTo: (next: Shown) => { now = next; },
  };
}
const ADA: Shown = { workspace: 'Harbor Lane', person: 'Ada', email: 'ada@example.test', role: 'member' };
const GUEST_WORDS = /Create, edit and trash Drive documents and manage your inbox\./;
const MEMBER_WORDS = /Manage inbox, approvals, projects and agents within your role\./;

for (const [what, first, then] of [
  ['a member who is now a guest elsewhere', ADA, { ...ADA, workspace: 'North Pier', role: 'guest' }],
  ['a guest who is now a member elsewhere', { ...ADA, role: 'guest' }, { ...ADA, workspace: 'North Pier' }],
  ['another person', ADA, { workspace: 'North Pier', person: 'Bo', email: 'bo@example.test', role: 'guest' }],
] as const) {
  test(`after the session changed, the whole page is about the new one: ${what}`, async () => {
    const f = await openAs(first, then);
    try {
      const words = (one: Shown) => one.role === 'guest' ? GUEST_WORDS : MEMBER_WORDS;
      assert.match(await f.text(), words(first));
      await f.allow.click();
      await f.tab.getByText(`This connects Helper to North Pier as ${then.person}.`).waitFor();
      const text = await f.text();
      assert.match(text, words(then));
      assert.doesNotMatch(text, words(first));
      assert.match(text, new RegExp(`Signed in as ${then.person}`));
      assert.match(text, new RegExp(`acts as ${then.email}`));
      assert.doesNotMatch(text, /Harbor Lane/);
      if (then.email !== first.email) assert.doesNotMatch(text, /ada@example/);
      assert.equal(await f.changed.isVisible(), true, 'the message stays');
      assert.equal(await f.changed.evaluate((box: Element) => document.activeElement !== document.body && document.activeElement!.contains(box)), true, 'the keyboard goes on from it');
      await f.allow.click();
      await f.tab.getByRole('alert').filter({ hasText: 'stopped by the test' }).waitFor();
      assert.equal(await f.changed.count(), 0);
      const sent = f.seen.filter((call) => call.method === 'POST' && call.path === '/api/oauth/authorize').map((call) => [call.body.shown_workspace_id, call.body.shown_user_id]);
      assert.deepEqual(sent, [['Harbor Lane', first.person], ['North Pier', then.person]]);
    } finally {
      await f.close();
    }
  });
}

test('while the page loads again, and when that fails, nothing of the workspace before can be seen or pressed', async () => {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const f = await openAs(ADA, { ...ADA, workspace: 'North Pier' }, () => held.then(() => ({ status: 500, body: { error: 'Please try again later' } })));
  const nothingBefore = async () => {
    assert.equal(await f.changed.isVisible(), true);
    assert.equal(await f.allow.count(), 0);
    assert.doesNotMatch(await f.text(), /Harbor Lane|Ada|ada@example/);
  };
  try {
    await f.allow.click();
    await f.tab.getByText('Checking connector request').waitFor();
    await nothingBefore();
    release();
    await f.tab.getByRole('alert').filter({ hasText: 'Please try again later' }).waitFor();
    await nothingBefore();
    await f.tab.getByRole('button', { name: 'Back to Deft' }).waitFor();
  } finally {
    await f.close();
  }
});

test('a switch in another window takes the workspace before off the page at once', async () => {
  let release!: () => void;
  const held = new Promise<null>((done) => { release = () => done(null); });
  const next = { ...ADA, workspace: 'North Pier', role: 'guest' };
  const f = await openAs(ADA, next, () => held);
  try {
    f.switchTo(next);
    await f.tab.evaluate(({ access, refresh }: { access: string; refresh: string }) => {
      const oldValue = localStorage.getItem('deft-refresh-token');
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', refresh);
      window.dispatchEvent(new StorageEvent('storage', { key: 'deft-refresh-token', oldValue, newValue: refresh, storageArea: localStorage }));
    }, { access: token({ id: 'Ada', org_id: 'North Pier', sid: 'session-b', jti: 'b1' }), refresh: token({ id: 'Ada', org_id: 'North Pier', sid: 'session-b', jti: 'b2' }) });
    await f.tab.getByText('Checking connector request').waitFor();
    assert.equal(await f.allow.count(), 0);
    assert.doesNotMatch(await f.text(), /Harbor Lane/);
    release();
    await f.tab.getByText('This connects Helper to North Pier as Ada.').waitFor();
    assert.match(await f.text(), GUEST_WORDS);
  } finally {
    await f.close();
  }
});

test('a name keeps the words around it in order, whatever its script, marks or length', async () => {
  const names = { app: '\u202eעוזר\u2067 1!', workspace: 'سوق الميناء (2)', person: 'דנה 3.' };
  const f = await openAs({ ...ADA, ...names });
  try {
    const title = f.tab.getByRole('heading', { level: 1 });
    assert.equal(await title.textContent(), 'Connect Deft to עוזר 1!?');
    assert.doesNotMatch(await f.text(), /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    // Every place a name is written, and that the words of a line run from left to right between the names.
    const places = await f.tab.locator('main bdi').allTextContents();
    assert.deepEqual([...new Set(places)].sort(), ['עוזר 1!', names.workspace, names.person].sort());
    const whole = await f.text();
    for (const name of ['עוזר 1!', names.workspace, names.person]) assert.equal(places.filter((place: string) => place === name).length, whole.split(name).length - 1, name);
    const order = await f.tab.locator('#connect-target').evaluate((line: Element) => {
      const parts: Array<[string, number, number]> = [];
      const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const box = range.getClientRects()[0]!;
        parts.push([node.textContent!, box.top, box.left]);
      }
      return parts;
    });
    const sorted = [...order].sort((a, b) => Math.abs(a[1] - b[1]) > 8 ? a[1] - b[1] : a[2] - b[2]);
    assert.deepEqual(order.map(([text]: [string]) => text), sorted.map(([text]: [string]) => text));
  } finally {
    await f.close();
  }

  const long = await openAs({ ...ADA, app: 'A'.repeat(160), workspace: 'שוק'.repeat(60), person: 'Ada'.repeat(60) });
  try {
    for (const width of [390, 1440]) {
      await long.tab.setViewportSize({ width, height: 844 });
      assert.equal(await long.tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, String(width));
      const card = (await long.tab.locator('.deft-soft-card').boundingBox())!;
      for (const name of await long.tab.locator('main bdi').all()) {
        const box = (await name.boundingBox())!;
        assert.ok(box.x >= card.x && box.x + box.width <= card.x + card.width, String(width));
      }
    }
  } finally {
    await long.close();
  }

  const nameless = await openAs({ ...ADA, app: '\u202e\u2066' });
  try {
    assert.equal(await nameless.tab.getByRole('heading', { level: 1 }).textContent(), 'Connect Deft to this AI app?');
  } finally {
    await nameless.close();
  }
});

test('an app that asks to read nothing has a line that says so', async () => {
  const f = await openAs({ ...ADA, scopes: ['write:tasks'] });
  try {
    await f.tab.getByRole('group', { name: 'Can only read: 0' }).getByText('This app requested no read permissions.').waitFor();
  } finally {
    await f.close();
  }
});

test('a permission the page has no words for still has a box, and counts as an action', async () => {
  const f = await openAccess({ scopes: ['read:tasks'], available_scopes: ['read:tasks', 'admin:later'], mode: 'client-requested' });
  try {
    await f.readOnly.waitFor();
    await f.tick('admin:later');
    await f.tab.getByText('Workspace helper access').waitFor();
    await f.tab.getByRole('listitem').filter({ hasText: 'admin:later' }).waitFor();
  } finally {
    await f.close();
  }
});

test('asking Defty to write has a box and a line in plain words, and is sent like the others', async () => {
  const f = await openAccess({ scopes: ['ask:defty', 'offline_access'], available_scopes: ['ask:defty', 'offline_access'], mode: 'client-requested' });
  try {
    await f.box('ask:defty').waitFor({ state: 'attached' });
    await f.tab.getByText("It uses your workspace's AI provider and its key.").waitFor();
    await f.tab.getByRole('listitem').filter({ hasText: 'Ask Defty to write something from a text that it sends along' }).waitFor();
    await f.tab.getByRole('button', { name: 'Allow access' }).click();
    await f.tab.getByRole('alert').filter({ hasText: 'stopped by the test' }).waitFor();
    assert.deepEqual(f.seen.find((call) => call.method === 'POST' && call.path === '/api/oauth/authorize')?.body, { client_id: 'c1', scope: 'ask:defty offline_access' });
  } finally {
    await f.close();
  }
});

test('when the only permission an app asked for cannot be given, the page says why and offers only the way back', async () => {
  const why = 'Writing for connected apps is off in this workspace. An owner or admin can turn it on in Settings > AI configuration.';
  const f = await openAccess({ scopes: ['offline_access'], available_scopes: ['offline_access'], mode: 'client-requested', cannot_give: why });
  try {
    await f.tab.getByText(why, { exact: true }).waitFor();
    assert.equal(await f.tab.getByRole('heading', { name: 'Connect Deft to Helper?' }).count(), 1);
    assert.equal(await f.tab.getByRole('checkbox').count(), 0);
    assert.deepEqual(await f.tab.getByRole('button').allTextContents(), ['Cancel']);
    assert.equal(await f.tab.getByText(/No access chosen|connector|permissions? on/).count(), 0);
  } finally {
    await f.close();
  }
});

test('a refused request shows the title, the reason and a way back, and nothing about access', async () => {
  const f = await openAccess(null);
  try {
    await f.tab.getByRole('alert').filter({ hasText: 'Unknown client' }).waitFor();
    assert.equal(await f.tab.getByRole('heading', { name: 'Connect Deft to this AI app?' }).count(), 1);
    assert.equal(await f.tab.getByRole('button', { name: 'Back to Deft' }).count(), 1);
    assert.equal(await f.tab.getByText(/Knowledge access|read-only|connector acts/).count(), 0);
  } finally {
    await f.close();
  }
});

test('L-122: optional two-step setup can be cancelled before anything is saved', async () => {
  const settings = path.join(web, 'src/components/two-step-settings.tsx');
  const f = await open('http://127.0.0.1/settings/profile', await bundle(`import { TwoStepSettings } from ${JSON.stringify(settings)}`, 'TwoStepSettings'), (route) => {
    if (route === '/api/auth/two-step') return { body: { enabled: false, confirmed_at: null, recovery_codes_remaining: 0, required: false, can_disable: false } };
    if (route === '/api/auth/two-step/enrol/start') return { body: { secret: 'JBSWY3DPEHPK3PXP', otpauth_url: 'otpauth://totp/Deft:a@example.test' } };
    return null;
  });
  try {
    const setUp = f.tab.getByRole('button', { name: 'Set up two-step verification' });
    const cancel = f.tab.getByRole('button', { name: 'Cancel' });

    // Before the password.
    await setUp.click();
    await f.tab.getByLabel('Current password').waitFor();
    await cancel.click();
    await f.tab.getByText('Off. When it is on', { exact: false }).waitFor();

    // And with the QR code on screen, before the first code.
    await setUp.click();
    await f.tab.getByLabel('Current password').fill('a-password');
    await setUp.click();
    await f.tab.getByLabel('Code from the app').waitFor();
    await cancel.click();
    await f.tab.getByText('Off. When it is on', { exact: false }).waitFor();
    assert.equal(await f.tab.getByTestId('two-step-secret').count(), 0, 'the key is gone from the page');
    assert.ok(!f.seen.some((call) => call.path === '/api/auth/two-step/enrol/confirm'), 'nothing was turned on');
  } finally {
    await f.close();
  }
});

test('L-122: required setup has no Cancel', async () => {
  const settings = path.join(web, 'src/components/two-step-settings.tsx');
  const f = await open('http://127.0.0.1/settings/profile', await bundle(`import { TwoStepSettings } from ${JSON.stringify(settings)}`, 'TwoStepSettings'), (route) => (
    route === '/api/auth/two-step' ? { body: { enabled: false, confirmed_at: null, recovery_codes_remaining: 0, required: true, can_disable: false } } : null
  ));
  try {
    await f.tab.getByRole('button', { name: 'Set up two-step verification' }).click();
    await f.tab.getByLabel('Current password').waitFor();
    assert.equal(await f.tab.getByRole('button', { name: 'Cancel' }).count(), 0);
  } finally {
    await f.close();
  }
});

test('the access title stays where it is while the request is checked and after', async () => {
  let release!: () => void;
  const f = await openAccess({ scopes: DEFAULT_READ, available_scopes: SERVER }, new Promise<void>((done) => { release = done; }));
  try {
    const top = async (name: string) => (await f.tab.getByRole('heading', { name }).boundingBox())!.y;
    const before = await top('Connect Deft to this AI app?');
    release();
    await f.readOnly.waitFor();
    assert.equal(await top('Connect Deft to Helper?'), before);
  } finally {
    await f.close();
  }
});

test('an unknown address is violet before the page wakes up, also with another highlight saved', async () => {
  const markup = renderToStaticMarkup(createElement(NotFound));
  const context = await browser.newContext();
  try {
    const tab = await context.newPage();
    for (const [theme, violet] of [['light', 'rgb(95, 79, 209)'], ['dark', 'rgb(111, 96, 220)']] as const) {
      // As the first-paint script leaves it for a signed-in person, before anything has run.
      await tab.setContent(appHtml({ theme, css }).replace('<html ', '<html data-accent="moss" ').replace('<div id="root"></div>', markup));
      assert.equal(await tab.getByRole('link', { name: 'Go to Dashboard' }).evaluate((link: Element) => getComputedStyle(link).backgroundColor), violet, theme);
    }
  } finally {
    await context.close();
  }
});
