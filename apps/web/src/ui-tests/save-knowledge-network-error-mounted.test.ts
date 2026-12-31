import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Clicking "Save to knowledge" in SpaceChat or ThreadPanel calls api.post(...)
// with no catch handler, so a dropped network connection throws an unhandled
// rejection and never displays an error toast.
const web = fileURLToPath(new URL('../..', import.meta.url));
const req = createRequire(path.join(web, 'package.json'));
const { chromium } = req('playwright');
const { build } = req('esbuild');

let browser: any;
let js = '';
let css = '';

before(async () => {
  const result = await build({
    stdin: {
      contents: `import './test/mounted/defty-chat-harness';
import { createRoot } from 'react-dom/client';
import { Toasts } from './src/components/toast';
const column = document.createElement('div');
document.body.appendChild(column);
createRoot(column).render(<Toasts />);`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    logLevel: 'silent',
    loader: { '.css': 'empty' },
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
  js = result.outputFiles[0].text;
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(() => browser?.close());

const SERVER = `(() => {
  const at = (s) => new Date(Date.UTC(2026, 9, 22, 10, 0, s)).toISOString();
  const message = (id, user, name, content, s, more = {}) => ({
    id, space_id: 's1', content, user_id: user, user_name: name, user_kind: 'human', user_avatar: null,
    is_deleted: false, is_pinned: false, edited_at: null, created_at: at(s), reactions: [], reply_count: 0,
    latest_reply_at: null, file_ids: [], ...more,
  });
  const root = message('m1', 'u-lee', 'Lee Moreau', '<p>Decision: ship on Friday</p>', 0, { reply_count: 1, latest_reply_at: at(1) });
  const reply = message('r1', 'u-priya', 'Priya Shah', '<p>Confirmed with ops</p>', 1, { parent_id: 'm1' });
  window.__knowledgePosts = 0;
  window.__capturePosts = 0;
  window.__deftApiOverride = (method, bare) => {
    if (method === 'GET' && bare === '/api/messages/s1') return { body: { messages: [root] } };
    if (method === 'GET' && bare === '/api/messages/m1/thread') return { body: { parent: root, replies: [reply] } };
    if (method === 'POST' && bare === '/api/spaces/s1/knowledge') {
      window.__knowledgePosts += 1;
      if (window.__holdSave) return new Promise((resolve) => { window.__saved = () => resolve({ status: 201, body: { id: 'k1' } }); });
      return 'network-error';
    }
    if (method === 'POST' && bare === '/api/spaces/s1/knowledge/capture-discussion') {
      window.__capturePosts += 1;
      return 'network-error';
    }
    return undefined;
  };
})();`;

async function openChat(thread: boolean) {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }));
  await page.goto(`http://127.0.0.1/chat?space=s1${thread ? '&thread=m1' : ''}`);
  await page.evaluate(SERVER);
  await page.addScriptTag({ content: js });
  await page.locator('[data-message-id="m1"]').waitFor();
  return { page, errors, close: () => context.close() };
}

test('Save to knowledge in SpaceChat handles a network error and tells the user', async () => {
  const { page, errors, close } = await openChat(false);
  try {
    const row = page.locator('[data-message-id="m1"]');
    await row.hover();
    await row.getByRole('button', { name: /More message actions/ }).click();
    await page.getByRole('menuitem', { name: /Save to knowledge/i }).click();
    await page.getByText('Failed to save knowledge').waitFor();
    assert.equal(await page.evaluate(() => (window as any).__knowledgePosts), 1);
    assert.deepEqual(errors, [], `unexpected unhandled rejection: ${errors.join('; ')}`);
  } finally {
    await close();
  }
});

test('Capture recent discussion in SpaceChat handles a network error and tells the user', async () => {
  const { page, errors, close } = await openChat(false);
  try {
    const row = page.locator('[data-message-id="m1"]');
    await row.hover();
    await row.getByRole('button', { name: /More message actions/ }).click();
    await page.getByRole('menuitem', { name: /Capture recent discussion/i }).click();
    await page.getByText('Failed to queue discussion capture').waitFor();
    assert.equal(await page.evaluate(() => (window as any).__capturePosts), 1);
    assert.deepEqual(errors, [], `unexpected unhandled rejection: ${errors.join('; ')}`);
  } finally {
    await close();
  }
});

test('A message is saved to knowledge once, also when it is asked for again meanwhile', async () => {
  const { page, errors, close } = await openChat(false);
  try {
    await page.evaluate(() => { (window as any).__holdSave = true; });
    const row = page.locator('[data-message-id="m1"]');
    const save = async () => {
      await row.hover();
      await row.getByRole('button', { name: /More message actions/ }).click();
      await page.getByRole('menuitem', { name: /Save to knowledge/i }).click();
    };
    await save();
    await page.waitForFunction(() => (window as any).__saved);
    await save();
    await page.evaluate(() => (window as any).__saved());
    await page.getByText('Saved to knowledge').waitFor();
    assert.equal(await page.evaluate(() => (window as any).__knowledgePosts), 1);
    // Once it is saved, it can be saved again.
    await save();
    await page.waitForFunction(() => (window as any).__knowledgePosts === 2);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('Save to knowledge in a thread tells the user about a network error, and saves once', async () => {
  const { page, errors, close } = await openChat(true);
  try {
    const save = async () => {
      await page.locator('[data-thread-reply="r1"] [data-reply-more]').click();
      await page.getByRole('menuitem', { name: /Save to knowledge/i }).click();
    };
    await save();
    await page.getByText('Failed to save knowledge').waitFor();
    assert.equal(await page.evaluate(() => (window as any).__knowledgePosts), 1);
    assert.equal(await page.evaluate(() => (window as any).__deftLastPost.source_message_id), 'r1', 'the reply is saved, not the question');
    await page.evaluate(() => { (window as any).__holdSave = true; });
    await save();
    await page.waitForFunction(() => (window as any).__saved);
    await save();
    await page.evaluate(() => (window as any).__saved());
    await page.getByText('Saved to knowledge').waitFor();
    assert.equal(await page.evaluate(() => (window as any).__knowledgePosts), 2);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});
