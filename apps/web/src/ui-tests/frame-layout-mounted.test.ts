import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The frame (170) in a browser. The real app layout is mounted with the network, socket and sign-in replaced
// (test/mounted): where the page's panel sits, and that search, the bell and the Do Not Disturb sign are there once on
// every kind of page, with the menu open and folded, by mouse and by keyboard.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, onClick, ...rest }) { return createElement('a', { href, onClick: (e) => { onClick?.(e); e.preventDefault(); }, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { useSetPageContext } from '@/components/app-header-context';
import AppLayout from ${JSON.stringify(path.join(web, 'src/app/(app)/layout.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
function Page() {
  useSetPageContext(window.__deftTestContext ? createElement('span', null, window.__deftTestContext) : null, []);
  return createElement('div', { id: 'page', style: { height: '100%' } }, 'The page');
}
createRoot(document.getElementById('root')).render(createElement(SWRConfig, { value: { dedupingInterval: 0 } }, createElement(AppLayout, null, createElement(Page))));`;

const PEOPLE = [{ id: 'u-priya', name: 'Priya Shah', kind: 'human', avatar_url: null }, ...Array.from({ length: 14 }, (_, i) => ({ id: `u-${i}`, name: `Person ${String(i).padStart(2, '0')}`, kind: 'human', avatar_url: null }))];
const SPACES = [
  { id: 'space-a', name: 'general', type: 'public' },
  { id: 'space-b', name: 'design', type: 'private' },
  ...PEOPLE.slice(1).map((person) => ({ id: `dm-${person.id}`, name: person.name, type: 'dm', member_ids: ['u-priya', person.id] })),
].map((space) => ({ description: null, topic: null, is_default: false, is_archived: false, ...space }));
const SERVER = `(() => { const data = window.__deftTestData; return (method, bare) => {
  if (method !== 'GET') return { body: {} };
  if (bare === '/api/spaces') return { body: data.spaces };
  if (bare === '/api/members') return { body: data.people };
  if (bare === '/api/attention') return { body: { session_scope: 'mounted-session', items: [], counts: { needs_you: { count: 3, unseen: 3 }, updates: { count: 0, unseen: 0 } }, next_cursor: null } };
  if (bare === '/api/drives') return { body: { drives: [] } };
  if (bare === '/api/auth/onboarding') return { body: { completed: true } };
  if (bare === '/api/notifications') return { body: { notifications: [], unread_count: 0 } };
  if (bare === '/api/inbox') return { body: { items: [], unread_count: 0 } };
  if (bare === '/api/work-intents') return { body: { intents: [] } };
  if (bare.startsWith('/api/')) return { body: [] };
  return undefined; }; })()`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/layout.tsx', 'src/components']);
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Options = { at?: string; width?: number; height?: number; folded?: boolean; dnd?: boolean; context?: string; theme?: 'light' | 'dark'; touch?: boolean; scale?: number; from?: any };
async function open(t: any, { at = '/chat?space=space-a', width = 1280, height = 800, folded = false, dnd = false, context = '', theme = 'light', touch = false, scale = 1, from = browser }: Options = {}) {
  const session = await from.newContext({ viewport: { width, height }, hasTouch: touch, deviceScaleFactor: scale });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((data: any) => {
    const w = window as any;
    w.__deftTestData = data;
    w.__deftTestContext = data.context;
    w.__deftTestUser = data.dnd ? { status_text: 'Do Not Disturb' } : {};
    localStorage.setItem('deft-sidebar-collapsed', String(data.folded));
  }, { spaces: SPACES, people: PEOPLE, context, dnd, folded });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  await page.locator('#page').waitFor();
  return { page, errors };
}
const box = async (locator: any) => { const b = await locator.boundingBox(); assert.ok(b, 'it is on screen'); return b as { x: number; y: number; width: number; height: number }; };
const near = (actual: number, wanted: number, what: string) => assert.ok(Math.abs(actual - wanted) <= 1, `${what}: ${actual}, wanted ${wanted}`);
const searchOf = (page: any, name: string | RegExp = /^Search (messages|tasks|workspace)$/) => page.getByRole('button', { name });
const bellOf = (page: any) => page.getByRole('button', { name: /^Notifications/ });
const signOf = (page: any) => page.getByRole('img', { name: 'Do Not Disturb is on' });

for (const width of [1440, 1280, 1023, 390, 360]) test(`${width} px: the panel ${width >= 1024 ? 'is inset 10 px with an 18 px corner' : 'fills the screen'}`, async (t) => {
  const { page, errors } = await open(t, { width });
  const panel = page.locator('main');
  const at = await box(panel);
  const gap = width >= 1024 ? 10 : 0;
  near(at.x, width >= 768 ? 240 : 0, 'left');
  near(at.y, gap, 'top');
  near(at.x + at.width, width - gap, 'right');
  near(at.y + at.height, 800 - gap, 'bottom');
  const look = await panel.evaluate((el: Element) => { const s = getComputedStyle(el); return [Math.round(parseFloat(s.borderTopLeftRadius)), s.boxShadow !== 'none']; });
  assert.deepEqual(look, width >= 1024 ? [18, true] : [0, false]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll');
  assert.deepEqual(errors, []);
});

test('a page that scrolls on its own solid ground stays inside the panel corners, drawn without a graphics card on a sharp screen', async (t) => {
  const software = await chromium.launch({ headless: true, args: ['--disable-gpu', '--use-angle=swiftshader'], ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  t.after(() => software.close());
  for (const theme of ['light', 'dark'] as const) {
    const { page } = await open(t, { width: 1440, height: 900, scale: 2, from: software, theme });
    await page.evaluate(() => {
      const el = document.getElementById('page')!;
      el.style.cssText = 'height:100%;overflow:hidden auto;background:var(--bg-primary)';
      el.innerHTML = '<div style="height:2400px"></div>';
    });
    const at = await box(page.locator('main'));
    await page.waitForTimeout(300);
    const picture = (await page.screenshot()).toString('base64');
    // Just outside the curve of each corner: the ground, with at most a little of the panel's shadow.
    const points = [[at.x + 1, at.y + 1], [at.x + at.width - 2, at.y + 1], [at.x + 1, at.y + at.height - 2], [at.x + at.width - 2, at.y + at.height - 2], [4, 4]];
    const colours: number[][] = await page.evaluate(async ([data, spots]: [string, number[][]]) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      const paint = canvas.getContext('2d')!;
      paint.drawImage(image, 0, 0);
      return spots.map(([x, y]) => [...paint.getImageData(Math.round(x! * 2), Math.round(y! * 2), 1, 1).data].slice(0, 3));
    }, [picture, points] as [string, number[][]]);
    const ground = colours.pop()!;
    for (const [i, colour] of colours.entries()) assert.ok(colour.every((part, n) => Math.abs(part - ground[n]!) <= 12), `${theme}, corner ${i}: ${colour}, the ground is ${ground}`);
  }
});

test('on paper the panel has no inset, corner or shadow', async (t) => {
  const { page } = await open(t, { width: 1280 });
  await page.emulateMedia({ media: 'print' });
  assert.deepEqual(await page.locator('main').evaluate((el: Element) => { const s = getComputedStyle(el); return [s.marginTop, s.marginRight, s.borderTopLeftRadius, s.boxShadow]; }), ['0px', '0px', '0px', 'none']);
});

const PAGES: Array<[string, string]> = [['/chat?space=space-a', 'Search messages'], ['/tasks', 'Search tasks'], ['/inbox', 'Search workspace'], ['/settings/profile', 'Search workspace'], ['/drive', 'Search workspace']];
for (const width of [1440, 1023]) for (const folded of [false, true]) test(`${width} px, menu ${folded ? 'folded' : 'open'}: search, the bell and Do Not Disturb are in the menu once on every page`, async (t) => {
  for (const [at, name] of PAGES) {
    const { page, errors } = await open(t, { at, width, folded, dnd: true });
    const menu = page.locator('aside');
    for (const [what, locator] of [['search', searchOf(page)], ['the bell', bellOf(page)], ['the sign', signOf(page)]] as const) {
      assert.equal(await locator.count(), 1, `${at}: ${what} once`);
      const [inner, outer] = [await box(locator), await box(menu)];
      assert.ok(inner.x >= outer.x && inner.x + inner.width <= outer.x + outer.width, `${at}: ${what} is whole in the menu`);
    }
    const search = searchOf(page, name);
    assert.equal(await page.locator('main [data-app-bar]').isVisible(), false, 'no bar above the page');

    const palette = page.getByPlaceholder('Search anything...');
    await search.click();
    await palette.waitFor();
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'detached' });
    await search.focus();
    await page.keyboard.press('Enter');
    await palette.waitFor();
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'detached' });
    await page.keyboard.press('Control+k');
    await palette.waitFor();
    // Also once the keyboard has left the field.
    await page.keyboard.press('Tab');
    assert.equal(await palette.evaluate((el: Element) => el === document.activeElement), false);
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'detached' });
    assert.deepEqual(errors, [], at);
    await page.close();
  }
});

for (const [width, height, folded] of [[1440, 900, false], [1280, 720, true], [1023, 700, false], [768, 600, false]] as const) test(`${width} × ${height}, menu ${folded ? 'folded' : 'open'}: the bell's panel is whole on screen, beside the menu, and gives the focus back`, async (t) => {
  const { page } = await open(t, { width, height, folded });
  const bell = bellOf(page);
  const panel = page.getByRole('dialog', { name: 'Needs your attention' });
  await bell.focus();
  await page.keyboard.press('Enter');
  await panel.waitFor();
  const [at, menu] = [await box(panel), await box(page.locator('aside'))];
  assert.ok(at.x >= menu.x + menu.width, 'it opens over the page, not under the menu');
  assert.ok(at.y >= 0 && at.x + at.width <= width && at.y + at.height <= height, `whole: ${JSON.stringify(at)}`);
  assert.ok(await panel.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + 20, r.top + 20)); }), 'nothing lies over it');
  assert.ok(await panel.evaluate((el: Element) => el.contains(document.activeElement)), 'the keyboard is in it');
  for (let i = 0; i < 6; i += 1) { await page.keyboard.press('Tab'); assert.ok(await panel.evaluate((el: Element) => el.contains(document.activeElement)), 'Tab stays in it'); }
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  assert.ok(await bell.evaluate((el: Element) => el === document.activeElement), 'back on the bell');
  await bell.click();
  await panel.waitFor();
  await bell.click();
  await panel.waitFor({ state: 'detached' });
});

for (const width of [390, 360]) test(`${width} px: the bar stays, and the menu does not repeat it`, async (t) => {
  const { page, errors } = await open(t, { width, height: 844, dnd: true, touch: true });
  const bar = page.locator('main [data-app-bar]');
  for (const locator of [page.getByRole('button', { name: 'Open navigation' }), searchOf(page), bellOf(page), signOf(page)]) {
    assert.equal(await locator.count(), 1);
    const [inner, outer] = [await box(locator), await box(bar)];
    assert.ok(inner.y >= outer.y && inner.y + inner.height <= outer.y + outer.height && inner.x + inner.width <= width, 'in the bar');
  }
  for (const name of ['Open navigation', /^Search/, /^Notifications/]) {
    const target = await box(page.getByRole('button', { name }));
    assert.ok(target.width >= 44 && target.height >= 44, `${name} is a 44 px target`);
  }
  await bellOf(page).click();
  const sheet = await box(page.getByRole('dialog', { name: 'Needs your attention' }));
  near(sheet.x, 0, 'the sheet is as wide as the phone'); near(sheet.width, width, 'the sheet is as wide as the phone'); near(sheet.y + sheet.height, 844, 'at the bottom');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await drawer.waitFor();
  assert.equal(await searchOf(drawer).count(), 0);
  assert.equal(await drawer.getByRole('button', { name: /^Notifications/ }).count(), 0);
  // The last direct message scrolls clear of the person's row at the bottom.
  const last = drawer.getByRole('link', { name: /Person 13/ });
  await last.scrollIntoViewIfNeeded();
  const footer = await box(drawer.getByRole('button', { name: 'More options' }));
  const row = await box(last);
  assert.ok(row.y + row.height <= footer.y, `row ends at ${row.y + row.height}, the footer's buttons start at ${footer.y}`);
  assert.ok(await last.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + 60, r.top + r.height / 2)); }), 'nothing covers it');
  assert.deepEqual(errors, []);
});

test('a page that names itself gets one line at the top of the panel; other pages get none', async (t) => {
  const named = await open(t, { at: '/settings/apps', context: 'Settings · Apps' });
  const line = named.page.getByText('Settings · Apps', { exact: true });
  assert.equal(await line.count(), 1);
  const [at, panel] = [await box(line), await box(named.page.locator('main'))];
  assert.ok(at.y >= panel.y && at.y < panel.y + 48, 'at the top of the panel');
  assert.equal(await searchOf(named.page).count(), 1, 'search is still there once');
  const plain = await open(t, { at: '/settings/profile' });
  near((await box(plain.page.locator('#page'))).y, 10, 'the page starts at the top of the panel');
});

for (const [theme, raised] of [['light', 'rgb(255, 255, 255)'], ['dark', 'rgb(52, 49, 44)']] as const) test(`${theme}: the open place and the open space are raised rows, heavier, with a coloured icon`, async (t) => {
  const { page } = await open(t, { theme });
  const rows = page.locator('aside a[aria-current="page"]');
  await page.waitForFunction(() => document.querySelectorAll('aside a[aria-current="page"]').length === 2);
  for (const row of await rows.all()) {
    const look = await row.evaluate((el: Element) => { const s = getComputedStyle(el); return { background: s.backgroundColor, weight: s.fontWeight, shadow: s.boxShadow !== 'none', radius: s.borderTopLeftRadius, text: s.color, icon: getComputedStyle(el.querySelector('svg')!).color, height: el.getBoundingClientRect().height }; });
    assert.deepEqual({ ...look, text: undefined, icon: undefined }, { background: raised, weight: '600', shadow: true, radius: '10px', height: 32, text: undefined, icon: undefined });
    assert.notEqual(look.icon, look.text, 'the icon takes the highlight');
  }
  const rest = await page.locator('aside').getByRole('link', { name: 'Tasks', exact: true }).evaluate((el: Element) => getComputedStyle(el).backgroundColor);
  assert.equal(rest, 'rgba(0, 0, 0, 0)');
});

test('the menu folds and opens from its own button and from the keyboard', async (t) => {
  const { page } = await open(t, {});
  const menu = page.locator('aside');
  const wide = async (width: number) => page.waitForFunction((w: number) => Math.abs(document.querySelector('aside')!.getBoundingClientRect().width - w) < 1, width);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await wide(56);
  for (const name of ['Chat', 'Tasks', 'Knowledge', 'Calendar', 'Drive', 'Notifications', 'Settings']) assert.equal(await menu.getByRole('link', { name: new RegExp(`^${name}`) }).count(), 1, name);
  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await wide(240);
  await page.keyboard.press('Control+\\');
  await wide(56);
});

test('Do Not Disturb from the menu shows the sign and the words beside the name at once', async (t) => {
  const { page } = await open(t, {});
  assert.equal(await signOf(page).count(), 0);
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitem', { name: 'Do Not Disturb' }).click();
  await signOf(page).waitFor();
  await page.locator('aside').getByText('Do Not Disturb', { exact: true }).waitFor();
});
