import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// When the server refuses a message for being too long, the real channel and
// thread composers show the server's words and keep the draft. The network,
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

/** Opens the real chat page; every message post is refused the way the server refuses a long message. */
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
    window.__deftApiOverride = (method, bare) => {
      if (method === 'POST' && bare === '/api/upload') return { body: { id: 'hostile-file', name: 'cedar-note.txt', url: '/uploads/cedar-note.txt', type: 'text/plain', size: 4 } };
      if (method !== 'POST' || bare !== '/api/messages/s1') return undefined;
      window.__deftPosts += 1;
      return { status: 400, body: { error, code: 'MESSAGE_TOO_LONG' } };
    };
  }, TOO_LONG);
  await page.addScriptTag({ content: await bundle() });
  return { page, errors };
}

async function sendAndExpectRefusal(page, editor, draft) {
  await editor.click();
  await page.keyboard.insertText(draft);
  const fileInput = page.url().includes('thread=') ? page.locator('input[type=file]').last() : page.locator('input[type=file]').first();
  await fileInput.setInputFiles({ name: 'cedar-note.txt', mimeType: 'text/plain', buffer: Buffer.from('note') });
  const attachment = page.getByRole('button', { name: 'Remove cedar-note.txt', exact: true });
  await attachment.waitFor();
  await editor.click();
  await page.keyboard.press('Enter');
  const alert = page.getByRole('alert').filter({ hasText: TOO_LONG });
  await alert.waitFor();
  assert.equal((await alert.innerText()).trim(), `${TOO_LONG} Your draft and attachments are still here.`);
  assert.equal(await page.evaluate(() => window.__deftPosts), 1);
  assert.equal(await editor.textContent(), draft, 'entire long draft retained, including emoji');
  assert.equal(await attachment.count(), 1, 'attachment remains removable');
  assert.equal(await attachment.isVisible(), true);
  const box = await alert.boundingBox();
  assert.ok(box && box.x >= 0 && box.x < page.viewportSize().width, 'error is on screen');

}
for (const width of [1280, 390]) {
  test(`a channel post refused for length shows the limit and keeps the draft (${width}px)`, async () => {
    const { page, errors } = await open('/chat?space=s1', width);
    try {
      const editor = page.locator('.deft-editor').first();
      await editor.waitFor();
      await sendAndExpectRefusal(page, editor, 'Cedar '.padEnd(9999, 'x') + '\u{1f332}');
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
      await sendAndExpectRefusal(page, editor, 'Birch '.padEnd(9999, 'x') + '\u{1f332}');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}




