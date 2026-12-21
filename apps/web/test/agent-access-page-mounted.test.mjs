import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

// The "Agent access" page (Settings, AI employees, an employee, Access), mounted in Chromium with the
// real page, the real form and the real stylesheets: Tailwind's utilities, globals.css and the Settings area's own
// stylesheet. Only the page's data sources are stand-ins (test/mounted/agent-access-stubs.ts).
//
// The app's own Instrument Sans faces (the ones app/layout.tsx loads from @fontsource) are loaded too, so the heading is
// measured in the font it has in the app.
//
// What it holds the page to, at a desktop width and two phone widths (390, 360), light and dark:
// - Save is a button named "Save" with the Settings pages' filled primary look (the Settings action colour, white
//   text, 32px tall with 44px for a finger on a phone), not plain text;
// - the channel list's border is the Settings border colour, not the text colour;
// - the page has the other Settings pages' side padding (16px at phone width, 24px from 768px), and the
//   "Agent access" heading stays inside it, wrapping instead of running to the screen edge;
// - "Who can use this agent" shows its teams and people and lines up with the form below it, titled "What this agent can do";
// - the page names the agent's owner, and says all of this in plain words;
// - a long name of a person is shown in full, and the email beside it gives way;
// - nothing overflows sideways.

/** Files whose class names Tailwind must see, relative to src/app/globals.css. */
const SOURCES = [
  '../components/agent-access-preset-section.tsx',
  '../components/agent-employee-access-form.tsx',
  './(app)/settings/agent-employees/[id]/access/page.tsx',
  '../../test/mounted/agent-access-harness.tsx',
];

async function assets() {
  const stubs = path.join(web, 'test/mounted/agent-access-stubs.ts');
  const result = await build({
    entryPoints: [path.join(web, 'test/mounted/agent-access-harness.tsx')],
    // Two outputs, the script and the Settings stylesheet (a CSS module); nothing is written.
    bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: { '@/lib/api': stubs, '@/lib/auth-context': stubs, 'next/navigation': stubs, '@': path.join(web, 'src') },
  });
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);\n${SOURCES.map((file) => `@source "${file}";`).join('\n')}`);
  const css = await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') });
  const output = (extension) => result.outputFiles.find((file) => file.path.endsWith(extension)).text;
  const fonts = await Promise.all(['400', '500', '600', '700'].map(async (weight) => {
    const file = await readFile(require.resolve(`@fontsource/instrument-sans/files/instrument-sans-latin-${weight}-normal.woff2`));
    return `@font-face{font-family:'Instrument Sans';font-style:normal;font-weight:${weight};font-display:block;src:url(data:font/woff2;base64,${file.toString('base64')}) format('woff2')}`;
  }));
  return { js: output('.js'), css: `${fonts.join('\n')}
${css.css}
${output('.css')}` };
}

/** Everything the assertions need, measured in the page. */
function measure() {
  const settings = document.querySelector('#root > div');
  // The Settings colours as the browser resolves them, through a probe element inside the Settings area.
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;visibility:hidden;background:var(--settings-action);border-top:1px solid var(--border);color:var(--foreground)';
  settings.appendChild(probe);
  const probeStyle = getComputedStyle(probe);
  const tokens = { action: probeStyle.backgroundColor, border: probeStyle.borderTopColor, text: probeStyle.color };
  probe.remove();

  const save = [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Save');
  const saveStyle = save ? getComputedStyle(save) : null;
  const saveRect = save?.getBoundingClientRect();
  const heading = document.querySelector('h1');
  const headingText = heading ? [...heading.childNodes].find((node) => node.textContent.includes('Agent access')) : null;
  const range = document.createRange();
  if (headingText) range.selectNodeContents(headingText);
  const textRects = headingText ? [...range.getClientRects()] : [];
  const card = document.querySelector('section[aria-label="What this agent can do"]')?.getBoundingClientRect();
  const sharing = document.querySelector('section[aria-label="Who can use this agent"]')?.getBoundingClientRect();
  const list = [...document.querySelectorAll('div')].find((node) => node.firstElementChild?.textContent.trim() === 'Channels it may post in');
  const listStyle = list ? getComputedStyle(list) : null;
  return {
    tokens,
    save: save ? {
      type: save.getAttribute('type'), background: saveStyle.backgroundColor, color: saveStyle.color,
      height: saveRect.height, fontWeight: saveStyle.fontWeight,
    } : null,
    heading: heading ? {
      left: Math.min(...textRects.map((rect) => rect.left), heading.getBoundingClientRect().left),
      right: Math.max(...textRects.map((rect) => rect.right)),
      lines: new Set(textRects.map((rect) => Math.round(rect.top))).size,
      font: getComputedStyle(heading).fontSize,
    } : null,
    card: card ? { left: card.left, right: card.right } : null,
    sharing: sharing ? { left: sharing.left, right: sharing.right } : null,
    list: list ? { borderColor: listStyle.borderTopColor, borderWidth: listStyle.borderTopWidth } : null,
    pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    width: window.innerWidth,
  };
}

test('"Agent access" page: Save is the Settings primary button, the heading keeps its padding, no sideways scroll', async (t) => {
  const { js, css } = await assets();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    for (const [width, height] of [[1440, 900], [1280, 900], [820, 1180], [390, 844], [360, 740]]) {
      for (const theme of ['light', 'dark']) {
        await t.test(`${width}x${height}, ${theme}`, async () => {
          const page = await browser.newPage({ viewport: { width, height } });
          page.setDefaultTimeout(8000);
          const errors = [];
          page.on('pageerror', (error) => errors.push(error.message));
          try {
            await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
              `<!doctype html><html class="${theme}"><body style="margin:0"><div id="root"></div></body></html>` }));
            await page.goto('http://127.0.0.1/settings/agent-employees/emp-1/access');
            await page.addStyleTag({ content: css });
            await page.addScriptTag({ content: js });
            const save = page.getByRole('button', { name: 'Save', exact: true });
            await save.waitFor();
            await page.getByText('Channels it may post in').waitFor();
            const sharing = page.getByRole('region', { name: 'Who can use this agent' });
            await sharing.getByRole('checkbox', { name: /Product and design/ }).waitFor();
            await sharing.getByRole('checkbox', { name: /Alexandria Montgomery-Fitzgerald/ }).waitFor();
            await page.evaluate(async () => { await document.fonts.load('600 24px "Instrument Sans"'); await document.fonts.ready; });
            // For a person to look at: set DEFT_ACCESS_SHOTS to a folder and each case leaves a screenshot there.
            if (process.env.DEFT_ACCESS_SHOTS) await page.screenshot({ path: path.join(process.env.DEFT_ACCESS_SHOTS, `${width}-${theme}.png`), fullPage: true });
            const m = await page.evaluate(measure);
            const where = `${width}px ${theme}`;

            // Save: a real button, named "Save", filled with the Settings action colour, white text, 40px tall.
            assert.equal(await save.count(), 1, `${where}: one button named "Save"`);
            assert.ok(m.save, `${where}: Save is on the page`);
            assert.equal(m.save.type, 'button', `${where}: Save is a button that doesn't submit a form`);
            assert.equal(m.save.background, m.tokens.action, `${where}: Save is filled with the Settings action colour (${m.tokens.action}), not ${m.save.background}`);
            assert.equal(m.save.color, 'rgb(255, 255, 255)', `${where}: Save's text is white, not ${m.save.color}`);
            // Save draws the shared 32px at every width; on a phone a finger still gets 44px around it.
            assert.ok(Math.abs(m.save.height - 32) < 0.5, `${where}: Save draws 32px tall, not ${m.save.height}px`);
            if (width < 768) {
              const takes44 = await save.evaluate((button) => {
                button.scrollIntoView({ block: 'center', inline: 'center' });
                const r = button.getBoundingClientRect();
                const x = r.left + r.width / 2;
                const y = r.top + r.height / 2;
                return [-21, 21].every((dy) => button.contains(document.elementFromPoint(x, y + dy)));
              });
              assert.ok(takes44, `${where}: a finger gets 44px around Save`);
            }
            assert.ok(Number(m.save.fontWeight) >= 600, `${where}: Save's text is semibold, not ${m.save.fontWeight}`);

            // The channel list's border is the Settings border colour, not the text colour.
            assert.ok(m.list, `${where}: the channel list is on the page`);
            assert.equal(m.list.borderColor, m.tokens.border, `${where}: the channel list's border is ${m.list.borderColor}, the Settings border is ${m.tokens.border}`);

            // The other Settings pages' side padding: 16px at phone width, 24px from 768px (px-4 md:px-6).
            assert.ok(m.heading && m.card, `${where}: the heading and the form are on the page`);
            if (width < 768) {
              const padding = 16;
              assert.equal(m.heading.left, padding, `${where}: the heading starts ${m.heading.left}px from the left edge, the Settings pages use ${padding}px`);
              assert.equal(m.card.left, padding, `${where}: the form starts ${m.card.left}px from the left edge, the Settings pages use ${padding}px`);
              assert.equal(m.width - m.card.right, padding, `${where}: the form ends ${m.width - m.card.right}px from the right edge, the Settings pages use ${padding}px`);
            }
            assert.ok(m.sharing, `${where}: "Who can use this agent" is on the page`);
            assert.deepEqual(m.sharing, m.card, `${where}: the two sections line up`);
            // The heading's text stays inside the page column (it wraps rather than run into the padding).
            assert.ok(m.heading.lines >= 1, `${where}: the heading's text was found and measured`);
            assert.ok(m.heading.right <= m.card.right, `${where}: the heading's text ends at ${m.heading.right}px, past the page column's edge at ${m.card.right}px`);

            // Whose agent it is, and a title a person can see on each card.
            await page.getByText('Owner: Sam Okafor', { exact: true }).waitFor();
            for (const title of ['Who can use this agent', 'What this agent can do']) {
              const box = await page.getByRole('heading', { name: title, exact: true }).boundingBox();
              assert.ok(box && box.height > 10 && box.width > 100, `${where}: the title "${title}" can be seen`);
            }

            // A long name is shown in full; the email beside it takes what is left.
            const person = await sharing.getByRole('checkbox', { name: /Alexandria Montgomery-Fitzgerald/ }).evaluate((box) => {
              const row = box.closest('label');
              const [name, email] = ['Alexandria', '@example.com'].map((text) =>
                [...row.querySelectorAll('span')].find((node) => !node.firstElementChild && node.textContent.includes(text)));
              return {
                nameCut: name.scrollWidth - name.clientWidth, emailRight: email.getBoundingClientRect().right,
                rowRight: row.getBoundingClientRect().right,
              };
            });
            assert.ok(person.nameCut <= 0, `${where}: a long name loses ${person.nameCut}px`);
            assert.ok(person.emailRight <= person.rowRight + 0.5, `${where}: the email stays inside its row`);

            // What will change, before it is saved; and plain words everywhere, with no warning on an ordinary agent.
            await sharing.getByRole('radio', { name: /Workspace/ }).check();
            await sharing.getByRole('button', { name: 'Preview changes' }).click();
            await sharing.getByText('What will change', { exact: true }).waitFor();
            if (process.env.DEFT_ACCESS_SHOTS) await page.screenshot({ path: path.join(process.env.DEFT_ACCESS_SHOTS, `${width}-${theme}-preview.png`), fullPage: true });
            const words = await page.locator('#root').innerText();
            assert.doesNotMatch(words, /invok|scope|preset|dry-run|legacy|project_ids/i, `${where}: plain words`);
            assert.equal(await page.locator('[data-sharing-not-chosen]').count(), 0, `${where}: no warning on an ordinary agent`);

            assert.ok(m.pageOverflow <= 0, `${where}: the page scrolls ${m.pageOverflow}px sideways`);
            assert.deepEqual(errors, [], `${where}: no page errors`);
          } finally {
            await page.close();
          }
        });
      }
    }
  } finally {
    await browser.close();
  }
});
