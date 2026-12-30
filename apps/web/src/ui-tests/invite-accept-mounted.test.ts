/**
 * What an invited person reads when something goes wrong on the way in, in Chromium with the API answered by page.route.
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
  'next/navigation': 'const router = { push(to) { window.__went = to; }, replace() {}, refresh() {}, back() {}, prefetch() {} }; export const usePathname = () => window.location.pathname; export const useRouter = () => router;',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const SESSION = `header.${Buffer.from(JSON.stringify({ id: 'user-a', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.signature`;
const PREVIEW = { org_name: 'Harbor Bakery', org_slug: 'harbor', inviter_name: 'Mei', email: 'a@example.test', role: 'member', already_accepted: false, expires_at: null };
const JOINED = { user: { id: 'user-a' }, org_id: 'org', accessToken: SESSION, refreshToken: SESSION };

let browser: any;
let script = '';
before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${src('lib/auth-context.tsx')};
import { InviteAccept } from ${src('app/invite/invite-accept.tsx')};
createRoot(document.getElementById('root')).render(h(AuthProvider, null, h(InviteAccept, { token: 'invite-token' })));`,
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

/** An answer of the server; 'lost' is none at all, a text one that a proxy gives. */
type Reply = 'lost' | string | { status?: number; body: unknown };

/** The invitation page; each path gives its answers one after the other, the last one again and again. */
async function open(t: any, answers: Record<string, Reply[]>) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.route('**/*', (route: any) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== 'http://127.0.0.1') return route.abort();
    if (pathname === '/invite') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    const left = answers[pathname.replace('/api/invites/', '')];
    if (!left) return route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
    const reply = left.length > 1 ? left.shift()! : left[0]!;
    if (reply === 'lost') return route.abort();
    if (typeof reply === 'string') return route.fulfill({ status: 502, contentType: 'text/html', body: reply });
    return route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body) });
  });
  await page.goto('http://127.0.0.1/invite');
  await page.addScriptTag({ content: script });
  const join = async () => {
    await page.getByLabel('Choose a password').fill('a-long-password');
    await page.getByRole('button', { name: 'Join Harbor Bakery' }).click();
  };
  return { page, join };
}

test('a server that does not answer is not an invitation that is no good, and Try again reads it', async (t) => {
  for (const reply of ['lost', '<h1>Bad gateway</h1>', { status: 503, body: { error: 'Starting' } }] as Reply[]) {
    const { page } = await open(t, { preview: [reply, { body: PREVIEW }] });
    await page.getByRole('heading', { name: 'Your invite could not be checked' }).waitFor();
    assert.equal(await page.getByText('may have been revoked').count(), 0);
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.getByRole('heading', { name: 'Join Harbor Bakery' }).waitFor();
  }
  const { page } = await open(t, { preview: [{ status: 400, body: { error: 'invalid', code: 'INVITE_INVALID' } }] });
  await page.getByRole('heading', { name: 'Invite not valid' }).waitFor();
});

test('an answer that got lost: the next try says that the person has joined, and leads to the sign-in', async (t) => {
  const { page, join } = await open(t, { preview: [{ body: PREVIEW }], accept: ['lost', { status: 503, body: {} }, { status: 400, body: { error: 'already accepted', code: 'INVITE_ALREADY_ACCEPTED' } }] });
  for (let i = 0; i < 2; i += 1) {
    await join();
    await page.getByRole('alert').getByText('Deft could not be reached.').waitFor();
    assert.equal(await page.getByLabel('Choose a password').inputValue(), 'a-long-password');
  }
  await join();
  await page.getByRole('heading', { name: "You've already joined" }).waitFor();
  await page.getByRole('button', { name: 'Go to sign-in' }).click();
  assert.equal(await page.evaluate(() => (window as any).__went), '/login');
});

test('an invitation that was withdrawn or ran out meanwhile says so', async (t) => {
  for (const [body, says] of [[{ error: 'invalid', code: 'INVITE_REVOKED' }, 'This invite link is invalid or was revoked.'], [{ error: 'expired', code: 'INVITE_EXPIRED' }, 'This invite link has expired. Ask your admin for a new one.']] as const) {
    const { page, join } = await open(t, { preview: [{ body: PREVIEW }], accept: [{ status: 400, body }] });
    await join();
    await page.getByRole('alert').getByText(says, { exact: true }).waitFor();
  }
});

test('a browser that stores nothing: the person has joined, and reads what to allow', async (t) => {
  const { page, join } = await open(t, { preview: [{ body: PREVIEW }], accept: [{ body: JOINED }] });
  await page.getByRole('heading', { name: 'Join Harbor Bakery' }).waitFor();
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException('refused', 'QuotaExceededError'); }; });
  await join();
  await page.getByRole('heading', { name: "You've already joined" }).waitFor();
  await page.getByRole('alert').getByText('Your browser did not keep your sign-in. Allow cookies and site data for this address, then sign in.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => (window as any).__went), undefined);
});

test('a 503 PAUSED reply says Deft is read-only for now instead of unreachable', async (t) => {
  const pausedReply: Reply = { status: 503, body: { code: 'PAUSED', error: 'Deft is read-only for now.' } };
  {
    const { page } = await open(t, { preview: [pausedReply, { body: PREVIEW }] });
    await page.getByRole('heading', { name: 'Deft is read-only for now' }).waitFor();
    assert.equal(await page.getByText(/could not be reached/i).count(), 0);
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.getByRole('heading', { name: 'Join Harbor Bakery' }).waitFor();
  }
  {
    const { page, join } = await open(t, { preview: [{ body: PREVIEW }], accept: [pausedReply] });
    await join();
    await page.getByRole('alert').getByText('Nobody can join while Deft is read-only.').waitFor();
    assert.equal(await page.getByText(/could not be reached/i).count(), 0);
  }
});
