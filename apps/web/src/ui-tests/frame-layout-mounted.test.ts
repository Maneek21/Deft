import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { bellItems, frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// The frame (170) in a browser. The real app layout is mounted with the network, socket and sign-in replaced
// (test/mounted): where the page's panel sits, and that search, the bell and the Do Not Disturb sign are there once on
// every page, with the menu open and folded, by mouse and by keyboard. What the frame does with a status, a failed save and
// its windows is in frame-behaviour.test.ts, which needs no browser.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/layout.tsx', 'src/components']);
  js = await frameScript();
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Options = { at?: string; width?: number; height?: number; folded?: boolean; dnd?: boolean; context?: string; theme?: 'light' | 'dark'; touch?: boolean; phone?: boolean; scale?: number; from?: any; notch?: number; data?: Record<string, unknown> };
/** `phone`: a touch screen also where it is wide (held sideways), so the touch sizes apply. */
async function open(t: any, { at = '/chat?space=space-a', width = 1280, height = 800, folded = false, dnd = false, context = '', theme = 'light', touch = false, phone = false, scale = 1, from = browser, notch = 0, data = {} }: Options = {}) {
  // Layout checks measure where sheets, menus and screens come to rest, so the page asks for reduced motion (motion 170).
  const session = await from.newContext({ reducedMotion: 'reduce', viewport: { width, height }, hasTouch: touch || phone, isMobile: phone, deviceScaleFactor: scale });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await start(page, { spaces: SPACES, people: PEOPLE, context, dnd, folded, ...data }, notch);
  return { page, errors };
}
/** `notch` is a made-up inset at the left, as of a phone held sideways. */
async function start(page: any, data: Record<string, unknown>, notch = 0) {
  await page.evaluate((data: any) => {
    const w = window as any;
    w.__deftTestData = data;
    w.__deftTestContext = data.context;
    w.__deftTestUser = { timezone: 'Europe/Paris', ...(data.dnd ? { status_text: 'Do Not Disturb' } : {}), ...data.user };
    localStorage.setItem('deft-sidebar-collapsed', String(data.folded));
  }, data);
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: notch ? js.replaceAll('env(safe-area-inset-left, 0px)', `${notch}px`) : js });
  await page.locator('#page').waitFor();
}
const box = async (locator: any) => { const b = await locator.boundingBox(); assert.ok(b, 'it is on screen'); return b as { x: number; y: number; width: number; height: number }; };
const near = (actual: number, wanted: number, what: string) => assert.ok(Math.abs(actual - wanted) <= 1, `${what}: ${actual}, wanted ${wanted}`);
const searchOf = (page: any, name: string | RegExp = /^Search (messages|tasks|workspace)$/) => page.getByRole('button', { name });
const bellOf = (page: any) => page.getByRole('button', { name: /^Notifications/ });
// Beside the words in the open menu the moon is decoration; where it stands alone it has a name.
const signOf = (page: any) => page.locator('[data-dnd-sign]:visible');
const listOf = (page: any) => page.getByRole('dialog', { name: 'Notifications' });
const apart = (a: { x: number; y: number; width: number; height: number }, b: typeof a) => a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
const inside = (inner: { x: number; y: number; width: number; height: number }, outer: typeof inner) => inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && inner.x + inner.width <= outer.x + outer.width + 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;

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
for (const width of [1440, 1023]) for (const folded of [false, true]) test(`${width} px, menu ${folded ? 'folded' : 'open'}: search opens by mouse, by Enter and by its shortcut on each kind of page`, async (t) => {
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

/** Every page this layout frames, from the files themselves; what stands in [brackets] is filled in. */
const ROUTES = (readdirSync(path.join(web, 'src/app/(app)'), { recursive: true }) as string[])
  .map((file) => file.replaceAll(path.sep, '/')).filter((file) => /(?:^|\/)page\.tsx$/.test(file))
  .map((file) => `/${file.replace(/\/?page\.tsx$/, '').replace(/\[[^\]]+\]/g, 'one')}`).sort();

for (const [width, folded] of [[1440, false], [1023, true]] as const) test(`${width} px, menu ${folded ? 'folded' : 'open'}: search, the bell and Do Not Disturb are in the menu once on every page`, async (t) => {
  assert.ok(ROUTES.length >= 60 && ['/chat', '/tasks', '/drive/one', '/d/one', '/settings/apps/one'].every((route) => ROUTES.includes(route)), `${ROUTES.length} pages`);
  const { page, errors } = await open(t, { width, folded, dnd: true });
  for (const [i, at] of ROUTES.entries()) {
    if (i > 0 || at !== '/chat') {
      await page.goto(`${ORIGIN}${at}`);
      await start(page, { spaces: SPACES, people: PEOPLE, dnd: true, folded });
    }
    const menu = await box(page.locator('aside'));
    for (const [what, locator] of [['search', searchOf(page)], ['the bell', bellOf(page)], ['the sign', signOf(page)]] as const) {
      assert.equal(await locator.count(), 1, `${at}: ${what} once`);
      assert.ok(inside(await box(locator), menu), `${at}: ${what} is whole in the menu`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: no sideways scroll`);
    assert.deepEqual(errors, [], at);
  }
});

const LONG = 'Quarterly planning for the whole northern region, with everyone who has ever asked to be in it';
test('long names and a full bell: every count stays whole in the menu, rows stay one line, and the list does not scroll sideways', async (t) => {
  const people = PEOPLE.map((person, i) => (i === 0 ? person : { ...person, name: `${person.name} ${LONG}` }));
  const spaces = SPACES.map((space: any) => ({ ...space, name: `${space.name} ${LONG}` }));
  const data = { people, spaces, unread: spaces.map((space: any) => ({ space_id: space.id, unread: 340 })), items: bellItems(12, LONG), unseen: 127, user: { name: `Priya Shah ${LONG}`, status_emoji: '🍕' } };
  for (const [width, folded] of [[1440, false], [1023, false], [1023, true], [360, false]] as const) {
    const { page, errors } = await open(t, { width, folded, touch: width < 768, dnd: true, data });
    if (width < 768) await page.getByRole('button', { name: 'Open navigation' }).click();
    const menu = page.locator('aside:visible, [role="dialog"][aria-label="Navigation"]:visible').first();
    await page.waitForFunction((wanted: number) => [...document.querySelectorAll('.deft-nav-row .deft-count')].filter((el) => el.getClientRects().length > 0).length >= wanted, folded ? 2 : 10);
    await page.waitForTimeout(300);
    const around = await box(menu);
    for (const count of await menu.locator('.deft-nav-row .deft-count:visible').all()) {
      const at = await box(count);
      assert.ok(at.x >= around.x && at.x + at.width <= around.x + around.width, `${width} px: the count ${await count.textContent()} is whole`);
    }
    if (!folded) {
      const picture = await box(menu.getByText('🍕', { exact: true }));
      const name = await box(menu.getByText(/^Priya Shah/));
      const settings = await box(menu.getByRole('link', { name: 'Settings', exact: true }));
      assert.ok(picture.width > 8 && picture.x >= name.x + name.width && picture.x + picture.width <= settings.x, `${width} px: the picture is whole beside a long name`);
    }
    if (!folded) for (const row of await menu.locator('.deft-nav-row:visible').all()) near((await box(row)).height, width < 768 ? 44 : 32, `${width} px: a row is one line`);
    if (width < 768) { await page.keyboard.press('Escape'); await page.getByRole('dialog', { name: 'Navigation' }).waitFor({ state: 'detached' }).catch(() => undefined); }
    await bellOf(page).click();
    const list = listOf(page);
    await list.locator('a[href^="/tasks"]').first().waitFor();
    assert.ok(inside(await box(list), { x: 0, y: 0, width, height: 800 }), `${width} px: the list is whole on screen`);
    assert.deepEqual(await list.evaluate((el: Element) => [el, ...el.querySelectorAll('div')].filter((part) => part.scrollWidth > part.clientWidth + 1 && ['auto', 'scroll'].includes(getComputedStyle(part).overflowX)).length), 0, `${width} px: nothing scrolls sideways in it`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} px: no sideways scroll`);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

for (const [width, folded] of [[1280, false], [1280, true], [390, false], [360, false]] as const) test(`${width} px${folded ? ', menu folded' : ''}: the count stands beside the bell, not on it`, async (t) => {
  for (const [unseen, words] of [[1, '1'], [27, '27'], [127, '99+']] as const) {
    const { page } = await open(t, { width, folded, touch: width < 768, dnd: true, data: { unseen } });
    const bell = bellOf(page);
    const count = bell.locator('.deft-count');
    await count.waitFor();
    assert.equal(await count.textContent(), words);
    const [glyph, number, button] = [await box(bell.locator('svg')), await box(count), await box(bell)];
    assert.ok(apart(glyph, number), `${words}: the glyph is whole`);
    assert.ok(inside(glyph, button) && inside(number, button), `${words}: both are in the button`);
    near(glyph.width, 16, 'the glyph keeps its size');
    const around = page.locator(width < 768 ? 'main [data-app-bar]' : 'aside');
    assert.ok(inside(button, await box(around)), 'the button is whole');
    for (const other of await around.locator('a:visible, button:visible').all()) {
      if (await other.evaluate((el: Element) => /^Notifications/.test(el.getAttribute('aria-label') ?? '') && el.tagName === 'BUTTON')) continue;
      assert.ok(apart(button, await box(other)), `${words}: it does not lie on ${await other.getAttribute('aria-label') ?? await other.textContent()}`);
    }
    await page.close();
  }
});

for (const [width, height] of [[844, 390], [800, 320]] as const) test(`${width} × ${height}: the menu's lists scroll as one, open and folded, and the last place can be reached`, async (t) => {
  for (const folded of [false, true]) {
    const { page } = await open(t, { width, height, folded, phone: true, data: { items: bellItems(6), unseen: 127 } });
    const lists = page.locator('.deft-menu-lists:visible');
    assert.equal(await lists.count(), 1);
    const aside = await box(page.locator('aside'));
    const top = [bellOf(page), page.getByRole('button', { name: folded ? 'Expand sidebar' : 'Collapse sidebar' }), searchOf(page)];
    await bellOf(page).locator('.deft-count').waitFor();
    for (const [i, part] of top.entries()) {
      const at = await box(part);
      assert.ok(at.width >= 43.9 && at.height >= 43.9 && inside(at, aside), `touch size, whole in the menu: ${JSON.stringify(at)}`);
      for (const other of top.slice(i + 1)) assert.ok(apart(at, await box(other)), 'none lies on another');
    }
    const last = folded ? lists.getByRole('link', { name: 'Settings' }) : lists.getByRole('link', { name: /Person 13/ });
    await last.waitFor();
    assert.ok((await box(last)).height >= 43.9, 'rows have the touch size');
    assert.ok((await box(lists)).height >= 100, `there is room to read: ${(await box(lists)).height}`);
    assert.deepEqual(await lists.evaluate((el: Element) => [...el.querySelectorAll('div')].filter((part) => part.scrollHeight > part.clientHeight + 1 && ['auto', 'scroll'].includes(getComputedStyle(part).overflowY)).length), 0, 'no second scroll inside');
    await last.scrollIntoViewIfNeeded();
    assert.ok(inside(await box(last), await box(lists)), 'the last one is whole');
    if (!folded) continue;
    await lists.evaluate((el: Element) => { el.scrollTop = 0; });
    await bellOf(page).click();
    const list = listOf(page);
    await list.locator('a[href^="/tasks"]').first().waitFor();
    assert.ok(inside(await box(list), { x: 0, y: 0, width, height }), 'the bell\'s list is whole on screen');
  }
});

for (const folded of [false, true]) test(`a phone with a notch held sideways, menu ${folded ? 'folded' : 'open'}: the notch takes nothing from the menu`, async (t) => {
  const { page } = await open(t, { width: 844, height: 390, folded, phone: true, notch: 59, data: { unseen: 127 } });
  await bellOf(page).locator('.deft-count').waitFor();
  const menu = await box(page.locator('aside'));
  near(menu.width, (folded ? 56 : 240) + 59, 'the width');
  const clear = { x: 59, y: 0, width: menu.width - 59, height: 390 };
  for (const part of [bellOf(page), searchOf(page), page.getByRole('button', { name: folded ? 'Expand sidebar' : 'Collapse sidebar' })]) {
    const at = await box(part);
    assert.ok(inside(at, clear), `whole beside the notch: ${JSON.stringify(at)}`);
  }
  near((await box(page.locator('main'))).x, menu.width, 'the page starts where the menu ends');
  await page.getByRole('button', { name: folded ? 'Expand sidebar' : 'Collapse sidebar' }).click();
  await page.waitForFunction((width: number) => Math.abs(document.querySelector('aside')!.getBoundingClientRect().width - width) < 1, (folded ? 240 : 56) + 59);
});

for (const width of [390, 360]) test(`${width} px: in search nothing is smaller than 11 px, and everything to press is 44 px`, async (t) => {
  const search = {
    people: [{ id: 'u-1', name: 'Person 01' }],
    modules: [{ id: 'm-1', title: 'A plan', module_name: 'Contacts', collection_name: 'People', url: '/modules/contacts' }],
  };
  const { page } = await open(t, { width, height: 844, touch: true, data: { search } });
  await searchOf(page).click();
  const field = page.getByPlaceholder('Search anything...');
  await field.waitFor();
  const measure = () => field.evaluate((el: Element) => {
    const all = [...el.closest('.fixed')!.querySelectorAll('*')].filter((part) => part.getClientRects().length > 0);
    return {
      text: Math.min(...all.filter((part) => [...part.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim())).map((part) => parseFloat(getComputedStyle(part).fontSize))),
      buttons: all.filter((part) => part.tagName === 'BUTTON').map((part) => ({ name: part.textContent!.trim(), width: Math.round(part.getBoundingClientRect().width), height: Math.round(part.getBoundingClientRect().height) })),
    };
  });
  // Its commands, then what it finds; the first button is always the one that closes it.
  for (const [typed, row, rows] of [['/', 'Toggle dark mode', 6], ['plan', 'A plan', 2]] as const) {
    await field.fill(typed);
    await page.getByRole('button', { name: row }).waitFor();
    const look: { text: number; buttons: Array<{ name: string; width: number; height: number }> } = await measure();
    assert.ok(look.text >= 11, `${typed}: the smallest text is ${look.text} px`);
    assert.ok(look.buttons.length > rows, `${typed}: ${look.buttons.length} buttons`);
    assert.deepEqual(look.buttons.filter((button) => button.width < 44 || button.height < 44), [], typed);
  }
});

for (const [width, height] of [[800, 320], [844, 390], [390, 600]] as const) test(`${width} × ${height}, touch: search fits under its top, and its last command can be reached and tapped`, async (t) => {
  const { page } = await open(t, { width, height, phone: true });
  await searchOf(page).click();
  const field = page.getByPlaceholder('Search anything...');
  const last = field.locator('xpath=ancestor::*[contains(@class, "fixed")][1]').locator('button').last();
  const screen = { x: 0, y: 0, width, height };
  for (const [typed, name] of [['/', 'Print / Save as PDF'], ['/o', 'Go to Calendar']] as const) {
    await field.fill(typed);
    await page.waitForFunction((wanted: string) => [...document.querySelectorAll('.fixed button')].at(-1)?.textContent === wanted, name);
    await last.evaluate((el: Element) => el.scrollIntoView({ block: 'nearest' }));
    assert.ok((await box(last)).height >= 43.9, 'touch size');
    assert.ok(inside(await box(last), screen), `${typed}: ${JSON.stringify(await box(last))}`);
    assert.ok(await last.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); }), `${typed}: nothing cuts it off`);
    assert.ok(inside(await box(field), screen), 'the field stays in sight');
  }
  await last.tap();
  await page.waitForFunction(() => location.pathname === '/calendar');
});

test('a phone turned sideways with the menu open: the menu beside the page takes over, and the bell answers to Tab, Escape and a press outside', async (t) => {
  const { page } = await open(t, { width: 390, height: 844, touch: true, data: { items: bellItems(3) } });
  await page.getByRole('button', { name: 'Open navigation' }).tap();
  await page.getByRole('dialog', { name: 'Navigation' }).waitFor();
  await page.setViewportSize({ width: 844, height: 390 });
  await page.getByRole('dialog', { name: 'Navigation' }).waitFor({ state: 'detached' });
  const list = listOf(page);
  await bellOf(page).click();
  await list.locator('a[href^="/tasks"]').first().waitFor();
  for (let i = 0; i < 4; i += 1) { await page.keyboard.press('Tab'); assert.ok(await list.evaluate((el: Element) => el.contains(document.activeElement)), 'Tab stays in it'); }
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'detached' });
  await bellOf(page).click();
  await list.waitFor();
  await page.mouse.click(820, 370);
  await list.waitFor({ state: 'detached' });
});

test('by mouse: Mark seen keeps the keyboard in the list, and a window opened from a card lies over it and can be used', async (t) => {
  const { page, errors } = await open(t, { data: { items: bellItems(3) } });
  await bellOf(page).click();
  const list = listOf(page);
  await list.getByRole('button', { name: 'Mark seen' }).first().focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  assert.ok(await list.evaluate((el: Element) => el.contains(document.activeElement)), 'still in the list');
  await list.getByRole('button', { name: 'Inspect pending App Run' }).first().click();
  const window = page.locator('[role="dialog"][aria-modal="true"]');
  await window.waitFor();
  await page.waitForTimeout(250);
  assert.ok(await window.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return [[0.5, 0.1], [0.1, 0.5], [0.5, 0.5], [0.9, 0.9]].every(([x, y]) => el.contains(document.elementFromPoint(r.left + r.width * x!, r.top + r.height * y!))); }), 'nothing lies over the window');
  await window.getByRole('button', { name: /^Close/ }).first().click();
  await window.waitFor({ state: 'detached' });
  assert.equal(await list.isVisible(), true, 'the list is still there');
  await page.keyboard.press('Control+k');
  await page.getByPlaceholder('Search anything...').waitFor();
  await list.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

for (const [width, height, folded] of [[1440, 900, false], [1280, 720, true], [1023, 700, false], [768, 600, false]] as const) test(`${width} × ${height}, menu ${folded ? 'folded' : 'open'}: the bell's panel is whole on screen, beside the menu, and gives the focus back`, async (t) => {
  const { page } = await open(t, { width, height, folded });
  const bell = bellOf(page);
  const panel = page.getByRole('dialog', { name: 'Notifications' });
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
  // Sheets and the drawer move as they open (motion 170): each is measured where it comes to rest.
  await page.getByRole('dialog', { name: 'Notifications' }).evaluate((el: Element) => Promise.all(el.getAnimations().map((run) => run.finished)));
  const sheet = await box(page.getByRole('dialog', { name: 'Notifications' }));
  near(sheet.x, 0, 'the sheet is as wide as the phone'); near(sheet.width, width, 'the sheet is as wide as the phone'); near(sheet.y + sheet.height, 844, 'at the bottom');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await drawer.waitFor();
  await drawer.evaluate((el: Element) => Promise.all(el.getAnimations().map((run) => run.finished)));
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

test('on a phone the open menu lies over the note at the bottom, so the person\'s own row can be touched, and the note is back when the menu closes', async (t) => {
  const { page } = await open(t, { width: 390, height: 844, touch: true, data: { aiNote: true, user: { role: 'owner' } } });
  const note = page.locator('#deft-bottom-notices [role="status"]').filter({ hasText: 'AI features are off' });
  await note.waitFor();
  // Whether the note is what a finger would reach at its left end (over the menu) and at its right end (over the dimmed page).
  const reached = () => note.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return [r.left + 20, r.right - 6].map((x) => el.contains(document.elementFromPoint(x, r.top + r.height / 2))); });
  assert.deepEqual(await reached(), [true, true]);
  await page.getByRole('button', { name: 'Open navigation' }).tap();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await drawer.waitFor();
  await page.waitForTimeout(350);
  assert.deepEqual(await reached(), [false, false]);
  const more = drawer.getByRole('button', { name: 'More options' });
  assert.equal(apart(await box(more), await box(note)), false, "the note stands where the person's row is");
  for (const part of [more, drawer.getByRole('link', { name: 'Settings', exact: true }), drawer.getByRole('button', { name: /^Priya Shah/ })]) {
    assert.ok(await part.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); }), 'nothing covers it');
  }
  await more.tap();
  await page.getByRole('menuitem', { name: 'Log out' }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('menuitem', { name: 'Log out' }).waitFor({ state: 'detached' });
  await drawer.getByRole('button', { name: 'Close navigation' }).tap();
  await page.waitForTimeout(350);
  assert.deepEqual(await reached(), [true, true]);
});

test('on a phone the menu closes when Settings is chosen from the person\'s own menu', async (t) => {
  const { page } = await open(t, { width: 390, height: 844, touch: true });
  await page.getByRole('button', { name: 'Open navigation' }).tap();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await drawer.getByRole('button', { name: 'More options' }).tap();
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).tap();
  await drawer.waitFor({ state: 'detached' });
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

for (const [theme, raised] of [['light', 'rgb(255, 255, 255)'], ['dark', 'rgb(42, 39, 35)']] as const) test(`${theme}: the open place and the open space are raised rows, heavier, with a coloured icon`, async (t) => {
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

test('the Drive part of the menu shows on every Drive page, for a document and for a file', async (t) => {
  for (const at of ['/drive', '/drive/one', '/d/one', '/f/one']) {
    const { page } = await open(t, { at });
    await page.locator('aside').getByRole('navigation', { name: 'Quick access' }).waitFor();
    await page.close();
  }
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

test('the remembered task boards are dropped when the role changes, when the server cuts the connection and when a space is lost', async (t) => {
  const { page, errors } = await open(t);
  const keep = () => page.evaluate(() => { (window as any).__deftBoards.keepBoard('mounted-session', 'p1', [{ id: 't1' }]); });
  const kept = () => page.evaluate(() => (window as any).__deftBoards.keptBoard('mounted-session', 'p1') !== null);
  const say = (event: string, payload: unknown) => page.evaluate(([name, body]: any[]) => { (window as any).__deftDeliver(name, body); }, [event, payload]);
  const changes: Array<[string, boolean, () => Promise<unknown>]> = [
    ['a new name', true, () => page.evaluate(() => (window as any).__deftChangeUser({ name: 'Priya S' }))],
    ['a lost network', true, () => say('disconnect', 'transport close')],
    ['a room archived for everybody', true, () => say('space:deleted', { id: 'space-b' })],
    ['a member made guest', false, () => page.evaluate(() => (window as any).__deftChangeUser({ role: 'guest' }))],
    ['a connection cut by the server', false, () => say('disconnect', 'io server disconnect')],
    ['a space lost', false, () => say('space:access_lost', { space_id: 'space-b' })],
  ];
  for (const [what, stays, change] of changes) {
    await keep();
    await change();
    await page.waitForTimeout(100);
    assert.equal(await kept(), stays, what);
  }
  assert.deepEqual(errors, []);
});

test('the number of tasks beside a project follows tasks that are made and deleted, with one read for many', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1' });
  // The projects are read again from here on, with the number the test gives.
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__made = 0;
    w.__deftApiOverride = (method: string, bare: string, full: string) => bare === '/api/projects'
      ? { body: [{ id: 'p1', name: 'Book fair', prefix: 'FAIR', color: null, total_tasks: w.__made, done_tasks: 0, can_post_update: false, newest_update: null }] } : before(method, bare, full);
    w.__deftDeliver('task:deleted', { id: 'x' });
  });
  const row = page.getByRole('button', { name: /Book fair/ }).first();
  await row.getByText('0', { exact: true }).waitFor();
  const reads = () => page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.path === '/api/projects').length);
  const asked = await reads();
  await page.evaluate(() => {
    const w = window as any;
    w.__made = 80;
    for (let n = 0; n < 80; n += 1) w.__deftDeliver('task:created', { id: `t${n}`, project_id: 'p1' });
  });
  await row.getByText('80', { exact: true }).waitFor();
  assert.equal(await reads(), asked + 1);
});

test('the numbers beside the projects are read again only for a project in the list, and once when a tab in the background is shown', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1' });
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__made = 5;
    w.__deftApiOverride = (method: string, bare: string, full: string) => bare === '/api/projects'
      ? { body: [{ id: 'p1', name: 'Book fair', prefix: 'FAIR', color: null, total_tasks: w.__made, done_tasks: 0, can_post_update: false, newest_update: null }] } : before(method, bare, full);
    w.__deftDeliver('task:deleted', { id: 'x' });
  });
  const row = page.getByRole('button', { name: /Book fair/ }).first();
  await row.getByText('5', { exact: true }).waitFor();
  const reads = () => page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.path === '/api/projects').length);
  const deliver = (task: object) => page.evaluate((one: object) => (window as any).__deftDeliver('task:created', one), task);
  const show = (shown: boolean) => page.evaluate((on: boolean) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: !on });
    document.dispatchEvent(new Event('visibilitychange'));
  }, shown);
  const asked = await reads();
  await deliver({ id: 't1', project_id: 'not-listed' });
  await page.waitForTimeout(1300);
  assert.equal(await reads(), asked, 'a project that is not in the list');

  await page.evaluate(() => { (window as any).__made = 9; });
  await show(false);
  for (const id of ['t2', 't3']) {
    await deliver({ id, project_id: 'p1' });
    await page.waitForTimeout(1300);
  }
  assert.equal(await reads(), asked, 'nobody looks at it');
  await show(true);
  await row.getByText('9', { exact: true }).waitFor();
  await show(false);
  await show(true);
  await page.waitForTimeout(1300);
  assert.equal(await reads(), asked + 1);
});
