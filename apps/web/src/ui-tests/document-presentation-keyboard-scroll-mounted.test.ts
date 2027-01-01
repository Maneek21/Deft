import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// DocumentPresentation renders an overflow-y-auto <section> inside an
// overflow-hidden <dialog>, without tabIndex on the scrollable slide stage and
// without forwarding ArrowDown/ArrowUp to scroll it. Keyboard users cannot
// scroll a tall slide to read its lower content.
const web = fileURLToPath(new URL('../..', import.meta.url));
const req = createRequire(path.join(web, 'package.json'));
const { chromium } = req('playwright');
const { build } = req('esbuild');
const ORIGIN = 'http://127.0.0.1';

const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { DocumentPresentation } from '@/components/documents/document-presentation';

const longBlocks = Array.from({ length: 18 }, (_, i) => ({
  kind: 'paragraph',
  runs: [{ kind: 'text', text: \`Agenda item \${i + 1}: review quarterly rollout milestones and sign-off tasks.\` }],
}));

createRoot(document.getElementById('root')).render(
  createElement(DocumentPresentation, {
    slides: [
      { title: 'Quarterly Review', blocks: longBlocks },
      { title: 'Next Steps', blocks: [{ kind: 'paragraph', runs: [{ kind: 'text', text: 'Done.' }] }] },
    ],
    startedAt: Date.now(),
    onClose: () => {},
  }),
);`;

let browser: any;
let js = '';
let css = '';

before(async () => {
  css = await appStyles(['src/components/documents/document-presentation.tsx']);
  js = (await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    logLevel: 'silent',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: { '@': path.join(web, 'src') },
  })).outputFiles[0].text;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(() => browser?.close());

for (const [label, viewport] of [
  ['desktop', { width: 1280, height: 720 }],
  ['phone', { width: 390, height: 844 }],
] as const) {
  test(`keyboard user can scroll an overflowing slide in Presentation mode (${label})`, async () => {
    const page = await browser.newPage({ viewport });
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.route('**/*', (route: any) => (
      route.request().url().startsWith(`${ORIGIN}/`)
        ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) })
        : route.abort()
    ));
    await page.goto(`${ORIGIN}/d/doc-1`);
    await page.addScriptTag({ content: js });
    const stage = page.locator('section[aria-label="Slide 1 of 2"]');
    await stage.waitFor();

    const metrics = await stage.evaluate((el: HTMLElement) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
    }));
    assert.ok(metrics.scrollHeight > metrics.clientHeight, `slide must overflow (${metrics.scrollHeight} <= ${metrics.clientHeight})`);
    assert.equal(metrics.scrollTop, 0);

    // Focus starts on the dialog itself; ArrowDown must scroll directly via our handler (not via Tabbing into the stage).
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'DIALOG');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    const scrolled = await stage.evaluate((el: HTMLElement) => el.scrollTop);
    assert.ok(
      scrolled > 0,
      `expected ArrowDown with focus on the dialog to scroll the overflowing slide on ${label}, scrollTop remained ${scrolled}`,
    );

    // No extra tab stop is added to the slide stage.
    assert.equal(await page.evaluate(() => document.querySelectorAll('section[tabindex]').length), 0);

    // ArrowUp scrolls the overflowing slide back up.
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    assert.equal(await stage.evaluate((el: HTMLElement) => el.scrollTop), 0, 'ArrowUp scrolls back to the top');

    // A keydown already handled by a child (defaultPrevented) does not scroll the slide.
    await page.evaluate(() => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Prevented control');
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') e.preventDefault();
      });
      document.querySelectorAll('dialog')[0]?.appendChild(btn);
      btn.focus();
    });
    await page.keyboard.press('ArrowDown');
    assert.equal(await stage.evaluate((el: HTMLElement) => el.scrollTop), 0, 'defaultPrevented ArrowDown does not scroll the slide');
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('button[aria-label="Prevented control"]')) el.remove();
      (document.querySelectorAll('dialog')[0] as HTMLElement | undefined)?.focus();
    });

    // Focus inside a field does not scroll the slide on ArrowDown.
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.setAttribute('aria-label', 'Slide field');
      document.querySelectorAll('dialog')[0]?.appendChild(input);
      input.focus();
    });
    await page.keyboard.press('ArrowDown');
    assert.equal(await stage.evaluate((el: HTMLElement) => el.scrollTop), 0, 'ArrowDown inside a field does not scroll the slide');
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('input[aria-label="Slide field"]')) el.remove();
      (document.querySelectorAll('dialog')[0] as HTMLElement | undefined)?.focus();
    });

    // Record defaultPrevented on window (bubble phase, after React's root listener).
    await page.evaluate(() => {
      (window as any).__lastKey = null;
      window.addEventListener('keydown', (e: KeyboardEvent) => {
        (window as any).__lastKey = { key: e.key, defaultPrevented: e.defaultPrevented };
      });
    });

    // Modified ArrowDown (Ctrl/Alt/Meta) is not taken and does not scroll the long slide.
    for (const combo of ['Control+ArrowDown', 'Alt+ArrowDown', 'Meta+ArrowDown']) {
      await page.keyboard.press(combo);
      assert.equal(await stage.evaluate((el: HTMLElement) => el.scrollTop), 0, `${combo} does not scroll the slide`);
      assert.equal(await page.evaluate(() => (window as any).__lastKey?.defaultPrevented), false, `${combo} is not taken`);
    }

    // ArrowRight still advances from a long overflowing slide to the next slide.
    const slideTwo = page.locator('section[aria-label="Slide 2 of 2"]');
    await page.keyboard.press('ArrowRight');
    await slideTwo.waitFor();
    await page.keyboard.press('ArrowLeft');
    await stage.waitFor();

    // Space, PageDown/PageUp, and Home/End keep navigating slides; on a slide that fits,
    // ArrowDown alone and ArrowUp alone do not scroll and do not take the key.
    await page.keyboard.press('Space');
    await slideTwo.waitFor();
    await page.keyboard.press('ArrowDown');
    assert.equal(await slideTwo.evaluate((el: HTMLElement) => el.scrollTop), 0, 'ArrowDown alone does not scroll a slide that fits');
    assert.equal(await page.evaluate(() => (window as any).__lastKey?.defaultPrevented), false, 'ArrowDown is not taken on a slide that fits');
    await page.keyboard.press('ArrowUp');
    assert.equal(await slideTwo.evaluate((el: HTMLElement) => el.scrollTop), 0, 'ArrowUp alone does not scroll a slide that fits');
    assert.equal(await page.evaluate(() => (window as any).__lastKey?.defaultPrevented), false, 'ArrowUp is not taken on a slide that fits');
    await page.keyboard.press('PageUp');
    await stage.waitFor();
    await page.keyboard.press('PageDown');
    await slideTwo.waitFor();
    await page.keyboard.press('Home');
    await stage.waitFor();
    await page.keyboard.press('End');
    await slideTwo.waitFor();
    await page.keyboard.press('Home');
    await stage.waitFor();

    assert.deepEqual(errors, []);
    await page.close();
  });
}
