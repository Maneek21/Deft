import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

// The pop-ups a person sees are reported to the server together (lib/shown-receipts.ts). The real app layout and API
// client in a browser; only the network, the socket and the Next.js pieces are replaced.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const SHOWN = '/api/notifications/shown';
const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, scroll, replace, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const ENTRY = `import { createRoot } from 'react-dom/client';
import { Providers } from '@/app/providers';
import AppLayout from '@/app/(app)/layout';
import '@/lib/socket';
createRoot(document.getElementById('root')).render(<Providers><AppLayout><p>Inside</p></AppLayout></Providers>);`;
const session = (sid: string, id = 'viewer') => `h.${Buffer.from(JSON.stringify({ id, org_id: 'org', sid })).toString('base64url')}.s`;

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
      b.onResolve({ filter: /^\.\/socket$/ }, () => ({ path: path.join(web, 'test/mounted/deft-socket.ts') }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

/** The signed-in app on a page. `reports` lists what the server is told, in order; `older` is a server without the shared address. */
async function open(t: any, { older = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const reports: Array<string | string[]> = [];
  await page.route('**/*', async (route: any) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
    if (pathname.startsWith('/api/notifications/') && pathname.endsWith('shown')) {
      const together = pathname === SHOWN;
      reports.push(together ? request.postDataJSON().ids : pathname);
      return route.fulfill({ status: together && older ? 404 : 204, body: '' });
    }
    const body = pathname === '/api/auth/me'
      ? { user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'Europe/Paris', role: 'owner' }, org: { id: 'org', name: 'Org', slug: 'org' } }
      : [];
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto(`${ORIGIN}/dashboard`);
  await page.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, session('one'));
  await page.addScriptTag({ content: js });
  await page.getByText('Inside').waitFor();
  const popUp = (...ids: string[]) => page.evaluate((all: string[]) => {
    for (const id of all) (window as any).__deftDeliver('notification:new', { id, user_id: 'viewer', type: 'task_assigned', title: `Task ${id}`, body: 'Fix the gate', link: '/tasks' });
  }, ids);
  const setVisible = (state: string) => page.evaluate((value: string) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (count: number) => { for (const end = Date.now() + 5000; reports.length < count;) { assert.ok(Date.now() < end, `${count} reports; got ${JSON.stringify(reports)}`); await wait(10); } };
  return { page, reports, popUp, setVisible, until, wait };
}

test('pop-ups that come together are reported once, within two seconds', async (t) => {
  const { page, reports, popUp, until, wait } = await open(t);
  const begin = Date.now();
  await popUp('n1', 'n2');
  await page.getByText('Task n2').first().waitFor();
  await wait(300);
  await popUp('n3', 'n1');
  assert.deepEqual(reports, []);
  await until(1);
  assert.ok(Date.now() - begin < 2000, `${Date.now() - begin} ms`);
  await popUp('n4');
  await until(2);
  assert.deepEqual(reports, [['n1', 'n2', 'n3'], ['n4']]);
});

test('a page that is hidden or closed reports at once; what pops up in a hidden or unfocused tab is not reported', async (t) => {
  const { page, reports, popUp, setVisible, until, wait } = await open(t);
  await popUp('n1');
  await setVisible('hidden');
  await wait(300);
  assert.deepEqual(reports, [['n1']]);
  await popUp('n2');
  await setVisible('visible');
  await popUp('n3');
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); });
  await wait(300);
  assert.deepEqual(reports, [['n1'], ['n3']]);
  await page.evaluate(() => { document.hasFocus = () => false; });
  await popUp('n4');
  // Coming back to the tab does not make it seen: that is decided when it pops up.
  await page.evaluate(() => { document.hasFocus = () => true; });
  await popUp('n5');
  await until(3);
  assert.deepEqual(reports[2], ['n5']);
});

test('what waits is forgotten when another person signs in', async (t) => {
  const { page, reports, popUp, wait } = await open(t);
  await popUp('n1');
  await page.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, session('two', 'other'));
  await wait(1500);
  assert.deepEqual(reports, []);
});

test('more than a hundred go in several reports', async (t) => {
  const { reports, popUp, until } = await open(t);
  await popUp(...Array.from({ length: 130 }, (_, i) => `n${i}`));
  await until(2);
  assert.deepEqual(reports.map((report) => report.length), [100, 30]);
});

test('a server without the shared address is told one by one', async (t) => {
  const { reports, popUp, until } = await open(t, { older: true });
  await popUp('n1', 'n2');
  await until(3);
  assert.deepEqual(reports[0], ['n1', 'n2']);
  assert.deepEqual(reports.slice(1).sort(), ['/api/notifications/n1/shown', '/api/notifications/n2/shown']);
});
