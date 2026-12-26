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
/** The API's own answer for a photo it does not have (apps/api/src/routes/avatars.ts). */
const MISSING: Answer = { status: 404, type: 'application/json', body: '{"error":"Photo not found","code":"NOT_FOUND"}' };
/** What the API sends with every answer about a photo, and with the photo itself. */
const headersOf = (type: string) => ({ 'Content-Type': type, 'Cache-Control': 'private, no-store', Vary: 'Origin', 'X-Content-Type-Options': 'nosniff',
  ...(type.startsWith('image/') ? { 'Content-Security-Policy': "default-src 'none'; sandbox" } : {}) });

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
window.signOut = () => flushSync(() => api.clearTokens());
window.signIn = () => api.setTokens('next-token', 'next-refresh');
// The copies not released yet, and what the avatars showed each time one was released.
window.copies = 0;
window.released = [];
const make = URL.createObjectURL, release = URL.revokeObjectURL;
URL.createObjectURL = (blob) => { window.copies += 1; return make.call(URL, blob); };
URL.revokeObjectURL = (url) => { flushSync(() => {}); window.copies -= 1; window.released.push(window.look()); release.call(URL, url); };
window.look = () => [...document.getElementById('root').children].map((one) => one.tagName === 'IMG' ? (one.src.startsWith('blob:') ? 'photo' : one.src) : one.textContent);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, alias: { '@': path.join(web, 'src') },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

async function open(answer: (path: string) => Answer | Promise<Answer>, clock = false) {
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  if (clock) await page.clock.install();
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
    return route.fulfill({ status, headers: headersOf(type), body });
  });
  await page.goto('http://127.0.0.1/');
  await page.addScriptTag({ content: js });
  const look = () => page.evaluate('look()') as Promise<string[]>;
  const until = async (expected: string[]) => {
    await page.waitForFunction((want: string) => JSON.stringify((window as any).look()) === want, JSON.stringify(expected))
      .catch(async () => assert.deepEqual(await look(), expected));
  };
  const draw = (values: string[]) => page.evaluate((v: string[]) => (window as any).draw(v), values);
  /** Until `count` photos have been asked for; then nothing more is, for a moment. */
  const untilAsked = async (count: number) => {
    const photos = () => asked.filter((one) => one.path.startsWith('/api/avatars/')).length;
    for (let i = 0; i < 400 && photos() < count; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(photos(), count);
  };
  return { page, asked, look, until, draw, untilAsked };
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
  const { page, asked, look, until } = await open((path) => path === gone ? MISSING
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

test('a failed read is tried again later, and so is a 404 that is not the API saying the photo is missing', async () => {
  for (const failure of [
    { status: 500, type: 'application/json', body: '{"error":"Failed to read photo","code":"INTERNAL_ERROR"}' },
    { status: 404, type: 'text/plain; charset=UTF-8', body: '404 Not Found' },
    { status: 404, type: 'application/json', body: '{"message":"no route"}' },
  ]) {
    let answer: Answer = failure;
    const { page, look, until, draw, untilAsked } = await open(() => answer, true);
    await draw([address('u1')]);
    await untilAsked(1);
    assert.deepEqual(await look(), ['N']);
    answer = { status: 200 };
    await page.clock.fastForward(29_000);
    await untilAsked(1);
    await page.clock.fastForward(2_000);
    await until(['photo']);
    await untilAsked(2);
    await page.close();
  }
});

test('when a session ends, the avatars on screen show initials before their copies are released, and ask again for the next one', async () => {
  const { page, look, until, draw, untilAsked } = await open(() => ({ status: 200 }), true);
  await draw([address('u1'), address('u2')]);
  await until(['photo', 'photo']);
  await page.evaluate(() => (window as any).signOut());
  assert.deepEqual(await page.evaluate(() => (window as any).released), [['N', 'N'], ['N', 'N']]);
  assert.equal(await page.evaluate(() => (window as any).copies), 0);
  assert.deepEqual(await look(), ['N', 'N']);
  // Nobody is signed in: nothing is asked.
  await page.clock.fastForward(31_000);
  await untilAsked(2);
  await page.evaluate(() => (window as any).signIn());
  await page.clock.fastForward(31_000);
  await until(['photo', 'photo']);
  await untilAsked(4);
  await page.close();
});

test('the photos still waiting when a session ends are not read', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { page, look, draw, untilAsked } = await open(async () => { await held; return { status: 200 }; });
  await draw(Array.from({ length: 8 }, (_, at) => address(`u${at}`)));
  await untilAsked(6);
  await page.evaluate(() => (window as any).signOut());
  release();
  await untilAsked(6);
  assert.deepEqual(await look(), Array(8).fill('N'), 'what was read for the old session is not shown');
  // Another avatar comes: its photo is read, and not the two left from before.
  await draw([...Array.from({ length: 8 }, (_, at) => address(`u${at}`)), address('other')]);
  await untilAsked(7);
  await draw([]);
  assert.equal(await page.evaluate(() => (window as any).copies), 1, 'nothing read for the old session is kept');
  await page.close();
});

test('a read under way for the old session neither shows nor holds up the photo in the new one', async () => {
  const release: (() => void)[] = [];
  const { page, asked, look, until, draw, untilAsked } = await open(async () => { await new Promise<void>((resolve) => { release.push(resolve); }); return { status: 200 }; });
  const all = Array.from({ length: 6 }, (_, at) => address(`u${at}`));
  await draw(all);
  await untilAsked(6);
  await draw([]);
  await page.evaluate(() => { const w = window as any; w.signOut(); w.signIn(); });
  await draw(all);
  await untilAsked(12);
  assert.deepEqual(asked.slice(6).map((one) => one.authorization), Array(6).fill('Bearer next-token'));
  for (const old of release.slice(0, 6)) old();
  await untilAsked(12);
  assert.deepEqual(await look(), Array(6).fill('N'));
  for (const next of release.slice(6)) next();
  await until(Array(6).fill('photo'));
  await page.close();
});

test('at most 200 photos are kept: the longest unused one goes, never one on screen', async () => {
  const { page, asked, until, draw, untilAsked } = await open(() => ({ status: 200 }), true);
  const copies = () => page.evaluate(() => (window as any).copies);
  const all = Array.from({ length: 203 }, (_, at) => address(`u${at}`));
  await draw(all);
  await until(Array(203).fill('photo'));
  await page.clock.runFor(1_000);
  assert.equal(await copies(), 203, 'photos on screen stay');
  // u0 leaves last, so the three that go are the ones after it.
  await draw([all[0]!]);
  await page.clock.runFor(1_000);
  assert.equal(await copies(), 200);
  assert.deepEqual(await page.evaluate(() => { const w = window as any; w.draw([]); return w.released.length; }), 3);
  await untilAsked(203);
  // Those three come back, and the next three go; u0 was used after them.
  await draw(all.slice(1, 4));
  await until(['photo', 'photo', 'photo']);
  await untilAsked(206);
  assert.deepEqual(asked.slice(203).map((one) => one.path).sort(), all.slice(1, 4).sort());
  await page.clock.runFor(1_000);
  assert.equal(await copies(), 200);
  await draw([all[0]!, all[7]!, all[202]!]);
  await until(['photo', 'photo', 'photo']);
  await untilAsked(206);
  await page.close();
});

test('at most 200 missing photos are remembered', async () => {
  const { page, asked, draw, untilAsked } = await open(() => MISSING);
  const all = Array.from({ length: 201 }, (_, at) => address(`u${at}`));
  await draw(all.slice(0, 1));
  await untilAsked(1);
  await draw(all.slice(1));
  await untilAsked(201);
  await draw([]);
  await draw([all[0]!, all[200]!]);
  await untilAsked(202);
  assert.equal(asked.at(-1)!.path, all[0]);
  await page.close();
});
