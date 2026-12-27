import assert from 'node:assert/strict';
import test, { after, before, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real sign-in page in Chromium, on a copy of Deft with no account yet, on one with a workspace, on one that does
// not say which it is, and in a browser that refuses storage.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const STUBS: Record<string, string> = {
  'next/navigation': "export const usePathname = () => '/login'; export const useParams = () => ({}); export const useSearchParams = () => new URLSearchParams(); const router = { push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }; export const useRouter = () => router;",
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
let browser: any;
let script = '';
before(async () => {
  const out = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
import { Providers } from '@/app/providers';
import LoginPage from '@/app/login/page';
createRoot(document.getElementById('root')).render(<Providers><LoginPage /></Providers>);`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  script = out.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Answer = { status?: number; body: string } | 'none' | Promise<{ body: string }>;
async function open(t: TestContext, answer: Answer, init?: string | (() => void)) {
  const tab = await browser.newPage();
  t.after(() => tab.close());
  tab.setDefaultTimeout(6000);
  if (init) await tab.addInitScript(init);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  let asked = 0;
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/login') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (url.pathname !== '/api/auth/has-workspace') return route.abort();
    asked += 1;
    if (answer === 'none') return route.abort();
    const { status = 200, body } = await answer as { status?: number; body: string };
    return route.fulfill({ status, contentType: 'application/json', body }).catch(() => {});
  });
  await tab.goto('http://127.0.0.1/login');
  await tab.addScriptTag({ content: script });
  return { tab, errors, asked: () => asked };
}
const signIn = (tab: any) => tab.getByRole('heading', { name: 'Sign in to your workspace' });
const create = (tab: any) => tab.getByRole('heading', { name: 'Create your workspace' });

test('a copy with no account starts with making the workspace', async (t) => {
  const { tab, errors } = await open(t, { body: '{"hasWorkspace":false,"open_signup":true}' });
  await create(tab).waitFor();
  assert.equal(await signIn(tab).count(), 0);
  const link = tab.getByRole('link', { name: 'Create workspace' });
  assert.equal(await link.getAttribute('href'), '/signup');
  assert.equal(await link.evaluate((el: Element) => el === document.activeElement), true, 'the keyboard is on the one thing to do');
  assert.deepEqual(errors, []);
});

test('the phone app keeps sign-in: nobody makes an account there', async (t) => {
  // Text, not a function: what compiles this file wraps functions in a helper the page does not have.
  const app = "window.deftApp = { version: 1, platform: 'ios', call: async () => ({}) };";
  const { tab, asked, errors } = await open(t, { body: '{"hasWorkspace":false,"open_signup":true}' }, app);
  await signIn(tab).waitFor();
  await tab.waitForTimeout(150);
  assert.equal(asked(), 1);
  assert.equal(await create(tab).count(), 0);
  assert.equal(await tab.getByRole('link', { name: /Sign up|Create workspace/ }).count(), 0);
  assert.deepEqual(errors, []);
});

test('any other answer keeps sign-in, also of a copy that is set up from its own link', async (t) => {
  for (const answer of [{ body: '{"hasWorkspace":false}' }, { body: '{"hasWorkspace":true,"open_signup":true}' }, { body: '{"hasWorkspace":true}' }, { status: 500, body: '{"hasWorkspace":false,"open_signup":true}' }, { body: '{}' }, { body: 'null' }, { body: 'not json' }, 'none'] as const) {
    const { tab, asked, errors } = await open(t, answer);
    await signIn(tab).waitFor();
    await tab.waitForTimeout(150);
    assert.equal(asked(), 1);
    assert.equal(await create(tab).count(), 0, JSON.stringify(answer));
    assert.equal(await tab.getByRole('link', { name: 'Sign up' }).count(), 1);
    assert.deepEqual(errors, []);
  }
});

test('an answer after something is typed, or after the wait, changes nothing', async (t) => {
  let answer!: (value: { body: string }) => void;
  const typed = await open(t, new Promise((resolve) => { answer = resolve; }));
  await typed.tab.getByLabel('Email address').fill('ada@example.test');
  answer({ body: '{"hasWorkspace":false,"open_signup":true}' });
  await typed.tab.waitForTimeout(150);
  assert.equal(await signIn(typed.tab).count(), 1);
  let late!: (value: { body: string }) => void;
  const waited = await open(t, new Promise((resolve) => { late = resolve; }));
  await waited.tab.waitForTimeout(3100);
  late({ body: '{"hasWorkspace":false,"open_signup":true}' });
  await waited.tab.waitForTimeout(150);
  assert.equal(await signIn(waited.tab).count(), 1);
});

test('a browser that refuses storage still shows sign-in', async (t) => {
  const { tab, errors } = await open(t, { body: '{"hasWorkspace":true}' }, () => {
    for (const name of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(window, name, { configurable: true, get() { throw new DOMException('Access is denied for this document.', 'SecurityError'); } });
    }
  });
  await signIn(tab).waitFor();
  await tab.waitForTimeout(150);
  assert.equal(await tab.getByRole('button', { name: 'Sign in' }).isEnabled(), true);
  assert.deepEqual(errors, []);
});
