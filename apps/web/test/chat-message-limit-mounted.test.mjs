import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// When the server refuses a message for being too long, the real channel and
// thread composers show the server's words and keep the draft, and an edit
// refused for length stays open with its text and shows why. The network,
// socket and auth boundaries are replaced (see test/mounted). Made-up people.
const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const TOO_LONG = 'This message is too long. Messages can be up to 10,000 characters, including formatting. Shorten it or split it into parts.';
const LAYOUT_CSS = `
html, body, #root { height: 100%; margin: 0; }
.fixed { position: fixed; } .inset-0 { top: 0; right: 0; bottom: 0; left: 0; } .z-50 { z-index: 50; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.flex-shrink-0 { flex-shrink: 0; } .h-full { height: 100%; } .min-w-0 { min-width: 0; }
.overflow-y-auto { overflow-y: auto; } .hidden { display: none; } .relative { position: relative; }
.w-\\[400px\\] { width: 400px; }
`;
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>${LAYOUT_CSS}</style></head><body><div id="root"></div></body></html>`;

let bundled;
function bundle() {
  bundled ??= build({
    stdin: { contents: `import ${JSON.stringify(path.join(web, 'test/mounted/defty-chat-harness.tsx'))};`, resolveDir: web, loader: 'ts' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  }).then(result => result.outputFiles.find(file => file.path.endsWith('.js'))?.text ?? result.outputFiles[0].text);
  return bundled;
}

let browser;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
test.after(async () => { await browser?.close(); });

/** Opens the real chat page; every message post and edit is refused the way the server refuses a long message. */
async function open(url, width) {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith('http://127.0.0.1/')
    ? route.fulfill({ contentType: 'text/html', body: PAGE_HTML })
    : route.abort());
  await page.goto(`http://127.0.0.1${url}`);
  await page.evaluate((error) => {
    window.__deftPosts = 0;
    window.__deftEdits = 0;
    // When set, edit answers wait until the test calls window.__deftReleaseEdits().
    window.__deftHoldEdits = false;
    const held = [];
    window.__deftReleaseEdits = () => { for (const release of held.splice(0)) release(); };
    window.__deftApiOverride = (method, bare) => {
      const refused = { status: 400, body: { error, code: 'MESSAGE_TOO_LONG' } };
      if (method === 'POST' && bare === '/api/messages/s1') window.__deftPosts += 1;
      else if (method === 'PATCH' && bare === '/api/messages/m2') {
        window.__deftEdits += 1;
        if (window.__deftHoldEdits) return new Promise(resolve => held.push(() => resolve(refused)));
      } else return undefined;
      return refused;
    };
  }, TOO_LONG);
  await page.addScriptTag({ content: await bundle() });
  return { page, errors };
}

async function sendAndExpectRefusal(page, editor, draft) {
  await editor.click();
  await page.keyboard.type(draft);
  await page.keyboard.press('Enter');
  const alert = page.getByRole('alert').filter({ hasText: TOO_LONG });
  await alert.waitFor();
  assert.equal((await alert.innerText()).trim(), `${TOO_LONG} Your draft and attachments are still here.`);
  assert.equal(await page.evaluate(() => window.__deftPosts), 1, 'one post was attempted');
  assert.match(await editor.innerText(), new RegExp(draft), 'the draft is still in the composer');
}

for (const width of [1280, 390]) {
  test(`a channel post refused for length shows the limit and keeps the draft (${width}px)`, async () => {
    const { page, errors } = await open('/chat?space=s1', width);
    try {
      const editor = page.locator('.deft-editor').first();
      await editor.waitFor();
      await sendAndExpectRefusal(page, editor, 'Cedar launch notes for Priya');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test(`a thread reply refused for length shows the limit and keeps the draft (${width}px)`, async () => {
    const { page, errors } = await open('/chat?space=s1&thread=t1', width);
    try {
      await page.getByRole('heading', { name: 'Thread' }).waitFor();
      // The thread panel comes after the channel, so its composer is the last one.
      const editor = page.locator('.deft-editor').last();
      await editor.waitFor();
      await sendAndExpectRefusal(page, editor, 'Birch reply for Rahul');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test(`an edit refused for length shows the limit, stays open with its text, and the message keeps its old text (${width}px)`, async () => {
    const { page, errors } = await open('/chat?space=s1', width);
    try {
      const composer = page.locator('.deft-editor').first();
      await composer.waitFor();
      await page.locator('[data-message-id="m2"]').getByText('Destination message from Priya').waitFor();
      // Up in an empty composer edits the person's last message (m2, Priya's).
      await composer.click();
      await page.keyboard.press('ArrowUp');
      const edit = page.locator('[aria-label="Edit message"]');
      await edit.waitFor();
      await edit.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' with the long appendix for Rahul');
      await page.keyboard.press('Enter');
      const alert = page.getByRole('alert').filter({ hasText: TOO_LONG });
      await alert.waitFor();
      assert.equal((await alert.innerText()).trim(), TOO_LONG);
      assert.equal(await page.evaluate(() => window.__deftEdits), 1, 'one edit was attempted');
      assert.ok(await edit.isVisible(), 'the edit box is still open');
      assert.equal((await edit.innerText()).trim(), 'Destination message from Priya with the long appendix for Rahul', 'the edited text is still there');
      // Cancelling leaves the message as it was.
      await page.keyboard.press('Escape');
      await edit.waitFor({ state: 'detached' });
      assert.equal(await alert.count(), 0, 'the error goes with the edit box');
      await page.locator('[data-message-id="m2"]').getByText('Destination message from Priya', { exact: true }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test(`a refusal that arrives after the edit was cancelled and reopened shows nothing in the new edit box (${width}px)`, async () => {
    const { page, errors } = await open('/chat?space=s1', width);
    try {
      const composer = page.locator('.deft-editor').first();
      await composer.waitFor();
      await page.locator('[data-message-id="m2"]').getByText('Destination message from Priya').waitFor();
      await page.evaluate(() => { window.__deftHoldEdits = true; });
      await composer.click();
      await page.keyboard.press('ArrowUp');
      const edit = page.locator('[aria-label="Edit message"]');
      await edit.waitFor();
      await edit.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' with the long appendix for Rahul');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => window.__deftEdits === 1);
      // Cancel while the answer is still on its way, then open the edit again.
      await page.keyboard.press('Escape');
      await edit.waitFor({ state: 'detached' });
      await composer.click();
      await page.keyboard.press('ArrowUp');
      await edit.waitFor();
      await page.evaluate(() => window.__deftReleaseEdits());
      await page.waitForTimeout(400);
      assert.equal(await page.getByRole('alert').filter({ hasText: TOO_LONG }).count(), 0, 'the old refusal shows nowhere');
      assert.ok(await edit.isVisible(), 'the reopened edit box is still open');
      assert.equal((await edit.innerText()).trim(), 'Destination message from Priya', 'the reopened box holds the message as it is');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}
