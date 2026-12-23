/**
 * CI only (a browser). An uploaded profile photo is read once from its short address and shown by every avatar on the
 * page; the initials stand until it is there and whenever it cannot be shown.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const address = (id: string) => `/api/avatars/${id}/${createHash('sha256').update(id).digest('hex')}`;
type Answer = { status: number; type?: string; body?: Buffer | string };

let browser: any;
let js = '';
before(async () => {
  const result = await build({
    stdin: { contents: `import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { api } from '@/lib/api';
import { PersonAvatar } from '@/components/person-avatar';
localStorage.setItem('deft-access-token', 'secret-token');
const root = createRoot(document.getElementById('root'));
window.draw = (values) => flushSync(() => root.render(values.map((value, at) => <PersonAvatar key={at + value} name="Nadia" avatarUrl={value} />)));
window.swap = (value) => flushSync(() => root.render(<PersonAvatar key="one" name="Nadia" avatarUrl={value} />));
window.list = () => api.get('/api/members');
window.signOut = () => api.clearTokens();
window.look = () => [...document.getElementById('root').children].map((one) => one.tagName === 'IMG' ? (one.src.startsWith('blob:') ? 'photo' : one.src) : one.textContent);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, alias: { '@': path.join(web, 'src') },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

async function open(answer: (path: string) => Answer | Promise<Answer>) {
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  // tsx wraps named functions in this helper, also the ones sent to the page.
  await page.addInitScript('globalThis.__name = (value) => value;');
  const asked: { path: string; url: string; authorization?: string; accept?: string }[] = [];
  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, body: '' });
    const headers = route.request().headers();
    asked.push({ path: url.pathname, url: url.href, authorization: headers.authorization, accept: headers.accept });
    const { status, type = 'image/png', body = PNG } = await answer(url.pathname);
    return route.fulfill({ status, contentType: type, body });
  });
  await page.goto('http://127.0.0.1/');
  await page.addScriptTag({ content: js });
  const look = () => page.evaluate('look()') as Promise<string[]>;
  const until = async (expected: string[]) => {
    await page.waitForFunction((want: string) => JSON.stringify((window as any).look()) === want, JSON.stringify(expected))
      .catch(async () => assert.deepEqual(await look(), expected));
  };
  return { page, asked, look, until };
}

test('a photo is read once for every avatar, signed in by header, and is there at once when an avatar comes back', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { page, asked, look, until } = await open(async () => { await held; return { status: 200 }; });
  const one = address('u1');
  await page.evaluate((values: string[]) => (window as any).draw(values), [one, one, one]);
  assert.deepEqual(await look(), ['N', 'N', 'N'], 'initials until the photo is there');
  release();
  await until(['photo', 'photo', 'photo']);
  assert.deepEqual(asked.map((one) => [one.path, one.authorization]), [[one, 'Bearer secret-token']]);
  assert.ok(!asked[0]!.url.includes('secret'), 'the sign-in is never in the address');
  // Scrolled away and back: the very first drawing has the photo.
  const back = await page.evaluate((value: string) => { const w = window as any; w.draw([]); w.draw([value, value]); return w.look(); }, one);
  assert.deepEqual(back, ['photo', 'photo']);
  assert.equal(asked.length, 1);
  await page.close();
});

test('a changed photo is read from its new address, a removed one leaves the initials', async () => {
  const { page, asked, until } = await open(() => ({ status: 200 }));
  for (const value of [address('a'), address('b')]) {
    await page.evaluate((v: string) => (window as any).swap(v), value);
    await until(['photo']);
  }
  assert.deepEqual(asked.map((one) => one.path), [address('a'), address('b')]);
  await page.evaluate(() => (window as any).swap(null));
  await until(['N']);
  await page.close();
});

test('initials stand for a photo that is gone, is not a picture or cannot be decoded', async () => {
  const gone = address('gone'), drawing = address('drawing'), broken = address('broken');
  const { page, asked, look, until } = await open((path) => path === gone ? { status: 404, type: 'application/json', body: '{}' }
    : path === drawing ? { status: 200, type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' } : { status: 200, body: 'no picture' });
  await page.evaluate((values: string[]) => (window as any).draw(values), [gone, drawing, broken, 'http://127.0.0.1/missing.png']);
  await page.waitForFunction(() => performance.getEntriesByType('resource').length >= 4);
  await until(['N', 'N', 'N', 'N']);
  // Drawn again, a photo the server does not have is not asked for again.
  await page.evaluate((v: string) => { const w = window as any; w.draw([]); w.draw([v]); }, gone);
  assert.deepEqual(await look(), ['N']);
  assert.equal(asked.filter((one) => one.path === gone).length, 1);
  await page.close();
});

test('stored photos, web addresses and presets are shown as they are; lists ask for short addresses', async () => {
  const { page, asked, look } = await open(() => ({ status: 200, type: 'application/json', body: '[]' }));
  const values = [`data:image/png;base64,${PNG.toString('base64')}`, 'http://127.0.0.1/a.png', 'http://127.0.0.1/avatars/avatar-08-elf.png'];
  const first = await page.evaluate((v: string[]) => { const w = window as any; w.draw(v); return w.look(); }, values);
  assert.deepEqual(first, values);
  assert.ok((await look()).length === 3);
  assert.equal(asked.length, 0);
  await page.evaluate(() => (window as any).list());
  assert.match(asked[0]!.accept ?? '', /avatars=address/);
  await page.close();
});

test('signing out drops the photos', async () => {
  const { page, asked, until } = await open(() => ({ status: 200 }));
  const one = address('u1');
  await page.evaluate((v: string) => (window as any).draw([v]), one);
  await until(['photo']);
  await page.evaluate((v: string) => { const w = window as any; w.draw([]); w.signOut(); w.draw([v]); }, one);
  await until(['photo']);
  assert.equal(asked.length, 2);
  await page.close();
});
