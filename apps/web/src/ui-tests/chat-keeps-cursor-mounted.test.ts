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
        window.posts.push({ room: bare.split('/')[3], parent: body.parent_id, text: body.content.replace(/<[^>]*>/g, ''), files: body.file_ids, key: window.__deftLastPostKey });
        return new Promise((resolve) => window.answers.push((problem) => resolve(problem || { status: 201, body: { ...root, id: 'sent-' + window.posts.length, content: body.content, user_id: 'u-priya' } })));
      }
      if (bare === '/api/upload') { const id = window.nextFile; return { status: 201, body: { id, url: '/api/files/' + id, name: id + '.txt', type: 'text/plain', size: 9 } }; }
      if (bare === '/api/messages/space-a') return { body: { messages: [root] } };
      if (bare === '/api/messages/space-b') return { body: { messages: [] } };
      if (bare === '/api/messages/root-1/thread') return { body: { parent: root, replies: [] } };
      return server(method, bare);
    }; }`);
  await page.addScriptTag({ content: js });
  // A session that can be told apart: the key of a message is then stored for it, as in the app.
  await page.evaluate(() => localStorage.setItem('deft-access-token', (window as any).__deftAccessToken = `x.${btoa(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 's' }))}.x`));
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
    const closingAsks = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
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
    assert.equal(await closingAsks(), false, 'a text that was not sent yet is no message');

    await page.keyboard.press('Enter');
    await posted(3);
    await page.keyboard.type('gr');
    await answer({ status: 403, body: { error: 'You cannot post here', code: 'FORBIDDEN' } });
    await page.getByRole('alert').filter({ hasText: 'You cannot post here' }).waitFor();
    assert.equal(await closingAsks(), true, 'it failed and is in the box');
    await page.keyboard.type('!');
    assert.equal((await input.innerText()).trim().replace(/\n+/g, '|'), 'gt third|gr!');

    await page.keyboard.press('Enter');
    await posted(4);
    await answer('network-error');
    await page.getByRole('alert').filter({ hasText: 'Deft could not be reached. Try again. Your draft' }).waitFor();
    assert.equal((await input.innerText()).trim().replace(/\n+/g, '|'), 'gt third|gr!');
    await page.keyboard.press('Enter');
    await posted(5);
    await answer();
    assert.equal(await closingAsks(), false, 'everything was sent');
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
      await page.evaluate((next: string) => { (window as any).nextFile = next; }, id);
      await page.locator('input[type=file]').nth(where === 'chat' ? 0 : -1).setInputFiles({ name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('a plan') });
      await page.getByText(`${id}.txt`).waitFor();
    };
    const send = async (words: string) => { await input.click(); await page.keyboard.type(words); await page.keyboard.press('Enter'); };
    const removeQuote = page.getByRole('button', { name: 'Remove quote' });
    const quote = async () => {
      await page.getByText('Launch is Friday').first().hover();
      await page.getByRole('button', { name: 'More message actions' }).first().click();
      await page.getByRole('menuitem', { name: 'Quote' }).click();
      await removeQuote.waitFor();
    };
    await send('one');
    await posted(1);
    await send('two');
    await attach('file-1');
    if (where === 'chat') await quote();
    await answer();
    await posted(2);
    await answer();
    assert.equal(await page.getByText('file-1.txt').count(), 1, 'still there for the next one');
    await send('three');
    await posted(3);
    if (where === 'chat') {
      // A quote leaves the box with the message it was sent with, also with one that waits; another one is then free to choose.
      await answer();
      await send('four');
      await posted(4);
      await quote();
      await send('five');
      assert.equal(await removeQuote.count(), 0);
      await quote();
      await answer();
      await posted(5);
      await answer();
      assert.equal(await removeQuote.count(), 1);
    }
    const quoted = where === 'chat' ? 'Person 00Launch is Friday' : '';
    assert.deepEqual((await posts()).map((post: any) => [post.text, post.files]), [
      ['one', []], ['two', []], [`${quoted}three`, ['file-1']], ...(where === 'chat' ? [['four', []], [`${quoted}five`, []]] : []),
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

test('a reply from a thread that was closed and opened again waits for the one before it', async (t) => {
  const { page, box, posts, posted, answer } = await open(t);
  const reply = async (words: string) => {
    await page.getByRole('button', { name: /1 thread reply/ }).click();
    await box(/^Reply/).click();
    await page.keyboard.type(words);
    await page.keyboard.press('Enter');
  };
  await box(/^Message #general/).waitFor();
  await reply('one');
  await posted(1);
  await page.keyboard.press('Escape');
  await box(/^Reply/).waitFor({ state: 'detached' });
  await reply('two');
  await page.waitForTimeout(150);
  assert.equal((await posts()).length, 1);
  await answer();
  await posted(2);
  await answer();
  assert.deepEqual((await posts()).map((post: any) => [post.parent, post.text]), [['root-1', 'one'], ['root-1', 'two']]);
});

/** A thread's box: opened, closed, written in, and its files. */
const threadOf = ({ page, box }: any) => {
  const input = box(/^Reply/);
  return {
    input,
    open: async () => { await page.getByRole('button', { name: /1 thread reply/ }).click(); await input.waitFor(); },
    close: async () => { await page.keyboard.press('Escape'); await input.waitFor({ state: 'detached' }); },
    reply: async (words: string) => { await input.click(); await page.keyboard.type(words); await page.keyboard.press('Enter'); },
    attach: async (id: string) => {
      await page.evaluate((next: string) => { (window as any).nextFile = next; }, id);
      await page.locator('input[type=file]').last().setInputFiles({ name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('a plan') });
      await page.getByText(`${id}.txt`).waitFor();
    },
    lines: async () => (await input.innerText()).trim().split(/\n+/),
    files: async () => (await page.getByText(/^f\d\.txt$/).allInnerTexts()).map((name: string) => name.slice(0, 2)),
  };
};

test('thread: a waiting reply has the files that were in the box when Send was pressed, and they come back with it, also to a thread opened again', async (t) => {
  const b = await open(t);
  const thread = threadOf(b);
  await b.box(/^Message #general/).waitFor();
  await thread.open();
  await thread.reply('one');
  await thread.attach('f1');
  await thread.reply('two');
  assert.deepEqual(await thread.files(), [], 'it left the box at once');
  await thread.attach('f2');
  await b.answer();
  await b.posted(2);
  assert.deepEqual((await b.posts())[1].files, ['f1']);
  assert.deepEqual(await thread.files(), ['f2']);
  await thread.reply('three');
  await thread.attach('f3');
  await thread.close();
  await b.answer({ status: 403, body: { error: 'You cannot post here', code: 'FORBIDDEN' } });
  await thread.open();
  await b.page.getByRole('alert').filter({ hasText: 'You cannot post here' }).waitFor();
  assert.deepEqual([await thread.lines(), await thread.files()], [['two', 'three'], ['f1', 'f2', 'f3']]);
});

test('thread: the same reply sent twice is two replies when the first answer is lost, and one sent again after a failure keeps its key', async (t) => {
  const b = await open(t);
  const thread = threadOf(b);
  await b.box(/^Message #general/).waitFor();
  await thread.open();
  await thread.reply('Ok');
  await b.posted(1);
  await thread.close();
  await thread.open();
  await thread.reply('Ok');
  await b.answer('network-error');
  await b.posted(2);
  await b.answer();
  assert.deepEqual(await thread.lines(), ['Ok'], 'the first is back');
  await thread.close();
  await thread.open();
  await thread.input.press('Enter');
  await b.posted(3);
  await b.answer();
  await thread.close();
  await thread.open();
  await thread.reply('Ok');
  await b.posted(4);
  const keys = (await b.posts()).map((post: any) => post.key);
  assert.equal(keys[2], keys[0], 'sent again');
  assert.equal(new Set(keys).size, 3, 'the others are new replies');
});

test('thread: a reply that is never answered ends after a minute, and is back with its key', async (t) => {
  const b = await open(t);
  const thread = threadOf(b);
  await b.box(/^Message #general/).waitFor();
  await thread.open();
  await b.page.clock.install();
  await thread.reply('one');
  await b.posted(1);
  await b.page.clock.fastForward(61_000);
  await b.page.getByRole('alert').filter({ hasText: 'The server did not answer.' }).waitFor();
  assert.deepEqual(await thread.lines(), ['one']);
  await thread.input.press('Enter');
  await b.posted(2);
  const [first, again] = await b.posts();
  assert.equal(again.key, first.key);
});

for (const where of ['chat', 'thread'] as const) {
  test(`${where}: Send pressed twice before the screen was drawn again sends the file once, and no empty message`, async (t) => {
    const b = await open(t);
    const thread = threadOf(b);
    const input = where === 'chat' ? b.box(/^Message #general/) : thread.input;
    await b.box(/^Message #general/).waitFor();
    if (where === 'thread') await thread.open();
    await b.page.evaluate(() => { (window as any).nextFile = 'f1'; });
    await b.page.locator('input[type=file]').nth(where === 'chat' ? 0 : -1).setInputFiles({ name: 'plan.txt', mimeType: 'text/plain', buffer: Buffer.from('a plan') });
    await b.page.getByText('f1.txt').waitFor();
    await input.click();
    await b.page.keyboard.type('one');
    await input.evaluate((el: Element) => {
      for (let press = 0; press < 2; press += 1) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
    });
    await b.posted(1);
    await b.page.keyboard.type('two');
    if (where === 'chat') assert.equal(await b.page.locator('[data-sending]').count(), 1);
    await b.answer();
    await b.page.waitForTimeout(150);
    assert.deepEqual((await b.posts()).map((post: any) => [post.text, post.files]), [['one', ['f1']]]);
    assert.equal((await input.innerText()).trim(), 'two');
    assert.equal(await b.page.getByRole('alert').filter({ hasText: /\S/ }).count(), 0);
  });
}

test('thread: closed and opened again, it shows the reply accepted meanwhile without a live event, once', async (t) => {
  const b = await open(t);
  const thread = threadOf(b);
  await b.box(/^Message #general/).waitFor();
  await thread.open();
  await thread.reply('Agreed then');
  await b.posted(1);
  await thread.close();
  await thread.open();
  await thread.input.click();
  await b.page.keyboard.type('ne');
  await b.answer();
  const reply = b.page.locator('.message-content').filter({ hasText: 'Agreed then' });
  await reply.waitFor();
  await b.page.keyboard.type('xt');
  await b.page.evaluate((root: any) => (window as any).__deftDeliver('message:new', { ...root, id: 'sent-1', parent_id: 'root-1', content: 'Agreed then', user_id: 'u-priya' }), ROOT);
  await b.page.waitForTimeout(100);
  assert.equal(await reply.count(), 1);
  assert.deepEqual(await thread.lines(), ['next']);
});
