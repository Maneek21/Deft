import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// The real chat page and its thread, inside the real app layout with its page shortcuts (G then R opens Reminders):
// sending keeps the cursor in the box. The box on its own is in composer-keeps-cursor-mounted.test.ts.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/layout.tsx', 'src/components']);
  js = await frameScript('(app)/chat/page.tsx');
  browser = await chromium.launch({ headless: !process.env.DEFT_TEST_HEADED, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const ROOT = {
  id: 'root-1', space_id: 'space-a', content: 'Launch is Friday', user_id: 'u-0', user_name: 'Person 00', user_avatar: null, is_deleted: false,
  edited_at: null, created_at: '2026-12-14T10:00:00.000Z', reactions: [], reply_count: 1, latest_reply_at: '2026-12-14T10:05:00.000Z', file_ids: [],
};

async function open(t: any) {
  const session = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}/chat?space=space-a`);
  await page.evaluate((data: any) => {
    const w = window as any;
    w.__deftTestData = data;
    w.posts = [];
    w.answers = [];
    w.__deftTestUser = { timezone: 'Europe/Paris' };
  }, { spaces: SPACES, people: PEOPLE });
  // Every message post waits for the test's answer.
  await page.evaluate(`{ const server = ${SERVER}; const root = ${JSON.stringify(ROOT)};
    window.__deftApiOverride = (method, bare) => {
      if (method === 'POST' && /^\\/api\\/messages\\/space-[ab]$/.test(bare)) {
        const body = window.__deftLastPost;
        window.posts.push({ room: bare.split('/')[3], parent: body.parent_id, text: body.content.replace(/<[^>]*>/g, ''), files: body.file_ids });
        return new Promise((resolve) => window.answers.push((problem) => resolve(problem || { status: 201, body: { ...root, id: 'sent-' + window.posts.length, content: body.content, user_id: 'u-priya' } })));
      }
      if (bare === '/api/upload') { const id = 'file-' + (window.uploads = (window.uploads || 0) + 1); return { body: { id, url: '/' + id, name: id + '.pdf', type: 'application/pdf', size: 10 } }; }
      if (bare === '/api/messages/space-a') return { body: { messages: [root] } };
      if (bare === '/api/messages/space-b') return { body: { messages: [] } };
      if (bare === '/api/messages/root-1/thread') return { body: { parent: root, replies: [] } };
      return server(method, bare);
    }; }`);
  await page.addScriptTag({ content: js });
  const box = (label: RegExp) => page.locator('.deft-composer-editor').and(page.getByLabel(label));
  return {
    page, box,
    posts: () => page.evaluate(() => (window as any).posts),
    posted: (count: number) => page.waitForFunction((n: number) => (window as any).posts.length === n, count),
    answer: (problem?: unknown) => page.evaluate(async (p: unknown) => { (window as any).answers.shift()(p); await new Promise((resolve) => setTimeout(resolve, 100)); }, problem),
  };
}

for (const where of ['chat', 'thread'] as const) {
  test(`${where}: typing goes on in the box through sends, a refusal and a lost connection, and opens no other page`, async (t) => {
    const { page, box, posts, posted, answer } = await open(t);
    const input = where === 'chat' ? box(/^Message #general/) : box(/^Reply/);
    await box(/^Message #general/).waitFor();
    if (where === 'thread') await page.getByRole('button', { name: /1 thread reply/ }).click();
    await input.click();
    await page.keyboard.type('first');
    await page.keyboard.press('Enter');
    await posted(1);
    await page.keyboard.type('gr');
    await page.keyboard.press('Enter');
    await page.keyboard.type('gt third');
    await answer();
    await posted(2);
    await answer();
    assert.equal((await input.innerText()).trim(), 'gt third');
    assert.equal(new URL(page.url()).pathname, '/chat');

    await page.keyboard.press('Enter');
    await posted(3);
    await page.keyboard.type('gr');
    await answer({ status: 403, body: { error: 'You cannot post here', code: 'FORBIDDEN' } });
    await page.getByRole('alert').filter({ hasText: 'You cannot post here' }).waitFor();
    await page.keyboard.type('!');
    assert.equal((await input.innerText()).trim().replace(/\n+/g, '|'), 'gt third|gr!');

    await page.keyboard.press('Enter');
    await posted(4);
    await answer('network-error');
    await page.getByRole('alert').filter({ hasText: 'Failed to fetch' }).waitFor();
    assert.equal((await input.innerText()).trim().replace(/\n+/g, '|'), 'gt third|gr!');
    await page.keyboard.press('Enter');
    await posted(5);
    await answer();
    assert.deepEqual((await posts()).map((post: any) => [post.room, post.parent, post.text]), ['first', 'gr', 'gt third', 'gt thirdgr!', 'gt thirdgr!']
      .map((text) => ['space-a', where === 'thread' ? 'root-1' : undefined, text]));
    assert.equal(new URL(page.url()).pathname, '/chat');
    assert.equal(await input.evaluate((el: Element) => el === document.activeElement), true);
  });
}

for (const where of ['chat', 'thread'] as const) {
  test(`${where}: a file or a quote added after Send stays above the box for the next message`, async (t) => {
    const { page, box, posts, posted, answer } = await open(t);
    const input = where === 'chat' ? box(/^Message #general/) : box(/^Reply/);
    await box(/^Message #general/).waitFor();
    if (where === 'thread') await page.getByRole('button', { name: /1 thread reply/ }).click();
    await input.waitFor();
    const attach = async (id: string) => {
      await page.locator('input[type=file]').nth(where === 'chat' ? 0 : -1).setInputFiles({ name: 'plan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('plan') });
      await page.getByText(`${id}.pdf`).waitFor();
    };
    const send = async (words: string) => { await input.click(); await page.keyboard.type(words); await page.keyboard.press('Enter'); };
    const quote = async () => {
      await page.getByText('Launch is Friday').first().hover();
      await page.getByRole('button', { name: 'More message actions' }).first().click();
      await page.getByRole('menuitem', { name: 'Quote' }).click();
      await page.getByRole('button', { name: 'Remove quote' }).waitFor();
    };
    await send('one');
    await posted(1);
    await send('two');
    await attach('file-1');
    if (where === 'chat') await quote();
    await answer();
    await posted(2);
    await answer();
    assert.equal(await page.getByText('file-1.pdf').count(), 1, 'still there for the next one');
    await send('three');
    await posted(3);
    if (where === 'chat') {
      // Sent with a quote that is then taken away while it waits, before another one is chosen.
      await answer();
      await send('four');
      await posted(4);
      await quote();
      await send('five');
      await page.getByRole('button', { name: 'Remove quote' }).click();
      await quote();
      await answer();
      await posted(5);
      await answer();
      assert.equal(await page.getByRole('button', { name: 'Remove quote' }).count(), 1);
    }
    const quoted = where === 'chat' ? 'Person 00Launch is Friday' : '';
    assert.deepEqual((await posts()).map((post: any) => [post.text, post.files]), [
      ['one', []], ['two', []], [`${quoted}three`, ['file-1']], ...(where === 'chat' ? [['four', []], ['five', []]] : []),
    ]);
  });
}

test('leaving the room with two messages on their way: both go to it, one after the other, and none to the next room', async (t) => {
  const { page, box, posts, posted, answer } = await open(t);
  await box(/^Message #general/).click();
  await page.keyboard.type('one');
  await page.keyboard.press('Enter');
  await posted(1);
  await page.keyboard.type('two');
  await page.keyboard.press('Enter');
  await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=space-b'));
  await box(/^Message #design/).waitFor();
  await answer();
  await posted(2);
  await answer();
  assert.deepEqual((await posts()).map((post: any) => [post.room, post.text]), [['space-a', 'one'], ['space-a', 'two']]);
  assert.equal((await box(/^Message #design/).innerText()).trim(), '');
});
