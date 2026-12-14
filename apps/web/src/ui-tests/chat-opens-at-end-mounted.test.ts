/**
 * CI only (a browser). A conversation opens at its newest message and stays there while approvals arrive late, until
 * the person scrolls (170). The real chat page with only the network, socket and session replaced.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

// Forty messages, so the list scrolls, and approvals held back until the test lets them in.
const SERVER = `(() => {
  const at = (n) => new Date(Date.UTC(2026, 9, 22, 10, n)).toISOString();
  const message = (id, n, text) => ({ id, space_id: 's1', content: text, user_id: n % 2 ? 'u-rahul' : 'u-priya', user_name: n % 2 ? 'Rahul Mehta' : 'Priya Shah',
    user_avatar: null, is_deleted: false, edited_at: null, created_at: at(n), reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
  const channel = Array.from({ length: 40 }, (_, n) => message('m' + n, n, 'Crate ' + n + ' is packed'));
  const card = (id) => ({ id: 'act-' + id, message_id: id, action: 'create_task', params: { title: 'Book the van for ' + id, description: 'From the loading bay to the fair.' },
    approval_status: 'pending', approval_tier: 'quick', created_at: at(40), proposer: 'defty' });
  const arrived = new Promise((resolve) => { window.__approvals = () => resolve({ body: [card('m39')] }); });
  window.__deftApiOverride = (method, path) => {
    if (method !== 'GET') return undefined;
    if (path === '/api/messages/s1') return { body: { messages: channel } };
    if (path === '/api/agent/actions/pending-by-space') return arrived;
  };
})()`;

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    stdin: { contents: "import './test/mounted/defty-chat-harness';", resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser',
    format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  js = result.outputFiles[0].text;
  // In the app the frame gives the page its height; without one the list would grow and never scroll.
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

/** How far the list that holds the message is from its end. */
const AWAY = `(id) => {
  let list = document.querySelector('[data-message-id="' + id + '"]');
  while (list && !(list.scrollHeight > list.clientHeight + 1 && getComputedStyle(list).overflowY === 'auto')) list = list.parentElement;
  return list ? Math.round(list.scrollHeight - list.scrollTop - list.clientHeight) : -1;
}`;

async function open(width: number, height: number) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(10_000);
  await page.addInitScript('globalThis.__name = (value) => value;');
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto('http://127.0.0.1/chat?space=s1');
  await page.evaluate(SERVER);
  await page.addScriptTag({ content: js });
  await page.getByText('Crate 39 is packed').waitFor({ state: 'attached' });
  await page.waitForTimeout(700);
  return { page, errors, away: () => page.evaluate(`(${AWAY})('m39')`) as Promise<number> };
}

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`${width}×${height}: the channel opens at its newest message, and an approval that comes later does not push it away`, async () => {
    const { page, errors, away } = await open(width, height);
    try {
      assert.equal(await away(), 0, 'at its end once the messages are there');
      await page.evaluate('window.__approvals()');
      await page.getByText('Book the van for m39').first().waitFor({ state: 'attached' });
      await page.waitForTimeout(300);
      assert.equal(await away(), 0, 'still at its end under the approval');
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test(`${width}×${height}: a person who scrolled up is left where they are`, async () => {
    const { page, errors, away } = await open(width, height);
    try {
      const first = page.getByText('Crate 20 is packed');
      await first.evaluate((element: Element) => element.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(200);
      const before = (await first.boundingBox())!.y;
      await page.evaluate('window.__approvals()');
      await page.getByText('Book the van for m39').first().waitFor({ state: 'attached' });
      await page.waitForTimeout(300);
      assert.ok(Math.abs((await first.boundingBox())!.y - before) <= 1, 'the message they read has not moved');
      assert.ok(await away() > 200);
      // Sent back to the end, it stays there.
      await page.getByRole('button', { name: /latest/i }).click();
      await page.waitForTimeout(700);
      assert.equal(await away(), 0);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}
