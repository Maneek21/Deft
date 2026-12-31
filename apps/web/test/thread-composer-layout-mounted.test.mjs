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

// Mount the production ThreadPanel and compile real Tailwind utilities: a
// hand-written CSS subset would miss this bug's responsive sizing and overflow.
async function assets() {
  const result = await build({
    stdin: { contents: `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ThreadPanel} from './src/components/thread-panel';
      import {THREAD_ROOT, THREAD_REPLY} from './test/mounted/deft-chat-fixtures';
      import {api} from '@/lib/api';
      window.threadSent = [];
      const originalPost = api.post;
      api.post = async (url, body) => {
        if (url !== '/api/messages/s1') return originalPost(url, body);
        window.threadSent.push({url, body});
        return new Response(JSON.stringify({...THREAD_REPLY, id: 'sent-reply', content: body.content}));
      };
      createRoot(document.getElementById('root')).render(
        <div className="h-full flex justify-end"><ThreadPanel parentMessage={THREAD_ROOT} spaceId="s1" spaceName="general" isDm={false} onClose={() => {}} /></div>);`,
      resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);
      @source "../components/rich-composer.tsx";
      @source "../components/thread-panel.tsx";
      @source "../components/mobile-action-sheet.tsx";
      @source "../components/overlay-primitives.tsx";
      @source "../components/clip-recorder.tsx";`);
  const css = await postcss([tailwind({base: web})]).process(source, {from: path.join(web, 'src/app/globals.css')});
  return { js: result.outputFiles[0].text, css: css.css };
}

test('thread reply Send owns its centre and sends at desktop and mobile sizes', async t => {
  const {js, css} = await assets();
  const browser = await chromium.launch({headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? {executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE} : {})});
  try {
    for (const [width, height] of [[1280, 800], [1440, 900], [390, 844]]) {
      await t.test(`${width}x${height}`, async () => {
        const page = await browser.newPage({viewport: {width, height}});
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        try {
          await page.route('**/*', route => route.fulfill({contentType: 'text/html', body:
            '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>'}));
          await page.goto('http://127.0.0.1/chat?space=s1');
          await page.addStyleTag({content: css});
          await page.addScriptTag({content: js});
          const editor = page.locator('.deft-editor');
          const sendName = width < 768 ? 'Send message' : 'Send message from composer toolbar';
          const send = page.getByRole('button', {name: sendName, exact: true});
          // Grey while there is nothing to send, the highlight as soon as there is, also for text kept from before.
          await editor.waitFor();
          await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<i id="highlight" style="background:var(--accent-fill)"></i>'));
          const filled = (yes) => page.waitForFunction(([name, want]) => {
            const button = document.querySelector('button[aria-label="' + name + '"]');
            const same = getComputedStyle(button).backgroundColor === getComputedStyle(document.getElementById('highlight')).backgroundColor;
            return same === want && button.disabled === !want;
          }, [sendName, yes]);
          await filled(false);
          await editor.fill('Reply from the Send centre');
          await filled(true);
          if (width >= 768) {
            // Desktop live rail exposes Code block right after Inline code while the legacy strip stays hidden.
            const codeBlockToolbarTitles = await send.evaluate(button => {
              const toolbar = button.parentElement.parentElement.parentElement;
              return [...toolbar.querySelectorAll('button')]
                .filter(control => control.getClientRects().length > 0)
                .map(control => control.title || control.getAttribute('aria-label'));
            });
            const inlineIdx = codeBlockToolbarTitles.findIndex(label => /^Inline code/.test(label ?? ''));
            const codeBlockIdx = codeBlockToolbarTitles.indexOf('Code block');
            const bulletIdx = codeBlockToolbarTitles.indexOf('Bullet list');
            assert.ok(inlineIdx >= 0 && codeBlockIdx === inlineIdx + 1 && bulletIdx === codeBlockIdx + 1,
              `expected Code block between Inline code and Bullet list, got ${JSON.stringify(codeBlockToolbarTitles)}`);
            assert.equal(await page.locator('button[title="Code block"]').filter({ visible: true }).count(), 1, 'legacy strip stays hidden');
            const codeBlockBtn = page.getByRole('button', { name: 'Code block', exact: true });
            assert.equal(await codeBlockBtn.getAttribute('aria-pressed'), 'false');
            await codeBlockBtn.click();
            assert.equal(await codeBlockBtn.getAttribute('aria-pressed'), 'true');
            await editor.locator('pre').waitFor();
            await codeBlockBtn.click();
            assert.equal(await codeBlockBtn.getAttribute('aria-pressed'), 'false');
            assert.equal(await editor.locator('pre').count(), 0);
            // Desktop live rail exposes the Mic trigger right after Emoji.
            const liveTitles = await send.evaluate(button => {
              const toolbar = button.parentElement.parentElement.parentElement;
              return [...toolbar.querySelectorAll('button')]
                .filter(control => control.getClientRects().length > 0)
                .map(control => control.title || control.getAttribute('aria-label'));
            });
            const emojiIdx = liveTitles.indexOf('Emoji');
            const micIdx = liveTitles.indexOf('Record audio clip');
            assert.ok(emojiIdx >= 0 && micIdx === emojiIdx + 1,
              `expected Record audio clip after Emoji, got ${JSON.stringify(liveTitles)}`);
            // All desktop actions remain reachable even below today's 400px panel width.
            for (const panelWidth of [400, 320, 240]) {
              await page.locator('.w-\\[400px\\]').evaluate((panel, size) => { panel.style.width = `${size}px`; }, panelWidth);
              const blocked = await send.evaluate(button => {
                const toolbar = button.parentElement.parentElement;
                // The phone's own buttons are in the row too, not shown.
                return [...toolbar.querySelectorAll('button')].filter(control => control.getClientRects().length > 0).filter(control => {
                  const r = control.getBoundingClientRect();
                  return document.elementsFromPoint(r.x + r.width / 2, r.y + r.height / 2)[0]?.closest('button') !== control;
                }).map(control => control.title || control.getAttribute('aria-label'));
              });
              assert.deepEqual(blocked, [], `all controls reachable at panel width ${panelWidth}`);
            }
            await page.locator('.w-\\[400px\\]').evaluate(panel => { panel.style.width = ''; });
          } else {
            // Phone shows Mic beside Emoji on the dock and Voice beside Emoji inside the + sheet.
            const dockTitles = await send.evaluate(button => {
              const toolbar = button.parentElement.parentElement.parentElement;
              return [...toolbar.querySelectorAll('button')]
                .filter(control => control.getClientRects().length > 0)
                .map(control => control.title || control.getAttribute('aria-label'));
            });
            const emojiIdx = dockTitles.indexOf('Emoji');
            const micIdx = dockTitles.indexOf('Record audio clip');
            assert.ok(emojiIdx >= 0 && micIdx === emojiIdx + 1, `phone dock puts mic after emoji: ${JSON.stringify(dockTitles)}`);
            await page.getByRole('button', { name: 'Open composer actions', exact: true }).click();
            const sheet = page.getByRole('dialog', { name: 'Compose actions' });
            await sheet.waitFor();
            const voiceBtn = sheet.getByRole('button', { name: 'Record audio clip', exact: true });
            await voiceBtn.waitFor();
            assert.equal((await voiceBtn.innerText()).trim(), 'Voice');
            await page.keyboard.press('Escape');
            await sheet.waitFor({ state: 'detached' });
          }
          const centre = await send.evaluate(button => {
            const rect = button.getBoundingClientRect();
            const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
            return {x, y, ownsCentre: document.elementsFromPoint(x, y)[0]?.closest('button') === button};
          });
          assert.equal(centre.ownsCentre, true, 'Send centre must hit Send, not Emoji');
          // The text is on top and its tools are in a row under it, at every width; Send is a round button.
          const shape = await send.evaluate(button => {
            const text = document.querySelector('.deft-editor').getBoundingClientRect(), box = button.getBoundingClientRect();
            return {under: box.top >= text.bottom, width: box.width, height: box.height, right: box.right <= window.innerWidth};
          });
          assert.deepEqual(shape, {under: true, width: width < 768 ? 44 : 32, height: width < 768 ? 44 : 32, right: true});
          // Raw coordinates prevent Playwright from retrying a different click point.
          await page.mouse.click(centre.x, centre.y);
          await page.waitForFunction(() => window.threadSent.length === 1).catch(async error => {
            throw new Error(`${error.message}; panel: ${await page.locator('body').innerText()}; errors: ${errors}`);
          });
          assert.deepEqual(await page.evaluate(() => window.threadSent), [{url: '/api/messages/s1', body: {
            content: '<p>Reply from the Send centre</p>', parent_id: 't1', file_ids: [],
          }}]);
          await page.waitForFunction(() => document.querySelector('.deft-editor').textContent === '');
          assert.deepEqual(errors, []);
        } finally { await page.close(); }
      });
    }
  } finally { await browser.close(); }
});
