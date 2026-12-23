/**
 * Settings → Profile → Security, "Where you're signed in", in Chromium with the API answered by page.route.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const src = (relative: string) => JSON.stringify(path.join(web, 'src', relative));

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'const router = { push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }; export const usePathname = () => window.location.pathname; export const useRouter = () => router; export const useSearchParams = () => new URLSearchParams(window.location.search);',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const SESSION = `header.${Buffer.from(JSON.stringify({ id: 'user-a', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.signature`;

let browser: any;
let script = '';
before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${src('lib/auth-context.tsx')};
import { SignIns } from ${src('components/sign-ins.tsx')};
const Page = () => { const [moved, setMoved] = useState(false); return moved ? h('p', null, 'notification settings') : h(SignIns, { onOpenNotifications: () => setMoved(true) }); };
createRoot(document.getElementById('root')).render(h(AuthProvider, null, h(Page)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const later = (ms: number) => new Date(Date.now() + ms).toISOString();
const HERE = { id: 'a'.repeat(64), signed_in_at: '2026-12-20T09:15:00.000Z', expires_at: later(86400_000), current: true, workspace: null };
const OLD = { id: 'b'.repeat(64), signed_in_at: '2026-12-18T14:30:00.000Z', expires_at: later(86400_000), current: false, workspace: null };
const OTHER = { id: 'c'.repeat(64), signed_in_at: '2026-12-10T08:05:00.000Z', expires_at: later(86400_000), current: false, workspace: 'Harbor Bakery' };
type Reply = { status?: number; body: unknown };
/** `push`: this browser's notification subscription; `null` has none, 'broken' cannot be read. */
type Options = { rows: unknown[]; role?: string; answer?: (method: string, path: string) => Reply | null; push?: string | null; clock?: boolean };

async function open(t: { after(run: () => Promise<void>): void }, options: Options) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  if (options.clock) await tab.clock.install();
  const seen: Array<{ method: string; path: string; body: any }> = [];
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const target = new URL(request.url());
    const json = (reply: Reply) => route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body) });
    if (!target.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (target.pathname === '/api/auth/me') {
      return json({ body: { user: { id: 'user-a', name: 'Ada', email: 'ada@example.test', timezone: 'UTC', role: options.role ?? 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } } });
    }
    if (request.method() !== 'GET') seen.push({ method: request.method(), path: target.pathname, body: request.postDataJSON() });
    return json(options.answer?.(request.method(), target.pathname) ?? { body: request.method() === 'GET' ? { sign_ins: options.rows } : {} });
  });
  // Text, not a function: what compiles this file wraps functions in a helper the page does not have.
  await tab.addInitScript(`
    const session = ${JSON.stringify(SESSION)}, push = ${JSON.stringify(options.push ?? null)};
    localStorage.setItem('deft-access-token', session);
    localStorage.setItem('deft-refresh-token', session);
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      async getRegistration() {
        if (push === 'broken') throw new Error('no');
        return { pushManager: { getSubscription: async () => (push ? { endpoint: push } : null) } };
      },
      addEventListener() {},
    } });
    if (!('PushManager' in window)) window.PushManager = class {};
  `);
  await tab.goto('http://127.0.0.1/settings/profile');
  await tab.addScriptTag({ content: script });
  return { tab, seen };
}

test('each sign-in shows when, the current one says so and has no button, another workspace is named', async (t) => {
  const { tab, seen } = await open(t, { rows: [HERE, OLD, OTHER] });
  const rows = tab.getByRole('listitem');
  await rows.first().waitFor();
  assert.deepEqual(await rows.allInnerTexts().then((texts: string[]) => texts.map((text) => text.replace(/\s+/g, ' ').trim())), [
    'Dec 20, 9:15 AMThis browser', 'Dec 18, 2:30 PMSign out', 'Dec 10, 8:05 AMHarbor BakerySign out',
  ]);
  assert.equal(await rows.first().getByRole('button').count(), 0);
  assert.equal(await tab.getByRole('link', { name: 'Personal AI connections' }).getAttribute('href'), '/settings/mcp-access');
  assert.equal(await tab.getByRole('link', { name: 'Service API access' }).count(), 0, 'only for owners and admins');
  assert.deepEqual(seen, []);
  await tab.getByRole('button', { name: 'Availability & notifications' }).click();
  await tab.getByText('notification settings').waitFor();
});

test('signing out one asks once; Cancel does nothing, the button ends that one', async (t) => {
  const rows = [HERE, OLD, OTHER];
  const { tab, seen } = await open(t, { rows, role: 'admin', answer: (method) => { if (method === 'DELETE') rows.splice(1, 1); return null; } });
  const button = tab.getByRole('button', { name: 'Sign out: signed in Dec 18, 2:30 PM' });
  await button.click();
  const dialog = tab.getByRole('dialog', { name: 'Sign out there?' });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(seen.length, 0);
  await button.click();
  await dialog.getByRole('button', { name: 'Sign out' }).click();
  await tab.getByText('Signed out there.').waitFor();
  assert.deepEqual(seen.map((call) => [call.method, call.path]), [['DELETE', `/api/auth/sign-ins/${OLD.id}`]]);
  assert.equal(await tab.getByRole('listitem').count(), 2);
  assert.equal(await tab.evaluate(() => document.activeElement?.id), 'sign-ins-heading');
  assert.equal(await tab.getByRole('link', { name: 'Service API access' }).count(), 1);
});

test('everywhere else names this browser’s notifications, or leaves them out when it cannot tell', async (t) => {
  for (const [push, body, text] of [
    ['https://push.example.test/one', null, 'Notifications in the others stop'],
    [null, { this_browser_push: null }, 'Notifications in the others stop'],
    ['broken', {}, 'Notifications there go on until you remove'],
  ] as const) {
    let rows: unknown[] = [HERE, OLD];
    const f = await open(t, { get rows() { return rows; }, push, answer: (method) => { if (method === 'POST') rows = [HERE]; return null; } });
    await f.tab.getByRole('button', { name: 'Sign out everywhere else' }).click();
    const dialog = f.tab.getByRole('dialog', { name: 'Sign out everywhere else?' });
    await dialog.getByText(text, { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Sign out everywhere else' }).click();
    await f.tab.getByText('Signed out everywhere else.').waitFor();
    await f.tab.getByText('You’re not signed in anywhere else.').waitFor();
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0]!.path, '/api/auth/sign-ins/end-others');
    if (body === null) assert.match(f.seen[0]!.body.this_browser_push, /^[0-9a-f]{64}$/);
    else assert.deepEqual(f.seen[0]!.body, body);
    assert.equal(await f.tab.getByRole('button', { name: 'Sign out everywhere else' }).count(), 0);
  }
});

test('one that is already over just leaves the list; a refusal is said and keeps it', async (t) => {
  let rows: unknown[] = [HERE, OLD];
  const gone = await open(t, { get rows() { return rows; }, answer: (method) => {
    if (method !== 'DELETE') return null;
    rows = [HERE];
    return { status: 404, body: { error: 'Sign-in not found', code: 'NOT_FOUND' } };
  } });
  const end = async (tab: any) => {
    await tab.getByRole('button', { name: /^Sign out: / }).click();
    await tab.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
  };
  await end(gone.tab);
  await gone.tab.getByText('You’re not signed in anywhere else.').waitFor();
  assert.equal(await gone.tab.getByRole('alert').count(), 0);

  const limited = await open(t, { rows: [HERE, OLD], answer: (method) => (method === 'DELETE' ? { status: 429, body: { error: 'Too many requests. Try again in a minute.', code: 'RATE_LIMITED' } } : null) });
  await end(limited.tab);
  await limited.tab.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  assert.equal(await limited.tab.getByRole('listitem').count(), 2);
});

test('one that runs out while the page is open disappears', async (t) => {
  const { tab } = await open(t, { clock: true, rows: [HERE, { ...OLD, expires_at: later(60_000) }] });
  await tab.getByRole('listitem').nth(1).waitFor();
  await tab.clock.runFor(100_000);
  await tab.getByText('You’re not signed in anywhere else.').waitFor();
  assert.equal(await tab.getByRole('listitem').count(), 1);
});

test('a list that could not be loaded says so and can be tried again', async (t) => {
  let fail = true;
  const { tab } = await open(t, { rows: [HERE], answer: () => (fail ? { status: 500, body: { error: 'x', code: 'INTERNAL_ERROR' } } : null) });
  await tab.getByRole('alert').filter({ hasText: 'Could not load where you’re signed in.' }).waitFor();
  fail = false;
  await tab.getByRole('button', { name: 'Try again' }).click();
  await tab.getByRole('listitem').waitFor();
  assert.equal(await tab.getByRole('alert').count(), 0);
});
