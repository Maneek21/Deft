import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

// The in-app notification pop-ups (169), mounted in Chromium with the real component, the real stack functions and
// the real stylesheets, inside the shell's bottom notice column as the (app) layout renders them
// (test/mounted/notification-toasts-harness.tsx). Timers run on Playwright's clock, so waiting is instant.
//
// What it holds them to:
// - a polite live region named "Notifications" is on the page before anything arrives, so arrivals are announced;
// - at most three cards, newest first; more collapse into "+N more", which opens the Inbox;
// - a click opens the card's own link; the dismiss button closes it; a card fades on its own after 6 s, but not while
//   the pointer is over it or keyboard focus is in it;
// - at a desktop width and three phone widths, light and dark: the cards sit in the viewport, 360px wide on a computer
//   and the width less 16px a side on a phone, their buttons at least 24px, the text a readable colour on the card,
//   and nothing overflows sideways;
// - below 640 px (a phone): one card at a time; two or more arrivals are one "N new messages" card that opens the
//   Inbox, and closing it closes them all. This page has no conversation open, so the card stands in the bottom
//   column, as on a computer; in an open conversation it stands under the conversation's header, at every width
//   (src/ui-tests/bottom-dock-mounted.test.ts).

/** Files whose class names Tailwind must see, relative to src/app/globals.css. */
const SOURCES = [
  '../components/notification-toasts.tsx',
  '../components/bottom-notices.tsx',
  '../../test/mounted/notification-toasts-harness.tsx',
].filter((file) => existsSync(path.join(web, 'src/app', file)));

async function assets() {
  const result = await build({
    entryPoints: [path.join(web, 'test/mounted/notification-toasts-harness.tsx')],
    bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: { '@': path.join(web, 'src') },
  });
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);\n${SOURCES.map((file) => `@source "${file}";`).join('\n')}`);
  const css = await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') });
  const js = result.outputFiles.find((file) => file.path.endsWith('.js')).text;
  const extra = result.outputFiles.find((file) => file.path.endsWith('.css'));
  return { js, css: `${css.css}\n${extra ? extra.text : ''}` };
}

const notice = (index) => ({
  id: `n${index}`, user_id: 'user-lee', type: 'mention', title: `Ana Example mentioned you in #yard (${index})`,
  body: `Crate ${index} is at the gate, and the long version of this line goes on well past one line on a phone so it wraps`,
  link: `/chat?space=room-yard&message=m${index}`, metadata: { message_id: `m${index}`, space_id: 'room-yard' },
});

async function open(browser, { width, height, theme, reducedMotion = 'no-preference' }) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // A fixed, paused clock: cards fade only when the test moves time on (runFor), however slow the runner is.
  await page.clock.install({ time: new Date('2026-12-01T09:00:00Z') });
  await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
    `<!doctype html><html class="${theme}"><body style="margin:0"><div id="root"></div></body></html>` }));
  await page.goto('http://127.0.0.1/inbox');
  const { js, css } = await assetsOnce();
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });
  await page.waitForFunction(() => typeof window.__toast === 'function');
  await page.clock.pauseAt(new Date('2026-12-01T09:05:00Z'));
  return { page, errors };
}

let built;
const assetsOnce = () => (built ??= assets());
const cards = (page) => page.locator('[data-notification-toast]');
/**
 * Moves the paused clock on in small steps until no card is left (at most `ms`). A card's time running out starts
 * its fade timer only once React has re-rendered, after the step that ran out its time, so one big step is not
 * enough on a paused clock.
 */
async function runUntilGone(page, ms) {
  for (let spent = 0; spent < ms && await cards(page).count() > 0; spent += 250) await page.clock.runFor(250);
  return cards(page).count();
}
const launch = () => chromium.launch({ headless: true,
  ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

test('pop-ups: a polite live region, three cards at most with "+N more", click opens, dismiss closes, fade pauses on hover and focus', async () => {
  const browser = await launch();
  try {
    const { page, errors } = await open(browser, { width: 1440, height: 960, theme: 'light' });
    const region = page.getByRole('region', { name: 'Notifications' });
    await region.waitFor({ state: 'attached' });
    assert.equal(await region.getAttribute('aria-live'), 'polite', 'announced politely');
    assert.equal(await cards(page).count(), 0, 'empty until something arrives');

    for (const index of [1, 2, 3, 4, 5]) await page.evaluate((value) => window.__toast(value), notice(index));
    assert.equal(await cards(page).count(), 3, 'three on screen');
    const titles = await cards(page).evaluateAll((nodes) => nodes.map((node) => node.querySelector('[data-toast-title]').textContent));
    assert.deepEqual(titles, [5, 4, 3].map((index) => `Ana Example mentioned you in #yard (${index})`), 'newest first');
    const more = page.getByRole('button', { name: '+2 more' });
    assert.equal(await more.count(), 1, 'the other two collapse into "+2 more"');
    assert.match(await region.textContent(), /Ana Example mentioned you in #yard \(5\)/, 'the newest is in the live region');

    await page.getByRole('button', { name: /mentioned you in #yard \(4\)/ }).click();
    assert.deepEqual(await page.evaluate(() => window.__opened), ['/chat?space=room-yard&message=m4'], 'a click opens its own link');
    assert.equal(await cards(page).count(), 2);

    await cards(page).first().getByRole('button', { name: 'Dismiss notification' }).click();
    assert.equal(await cards(page).count(), 1, 'dismissed');

    await page.getByRole('button', { name: '+2 more' }).click();
    assert.equal(await page.evaluate(() => window.__more), 1, '"+N more" opens the Inbox');
    assert.equal(await cards(page).count(), 0);

    // The pointer is where "+2 more" was, which is where the next card appears: move it away, or the card would
    // count as hovered.
    await page.mouse.move(5, 5);
    await page.evaluate((value) => window.__toast(value), notice(6));
    await cards(page).first().waitFor();
    await page.clock.runFor(5000);
    assert.equal(await cards(page).count(), 1, 'still there at 5 s');
    assert.equal(await runUntilGone(page, 1500), 0, 'gone on its own after 6 s');

    await page.evaluate((value) => window.__toast(value), notice(7));
    await cards(page).first().waitFor();
    await cards(page).first().hover();
    await page.clock.runFor(10_000);
    assert.equal(await cards(page).count(), 1, 'kept while the pointer is over it');
    await page.mouse.move(5, 5);
    await page.clock.runFor(5000);
    assert.equal(await cards(page).count(), 1, 'its time starts again once the pointer leaves');
    assert.equal(await runUntilGone(page, 2000), 0, 'then it fades');

    await page.evaluate((value) => window.__toast(value), notice(8));
    await cards(page).first().waitFor();
    await cards(page).first().getByRole('button', { name: 'Dismiss notification' }).focus();
    await page.clock.runFor(10_000);
    assert.equal(await cards(page).count(), 1, 'kept while keyboard focus is in it');
    await page.evaluate(() => document.activeElement.blur());
    await page.clock.runFor(5000);
    assert.equal(await cards(page).count(), 1, 'its time starts again once focus leaves');
    assert.equal(await runUntilGone(page, 2000), 0, 'then it fades');

    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await browser.close();
  }
});

// Motion (170): a card whose time is up fades for 200 ms on the leave easing, and nothing on it can be reached while it
// does; under reduced motion it goes at once, with no fade. The pause while focused, before it starts to leave, stays.
test('pop-ups: a leaving card is inert at once, and under reduced motion it goes at once', async () => {
  const browser = await launch();
  try {
    const { page, errors } = await open(browser, { width: 1440, height: 960, theme: 'light' });
    await page.mouse.move(5, 5);
    await page.evaluate((value) => window.__toast(value), notice(1));
    const card = cards(page).first();
    await card.waitFor();
    assert.deepEqual(await card.evaluate((el) => [getComputedStyle(el).transitionProperty, getComputedStyle(el).transitionDuration]), ['opacity', '0.2s']);
    for (let spent = 0; spent < 7000 && await card.getAttribute('inert') === null; spent += 250) await page.clock.runFor(250);
    assert.notEqual(await card.getAttribute('inert'), null, 'inert as soon as it starts to leave');
    assert.equal(await cards(page).count(), 1, 'still fading');
    await page.evaluate(() => document.body.focus());
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-notification-toast]'))), false, 'Tab does not reach its buttons');
    assert.equal(await runUntilGone(page, 500), 0, 'then it goes');
    assert.deepEqual(errors, []);
    await page.close();

    const calm = await open(browser, { width: 1440, height: 960, theme: 'light', reducedMotion: 'reduce' });
    await calm.page.mouse.move(5, 5);
    await calm.page.evaluate((value) => window.__toast(value), notice(2));
    const still = cards(calm.page).first();
    await still.waitFor();
    assert.equal(await still.evaluate((el) => getComputedStyle(el).transitionDuration), '0s', 'no fade under reduced motion');
    // One read that never waits: the card can go between two separate reads.
    const shown = () => calm.page.evaluate(() => {
      const card = document.querySelector('[data-notification-toast]');
      return Boolean(card) && !card.hasAttribute('inert');
    });
    for (let spent = 0; spent < 7000 && await shown(); spent += 250) await calm.page.clock.runFor(250);
    // The clock stands still now: a card that waited for its 200 ms fade would stay.
    await still.waitFor({ state: 'detached' });
    assert.deepEqual(calm.errors, []);
    await calm.page.close();
  } finally {
    await browser.close();
  }
});

test('pop-ups: markup in a notification shows as literal text, never as markup', async () => {
  // The pop-up's text is only ever React text: no HTML is written into the page on its way.
  for (const file of ['src/components/notification-toasts.tsx', 'src/lib/notification-toast.ts', 'src/lib/strip-html.ts']) {
    const source = await readFile(path.join(web, file), 'utf8');
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|DOMParser|createContextualFragment/, `${file} writes no HTML`);
  }
  const browser = await launch();
  try {
    const { page, errors } = await open(browser, { width: 1440, height: 960, theme: 'light' });
    let dialogs = 0;
    page.on('dialog', (dialog) => { dialogs += 1; void dialog.dismiss(); });
    // A notification's body is stored as HTML: what the person typed as markup is stored escaped, and a stored tag
    // is formatting. The title is plain text.
    await page.evaluate((value) => window.__toast(value), {
      ...notice(1), title: 'Ana <b>Example</b> & co mentioned you',
      body: '<p>&lt;img src=x onerror="window.__xss=1;alert(1)"&gt; and &lt;b&gt;bold&lt;/b&gt; &amp; more</p><img src=x onerror="window.__xss=2">',
    });
    const card = cards(page).first();
    await card.waitFor();
    assert.equal(await card.locator('[data-toast-title]').textContent(), 'Ana <b>Example</b> & co mentioned you', 'the title as typed');
    assert.match(await card.textContent(), /<img src=x onerror="window\.__xss=1;alert\(1\)"> and <b>bold<\/b> & more/, 'the typed markup reads as text');
    // The title and the text are each one run of text with no element inside (the dismiss button's × is an icon).
    const runs = await card.evaluate((node) => {
      const title = node.querySelector('[data-toast-title]');
      return [title.childElementCount, title.nextElementSibling.childElementCount, title.nextElementSibling.textContent];
    });
    assert.deepEqual(runs.slice(0, 2), [0, 0], 'the title and the text hold no element');
    assert.match(runs[2], /^<img src=x/, 'the text run is the body');
    assert.equal(await card.locator('img, b, i, script, iframe').count(), 0, 'and the markup makes no element anywhere in the card');
    await page.clock.runFor(1000);
    assert.equal(await page.evaluate(() => window.__xss), undefined, 'nothing in it ran');
    assert.equal(dialogs, 0);
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await browser.close();
  }
});

test('pop-ups: in the viewport, the right width, buttons big enough, readable, no overflow at desktop and phone widths, light and dark', async (t) => {
  const browser = await launch();
  try {
    for (const [width, height] of [[1440, 960], [390, 844], [360, 740], [320, 640]]) {
      for (const theme of ['light', 'dark']) {
        await t.test(`${width}x${height}, ${theme}`, async () => {
          const { page, errors } = await open(browser, { width, height, theme });
          for (const index of [1, 2, 3, 4]) await page.evaluate((value) => window.__toast(value), notice(index));
          await page.evaluate(() => document.fonts.ready);
          if (process.env.DEFT_TOAST_SHOTS) await page.screenshot({ path: path.join(process.env.DEFT_TOAST_SHOTS, `${width}-${theme}.png`) });
          const m = await page.evaluate(() => {
            const box = (node) => node.getBoundingClientRect();
            const all = [...document.querySelectorAll('[data-notification-toast]')];
            return {
              cards: all.map((node) => {
                const style = getComputedStyle(node);
                const title = node.querySelector('[data-toast-title]');
                const close = node.querySelector('button[aria-label="Dismiss notification"]');
                return {
                  rect: box(node).toJSON(), background: style.backgroundColor,
                  titleColor: getComputedStyle(title).color, titleSize: parseFloat(getComputedStyle(title).fontSize),
                  close: box(close).toJSON(),
                };
              }),
              more: [...document.querySelectorAll('button')].filter((node) => node.textContent.trim() === '+1 more').map((node) => box(node).toJSON()),
              titles: all.map((node) => node.querySelector('[data-toast-title]').textContent),
              overflow: document.documentElement.scrollWidth - window.innerWidth,
            };
          });
          const where = `${width}px ${theme}`;
          const phone = width < 640;
          assert.equal(m.cards.length, phone ? 1 : 3, where);
          assert.equal(m.overflow, 0, `${where}: nothing overflows sideways`);
          for (const card of m.cards) {
            assert(card.rect.left >= 0 && card.rect.right <= width && card.rect.top >= 0 && card.rect.bottom <= height, `${where}: in the viewport`);
            if (width >= 640) assert(Math.abs(card.rect.width - 360) <= 1, `${where}: 360px wide, got ${card.rect.width}`);
            else assert(Math.abs(card.rect.width - (width - 32)) <= 1, `${where}: the width less 16px a side, got ${card.rect.width}`);
            // With no conversation open: in the bottom column, on a phone as on a computer.
            assert(card.rect.top >= height / 2, `${where}: at the bottom of the screen, got ${card.rect.top}-${card.rect.bottom}`);
            assert(card.close.width >= 24 && card.close.height >= 24, `${where}: dismiss is at least 24px`);
            assert(card.titleSize >= 12, `${where}: title text is readable size`);
            assert.notEqual(card.titleColor, card.background, `${where}: title colour differs from the card`);
            assert.notEqual(card.background, 'rgba(0, 0, 0, 0)', `${where}: the card has a solid surface`);
          }
          if (phone) {
            assert.deepEqual(m.titles, ['4 new messages'], `${where}: the four arrivals are one card`);
            assert.equal(m.more.length, 0, `${where}: no "+N more" beside it`);
          } else {
            assert.equal(m.more.length, 1, `${where}: "+1 more"`);
            assert(m.more[0].bottom <= height && m.more[0].height >= 24, `${where}: "+1 more" is on screen and big enough`);
          }
          assert.deepEqual(errors, []);
          await page.close();
        });
      }
    }
  } finally {
    await browser.close();
  }
});

test('pop-ups on a phone: one arrival is its own card; more are one "N new messages" card that opens the Inbox, and closing it closes all', async () => {
  const browser = await launch();
  try {
    const { page, errors } = await open(browser, { width: 390, height: 844, theme: 'light' });
    await page.mouse.move(5, 300);
    await page.evaluate((value) => window.__toast(value), notice(1));
    await cards(page).first().waitFor();
    assert.equal(await cards(page).count(), 1);
    assert.match(await cards(page).first().textContent(), /mentioned you in #yard \(1\)/, 'one arrival is itself');
    await page.evaluate((value) => window.__toast(value), notice(2));
    await page.getByRole('button', { name: '2 new messages' }).waitFor();
    assert.equal(await cards(page).count(), 1, 'never two cards on a phone');
    await page.evaluate((value) => window.__toast(value), notice(3));
    await page.getByRole('button', { name: '3 new messages' }).waitFor();
    // Each arrival gives the card its full time again.
    await page.clock.runFor(4000);
    await page.evaluate((value) => window.__toast(value), notice(4));
    await page.getByRole('button', { name: '4 new messages' }).waitFor();
    await page.clock.runFor(4000);
    assert.equal(await cards(page).count(), 1, 'still there 4 s after the last arrival');
    await page.getByRole('button', { name: '4 new messages' }).click();
    assert.equal(await page.evaluate(() => window.__more), 1, 'it opens the Inbox');
    assert.deepEqual(await page.evaluate(() => window.__opened), [], 'not any one notification');
    assert.equal(await cards(page).count(), 0);

    await page.evaluate((value) => window.__toast(value), notice(5));
    await page.evaluate((value) => window.__toast(value), notice(6));
    await page.getByRole('button', { name: '2 new messages' }).waitFor();
    await cards(page).first().getByRole('button', { name: 'Dismiss notification' }).click();
    assert.equal(await page.evaluate(() => window.__closedAll), 1, 'closing it closes them all');
    assert.equal(await cards(page).count(), 0);
    // The live region stays on the page, empty, so the next arrival is announced.
    assert.equal(await page.getByRole('region', { name: 'Notifications' }).getAttribute('aria-live'), 'polite');
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await browser.close();
  }
});

test('pop-ups on a phone: the summary is one card that keeps focus as more arrive, its count changes in place, and a task makes it "notifications"', async () => {
  const browser = await launch();
  try {
    const { page, errors } = await open(browser, { width: 390, height: 844, theme: 'light' });
    await page.mouse.move(5, 300);
    for (const index of [1, 2]) await page.evaluate((value) => window.__toast(value), notice(index));
    const summary = page.getByRole('button', { name: '2 new messages' });
    await summary.waitFor();
    await summary.focus();
    await page.evaluate(() => { window.__focused = document.activeElement; window.__titles = []; });
    // Each arrival: one change of the words, on the same element, with focus still on it.
    const title = cards(page).first().locator('[data-toast-title]');
    await title.evaluate((node) => new MutationObserver(() => window.__titles.push(node.textContent)).observe(node, { childList: true, characterData: true, subtree: true }));
    await page.evaluate((value) => window.__toast(value), notice(3));
    await page.getByRole('button', { name: '3 new messages' }).waitFor();
    await page.evaluate((value) => window.__toast({ ...value, type: 'task_assigned', title: 'Ana Example assigned you YRD-4', link: '/tasks?task=YRD-4', metadata: {} }), notice(4));
    await page.getByRole('button', { name: '4 new notifications' }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement === window.__focused && document.activeElement.isConnected), true, 'focus stayed on the same card');
    assert.deepEqual(await page.evaluate(() => window.__titles), ['3 new messages', '4 new notifications'], 'one change per arrival');
    // Held while focus is on it, however long.
    await page.clock.runFor(20_000);
    assert.equal(await cards(page).count(), 1, 'focus holds it');
    // Let go: its full time from then.
    await page.evaluate(() => document.activeElement.blur());
    await page.clock.runFor(5000);
    assert.equal(await cards(page).count(), 1, 'still there 5 s after');
    assert.equal(await runUntilGone(page, 2000), 0, 'then it goes');
    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await browser.close();
  }
});
