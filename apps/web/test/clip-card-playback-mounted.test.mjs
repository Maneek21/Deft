import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');

// The production ClipCard for a 3-second voice message. A recording made in the
// browser usually carries no length in its file, so the browser reports its
// duration as Infinity; the fake audio element does the same.
async function cardScript() {
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ClipCard} from './src/components/clip-card';
      class FakeAudio {
        constructor(src) { this.src = src; this.duration = Infinity; this.currentTime = 0; window.audio = this; }
        play() { this.onplay?.(); return Promise.resolve(); }
        pause() { this.onpause?.(); }
      }
      window.Audio = FakeAudio;
      createRoot(document.getElementById('root')).render(
        <div style={{width: 420}}>
          <ClipCard clipId="clip-1" clipStatus="ready" clipDuration={3} clipUserName="Mira Okafor"
            clipSummary={{tldr: '', decisions: [], actions: [], blockers: []}} clipHasTranscript={false} />
        </div>);` },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    plugins: [{ name: 'clip-audio-api', setup(b) {
      b.onResolve({ filter: /^@\/lib\/api$/ }, () => ({ path: 'api', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'ts', contents:
        `export const isSameWebSession = () => true;
        export const hasStoredSessionChanged = () => false;
        export const readStoredAccessToken = () => null;
        export const readStoredRefreshToken = () => null;
        export const api = { getAccessToken: () => null, get: async () => ({ ok: true, status: 200, json: async () => ({}),
          blob: async () => new Blob([new Uint8Array(64)], { type: 'audio/webm' }) }) };` }));
    } }],
    alias: { '@': path.join(web, 'src') },
  });
  return result.outputFiles[0].text;
}

test('a voice message with no length in its file still moves its progress bar and seeks', async () => {
  const js = await cardScript();
  const browser = await chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>' }));
    await page.goto('http://127.0.0.1/chat?space=s1');
    await page.addScriptTag({ content: js });

    // Before playing, the card shows the stored length.
    await page.getByText('0:03', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Play voice message' }).click();
    await page.getByRole('button', { name: 'Pause voice message' }).waitFor();

    // Halfway through: the bar is about half full and the time reads 0:01.
    await page.evaluate(() => { window.audio.currentTime = 1.5; });
    const bar = page.locator('[data-clip-progress]');
    await page.waitForFunction(() => {
      const width = parseFloat(document.querySelector('[data-clip-progress]')?.style.width ?? '0');
      return width > 45 && width < 55;
    });
    await page.getByText('0:01', { exact: true }).waitFor();

    // The track is a range input: three quarters along it is about 2.25 s.
    const position = page.getByRole('slider', { name: 'Position in the voice message' });
    const choose = (value) => position.evaluate((input, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
    await choose('75');
    await page.waitForFunction(() => window.audio.currentTime > 2);
    const at = await page.evaluate(() => window.audio.currentTime);
    assert.ok(Number.isFinite(at) && at > 2.1 && at < 2.4, `seek landed at ${at}`);
    const width = parseFloat(await bar.evaluate((el) => el.style.width));
    assert.ok(width > 70 && width < 80, `bar at ${width}% after the seek`);
    assert.equal(await position.getAttribute('aria-valuetext'), '0:02 of 0:03');

    // By keyboard, and before Play too.
    await position.press('Home');
    await page.waitForFunction(() => window.audio.currentTime === 0);
    await position.press('ArrowRight');
    await page.waitForFunction(() => window.audio.currentTime > 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
