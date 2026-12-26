/**
 * Settings → Profile with an uploaded photo known by its short address: the
 * picture is shown, and saving sends the photo only when it was changed. In
 * Chromium with the API answered by page.route.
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

const ADDRESS = `/api/avatars/user-a/${'a'.repeat(64)}`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let browser: any;
let script = '';
before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${src('lib/auth-context.tsx')};
import Profile from ${src('app/(app)/settings/profile/page.tsx')};
createRoot(document.getElementById('root')).render(h(AuthProvider, null, h(Profile)));`,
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

test('an uploaded photo shows from its address, and saving sends it only when it was changed', async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  let avatar: string | null = ADDRESS;
  const saved: Array<Record<string, unknown>> = [];
  const asked: Array<string | undefined> = [];
  const person = () => ({ id: 'user-a', name: 'Ada', email: 'ada@example.test', timezone: 'UTC', role: 'member', avatar_url: avatar, show_read_receipts: true });
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const target = new URL(request.url());
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (!target.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (target.pathname === ADDRESS) {
      asked.push(request.headers().authorization);
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    }
    if (target.pathname !== '/api/auth/me') return json({ sign_ins: [] });
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON();
      saved.push(body);
      if ('avatar_url' in body) avatar = body.avatar_url;
      return json({ success: true, user: person() });
    }
    return json({ user: person(), org: { id: 'org', name: 'Org', slug: 'org' } });
  });
  await tab.addInitScript(`
    localStorage.setItem('deft-access-token', ${JSON.stringify(SESSION)});
    localStorage.setItem('deft-refresh-token', ${JSON.stringify(SESSION)});
  `);
  await tab.goto('http://127.0.0.1/settings/profile');
  await tab.addScriptTag({ content: script });

  const preview = tab.locator('aside img[data-avatar="person"]');
  await preview.waitFor();
  assert.match(await preview.getAttribute('src'), /^blob:/);
  assert.deepEqual(asked, [`Bearer ${SESSION}`], 'read once, with the sign-in');

  const save = async () => {
    const before = saved.length;
    await tab.getByRole('button', { name: /^Save/ }).click();
    await tab.getByText('Profile saved').waitFor();
    assert.equal(saved.length, before + 1);
    return saved[before]!;
  };
  await tab.getByLabel('Name', { exact: true }).fill('Ada L');
  const first = await save();
  assert.equal(first.name, 'Ada L');
  assert.equal('avatar_url' in first, false, 'the photo was not touched');

  await tab.getByRole('button', { name: 'Choose avatar option 3' }).click();
  assert.equal((await save()).avatar_url, '/avatars/avatar-03-elder-cyan.png');
  await tab.getByRole('button', { name: 'Remove avatar' }).click();
  assert.equal((await save()).avatar_url, null);
});
