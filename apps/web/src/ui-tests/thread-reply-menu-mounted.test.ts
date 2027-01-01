/**
 * CI only (a browser). The menu of a reply in a thread does what the menu of a message in the room does: edit, delete
 * with the same question, the first emoji, and the rest; by keyboard, with a mouse and on a phone. Struck-through words
 * and `/remind` in the real chat page too. Only the network, socket and session are replaced; made-up people.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forwardedMarkdown } from '../lib/forwarded-answer';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { tapFaults } from '../../test/mounted/tap-area';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

let browser: any;
let js = '';
let css = '';
before(async () => {
  const result = await build({
    stdin: { contents: `import './test/mounted/defty-chat-harness';
import { createRoot } from 'react-dom/client';
import { Editor } from '@tiptap/core';
import { StarterKitWithOwnClasses } from '@deft/doc-schema/own-classes';
import { editBoxHint, handleEditBoxKeyDown, isSelectionInCode } from './src/components/message-edit-box';
import { Toasts } from './src/components/toast';
import { SavedMessages } from './src/components/saved-messages';
import { unsavedNow } from './src/lib/unsaved-changes';
window.__unsaved = unsavedNow;
window.__editBoxUnit = { Editor, StarterKitWithOwnClasses, editBoxHint, handleEditBoxKeyDown, isSelectionInCode };
const column = document.createElement('div'); document.body.appendChild(column); createRoot(column).render(<Toasts />);
const beside = document.createElement('div'); document.body.appendChild(beside); window.__openSaved = () => createRoot(beside).render(<SavedMessages onClose={() => {}} />);`, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"' }, banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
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
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

// The thread under m1: Priya (signed in) wrote r1, Lee wrote r2.
const SERVER = `(() => {
  const at = (s) => new Date(Date.UTC(2026, 9, 22, 10, 0, s)).toISOString();
  const message = (id, user, name, content, s, more = {}) => ({ id, space_id: 's1', content, user_id: user, user_name: name, user_kind: 'human', user_avatar: null,
    is_deleted: false, is_pinned: false, edited_at: null, created_at: at(s), reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], ...more });
  const root = message('m1', 'u-lee', 'Lee Moreau', '<p>Meet <s>Monday</s> Tuesday</p>', 0, { reply_count: 2, latest_reply_at: at(2) });
  const later = message('m2', 'u-priya', 'Priya Shah', '<p>I will write</p>', 3);
  const replies = [
    message('r1', 'u-priya', 'Priya Shah', '<p>I will <s>call</s> write</p>', 1, { parent_id: 'm1' }),
    message('r2', 'u-lee', 'Lee Moreau', '<p>Thanks, see you there</p>', 2, { parent_id: 'm1' }),
  ];
  window.__answers = {};
  window.__deftApiOverride = (method, path) => {
    const own = window.__answers[method + ' ' + path];
    if (own) return own;
    if (method === 'GET' && path === '/api/messages/s1') return { body: { messages: [root, later] } };
    if (method === 'GET' && path === '/api/messages/m1/thread') return { body: { parent: root, replies } };
    return undefined;
  };
})();`;

async function open({ phone = false, thread = true, theme = 'light' as 'light' | 'dark', height = 0, onDocument = false, second = false } = {}) {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: phone ? 390 : 1440, height: height || (phone ? 844 : 900) }, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript('globalThis.__name = (value) => value;');
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) }));
  await page.goto(`http://127.0.0.1/chat?space=s1${thread ? '&thread=m1' : ''}`);
  await page.evaluate(SERVER);
  if (second) await page.evaluate(() => { (window as any).__secondSpace = true; });
  if (onDocument) await page.evaluate(() => { (window as any).__deftOnDocument = true; });
  await page.addScriptTag({ content: js });
  await (thread ? reply(page, 'r2') : page.locator('[data-message-id="m1"]')).waitFor();
  return { page, errors, close: () => context.close() };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

const reply = (page: any, id: string) => page.locator(`[data-thread-reply="${id}"]`);
const menuOf = (page: any) => page.getByRole('menu', { name: 'More message actions' });
const openMenu = async (page: any, id: string) => {
  await reply(page, id).getByRole('button', { name: 'More message actions' }).click();
  await menuOf(page).waitFor();
};
const pick = (page: any, name: string) => menuOf(page).getByRole('menuitem', { name, exact: true }).click();
const calls = (page: any, method: string): Promise<string[]> => page.evaluate((method: string) =>
  (window as any).__deftApiCalls.filter((call: any) => call.method === method).map((call: any) => call.path), method);
const deliver = (page: any, event: string, payload: unknown) => page.evaluate(([event, payload]: [string, unknown]) => (window as any).__deftDeliver(event, payload), [event, payload]);

const ALL = ['React', 'Edit', 'Create task', 'Save for later', 'Copy link', 'Quote', 'Forward', 'Save to Knowledge', 'Remind me', 'Delete'];

test('the writer has the whole menu; another person has it without Edit and Delete', async () => {
  const { page, errors, close } = await open();
  try {
    await openMenu(page, 'r1');
    assert.deepEqual((await menuOf(page).getByRole('menuitem').allInnerTexts()).map((text: string) => text.trim()), ALL);
    await page.keyboard.press('Escape');
    await menuOf(page).waitFor({ state: 'detached' });
    await openMenu(page, 'r2');
    assert.deepEqual((await menuOf(page).getByRole('menuitem').allInnerTexts()).map((text: string) => text.trim()), ALL.filter((name) => name !== 'Edit' && name !== 'Delete'));
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

/** What the question before logging out counts now. */
const EARLIER_WAITS = 'Your edit to the earlier message is not saved. Edit that message again to go on with it.';
const unsaved = (page: any): Promise<unknown[]> => page.evaluate(() => (window as any).__unsaved());

for (const phone of [false, true]) {
  test(`${phone ? 'phone' : 'laptop'}: edit saves the reply; Escape leaves the box and not the thread; a refusal keeps the text`, async () => {
    const { page, errors, close } = await open({ phone });
    try {
      if (phone) { await openMenu(page, 'r1'); assert.deepEqual(await tapFaults(menuOf(page).getByRole('menuitem')), []); await page.keyboard.press('Escape'); }
      await openMenu(page, 'r1');
      await pick(page, 'Edit');
      const box = reply(page, 'r1').getByRole('textbox', { name: 'Edit message' });
      await box.waitFor();
      assert.equal(await box.locator('s').innerText(), 'call');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
      await page.keyboard.press('Escape');
      await box.waitFor({ state: 'detached' });
      await reply(page, 'r1').waitFor();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More message actions');

      await openMenu(page, 'r1');
      await pick(page, 'Edit');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
      await page.evaluate(() => { (window as any).__answers['PATCH /api/messages/r1'] = { status: 403, body: { error: 'Forbidden', code: 'FORBIDDEN' } }; });
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await reply(page, 'r1').getByRole('alert').getByText('Forbidden').waitFor();
      assert.match(await box.innerText(), /write to them/);
      assert.deepEqual(await unsaved(page), [{ kind: 'edit' }], 'logging out asks first');
      await page.evaluate(() => { delete (window as any).__answers['PATCH /api/messages/r1']; });
      await reply(page, 'r1').getByRole('button', { name: 'Save message' }).click();
      await box.waitFor({ state: 'detached' });
      assert.deepEqual(await unsaved(page), []);
      assert.deepEqual(await page.evaluate(() => (window as any).__deftLastPatch), { content: '<p>I will <s>call</s> write to them</p>' });
      await deliver(page, 'message:edited', { id: 'r1', space_id: 's1', content: '<p>I will write to them</p>', edited_at: '2026-10-22T10:05:00.000Z' });
      await reply(page, 'r1').getByText('I will write to them').waitFor();
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${phone ? 'phone' : 'laptop'}: delete asks first, then the reply reads as deleted and is not counted; a refusal brings it back`, async () => {
    const { page, errors, close } = await open({ phone });
    try {
      await page.getByText('2 replies', { exact: true }).waitFor();
      await openMenu(page, 'r1');
      await pick(page, 'Delete');
      const dialog = page.getByRole('dialog', { name: 'Delete message' });
      await dialog.getByText("Delete this message? This can't be undone.").waitFor();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      assert.deepEqual(await calls(page, 'DELETE'), []);

      await page.evaluate(() => { (window as any).__answers['DELETE /api/messages/r1'] = { status: 500, body: {} }; });
      await openMenu(page, 'r1');
      await pick(page, 'Delete');
      await dialog.getByRole('button', { name: 'Delete' }).click();
      await page.getByText("Couldn't delete the message. Try again.").waitFor();
      await reply(page, 'r1').locator('s').waitFor();

      await page.evaluate(() => { delete (window as any).__answers['DELETE /api/messages/r1']; });
      await openMenu(page, 'r1');
      await pick(page, 'Delete');
      await dialog.getByRole('button', { name: 'Delete' }).click();
      await reply(page, 'r1').getByText('This message was deleted').waitFor();
      await page.getByText("Couldn't delete the message. Try again.").waitFor({ state: 'detached' });
      await page.getByText('1 reply', { exact: true }).waitFor();
      assert.equal(await reply(page, 'r1').getByRole('button', { name: 'More message actions' }).count(), 0);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });
}

test('thread: an edit that failed in it is asked about no more once the person deleted its first message, which was gone already', async () => {
  const { page, errors, close } = await open({ thread: false });
  const root = page.locator('[data-message-id="m2"]');
  try {
    await page.evaluate(() => {
      const row = (id: string, more: object) => ({ id, space_id: 's1', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null, is_deleted: false, is_pinned: false, edited_at: null,
        created_at: '2026-10-22T10:00:03.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], ...more });
      const gone = { status: 404, body: { error: 'Message not found', code: 'NOT_FOUND' } };
      Object.assign((window as any).__answers, {
        'GET /api/messages/m2/thread': { body: { parent: row('m2', { content: '<p>I will write</p>' }), replies: [row('r9', { parent_id: 'm2', content: '<p>Fine</p>' })] } },
        'PATCH /api/messages/r9': { status: 500, body: { error: 'Unavailable' } },
        'DELETE /api/messages/m2': gone,
      });
    });
    await root.hover();
    await root.getByRole('button', { name: 'Reply', exact: true }).click();
    await openMenu(page, 'r9');
    await pick(page, 'Edit');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
    await page.keyboard.type(' by me');
    await page.keyboard.press('Enter');
    await reply(page, 'r9').getByRole('alert').waitFor();
    await page.getByRole('button', { name: 'Close thread' }).click();
    await reply(page, 'r9').waitFor({ state: 'detached' });
    assert.deepEqual(await unsaved(page), [{ kind: 'edit' }]);
    await root.hover();
    await root.getByRole('button', { name: 'More message actions' }).click();
    await pick(page, 'Delete');
    await page.getByRole('dialog', { name: 'Delete message' }).getByRole('button', { name: 'Delete' }).click();
    await page.waitForFunction(() => (window as any).__deftApiCalls.some((call: any) => call.method === 'DELETE' && call.path === '/api/messages/m2'));
    await page.waitForTimeout(100);
    assert.deepEqual(await unsaved(page), []);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a save that ends while another thread is open leaves the edit that waits there alone', async () => {
  const { page, errors, close } = await open({ thread: true, second: true });
  const goTo = async (root: string, there: string) => {
    await page.locator(`[data-message-id="${root}"]`).hover();
    await page.locator(`[data-message-id="${root}"]`).getByRole('button', { name: 'Reply', exact: true }).click();
    await reply(page, there).waitFor();
  };
  const box = (id: string) => reply(page, id).getByRole('textbox', { name: 'Edit message' });
  const edit = async (id: string, words: string) => {
    await reply(page, id).hover();
    await reply(page, id).getByRole('button', { name: 'More message actions' }).click();
    await pick(page, 'Edit');
    await box(id).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
    await page.keyboard.type(words);
  };
  try {
    await page.evaluate(() => {
      const priya = { user_id: 'u-priya', user_name: 'Priya Shah', space_id: 's1', user_kind: 'human', user_avatar: null, is_deleted: false, is_pinned: false, edited_at: null,
        created_at: '2026-10-22T10:00:03.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] };
      const w = window as any;
      w.__answers['GET /api/messages/m2/thread'] = { body: { parent: { ...priya, id: 'm2', content: '<p>I will write</p>' }, replies: [{ ...priya, id: 'r9', parent_id: 'm2', content: '<p>Fine</p>' }] } };
      w.__answers['PATCH /api/messages/r1'] = new Promise((resolve) => { w.__answerPatch = resolve; });
    });
    await goTo('m2', 'r9');
    await edit('r9', ' by me');
    await goTo('m1', 'r1');
    await edit('r1', ' to them');
    await page.keyboard.press('Enter');
    await goTo('m2', 'r9');
    await box('r9').getByText('Fine by me').waitFor();
    await page.evaluate(() => (window as any).__answerPatch({ status: 200, body: {} }));
    await page.waitForFunction(() => (window as any).__unsaved().length === 0);
    await page.waitForTimeout(100);
    await box('r9').getByText('Fine by me').waitFor();
    await goTo('m1', 'r1');
    assert.equal(await box('r1').count(), 0, 'the saved one is over');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('room: an edit that was opened and not changed is over once the person goes to another room', async () => {
  const { page, errors, close } = await open({ second: true });
  const goTo = (space: string) => page.evaluate((id: string) => { history.pushState(null, '', `/chat?space=${id}`); dispatchEvent(new PopStateEvent('popstate')); }, space);
  const message = page.locator('[data-message-id="m2"]'), box = message.getByRole('textbox', { name: 'Edit message' });
  try {
    await page.evaluate(() => {
      (window as any).__answers['GET /api/messages/s2'] = { body: { messages: [{ id: 'n1', space_id: 's2', user_id: 'u-lee', user_name: 'Lee Moreau', user_kind: 'human', user_avatar: null, content: '<p>Welcome</p>', is_deleted: false, is_pinned: false,
        edited_at: null, created_at: '2026-10-22T10:00:03.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] }] } };
    });
    await message.hover();
    await message.getByRole('button', { name: 'More message actions' }).click();
    await pick(page, 'Edit');
    await box.waitFor();
    await goTo('s2');
    await page.locator('[data-message-id="n1"]').waitFor();
    await goTo('s1');
    await message.waitFor();
    assert.equal(await box.count(), 0);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

for (const place of ['room', 'thread'] as const) {
  for (const heard of ['at once', 'when the connection is back'] as const) test(`${place}: an edit that failed is asked about no more once its message is deleted, heard ${heard}`, async () => {
    const id = place === 'thread' ? 'r1' : 'm2';
    const { page, errors, close } = await open({ thread: place === 'thread' });
    try {
      const message = place === 'thread' ? reply(page, id) : page.locator(`[data-message-id="${id}"]`);
      await message.hover();
      await message.getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
      await page.evaluate((path: string) => { (window as any).__answers[path] = { status: 500, body: { error: 'Unavailable' } }; }, `PATCH /api/messages/${id}`);
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await message.getByRole('alert').waitFor();
      assert.deepEqual(await unsaved(page), [{ kind: 'edit' }]);
      if (place === 'thread') {
        await deliver(page, 'message:deleted', { id: 'm1', space_id: 's1', parent_id: null });
        await page.getByText('This message was deleted').first().waitFor();
        assert.deepEqual(await unsaved(page), [{ kind: 'edit' }], 'the thread is open, and its edit can still be saved');
      }
      if (heard === 'at once') await deliver(page, 'message:deleted', { id, space_id: 's1', parent_id: place === 'thread' ? 'm1' : null });
      else {
        await page.evaluate(([path, gone]: string[]) => {
          const w = window as any, { body } = w.__deftApiOverride('GET', path);
          const list = body.replies ? 'replies' : 'messages';
          w.__answers[`GET ${path}`] = { body: { ...body, [list]: body[list].map((row: any) => (row.id === gone ? { ...row, content: '', is_deleted: true } : row)) } };
          w.__deftDeliver('disconnect', 'transport close');
          w.__deftDeliver('connect');
          w.__deftDeliver('presence:init', []);
        }, [place === 'thread' ? '/api/messages/m1/thread' : '/api/messages/s1', id]);
      }
      await message.getByRole('textbox', { name: 'Edit message' }).waitFor({ state: 'detached' });
      assert.deepEqual(await unsaved(page), []);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit that failed is still asked about in another ${place}, where it waits with its words`, async () => {
    const id = place === 'thread' ? 'r1' : 'm2';
    const { page, errors, close } = await open({ thread: place === 'thread', second: true });
    /** Opens a thread with the button of its message, or a room as a link does. */
    const goTo = async (to: string) => {
      if (place === 'room') return page.evaluate((space: string) => { history.pushState(null, '', `/chat?space=${space}`); dispatchEvent(new PopStateEvent('popstate')); }, to);
      const root = page.locator(`[data-message-id="${to}"]`);
      await root.hover();
      await root.getByRole('button', { name: 'Reply', exact: true }).click();
    };
    const [here, there] = place === 'thread' ? ['m1', 'm2'] : ['s1', 's2'];
    try {
      await page.evaluate(() => {
        const [lee, priya] = [{ user_id: 'u-lee', user_name: 'Lee Moreau' }, { user_id: 'u-priya', user_name: 'Priya Shah' }];
        const row = (id: string, more: object) => ({ id, space_id: 's1', user_kind: 'human', user_avatar: null, is_deleted: false, is_pinned: false, edited_at: null,
          created_at: '2026-10-22T10:00:03.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [], ...more });
        Object.assign((window as any).__answers, {
          'GET /api/messages/m2/thread': { body: { parent: row('m2', { ...priya, content: '<p>I will write</p>' }), replies: [row('r9', { ...lee, parent_id: 'm2', content: '<p>Fine</p>' })] } },
          'GET /api/messages/s2': { body: { messages: [row('n1', { ...lee, space_id: 's2', content: '<p>Welcome</p>' })] } },
        });
      });
      const message = place === 'thread' ? reply(page, id) : page.locator(`[data-message-id="${id}"]`);
      const other = place === 'thread' ? reply(page, 'r9') : page.locator('[data-message-id="n1"]');
      await message.hover();
      await message.getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
      await page.evaluate((path: string) => { (window as any).__answers[path] = { status: 500, body: { error: 'Unavailable' } }; }, `PATCH /api/messages/${id}`);
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await message.getByRole('alert').waitFor();
      await goTo(there!);
      await other.waitFor();
      await message.waitFor({ state: 'detached' });
      assert.deepEqual(await unsaved(page), [{ kind: 'edit' }], 'it waits in the first one');
      await goTo(here!);
      const box = message.getByRole('textbox', { name: 'Edit message' });
      await box.getByText('write to them').waitFor();
      assert.deepEqual(await unsaved(page), [{ kind: 'edit' }]);
      await message.getByRole('button', { name: 'Cancel editing' }).click();
      await box.waitFor({ state: 'detached' });
      assert.deepEqual(await unsaved(page), []);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  for (const when of ['typed', 'failed', 'on its way, then failed', 'on its way, then saved'] as const) {
    test(`${place}: an edit (${when}) goes on when the ${place === 'thread' ? 'thread' : 'chat page'} was closed and is open again`, async () => {
      const { page, errors, close, id, box } = await openEdit({ held: when.startsWith('on its way') });
      const message = box.locator('xpath=ancestor::*[@data-thread-reply or @data-message-id][1]');
      const closingAsks = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
      try {
        if (when === 'failed') await page.evaluate((path: string) => { (window as any).__answers[path] = { status: 500, body: { error: 'Unavailable' } }; }, `PATCH /api/messages/${id}`);
        await page.keyboard.type(' to them');
        if (when !== 'typed') await page.keyboard.press('Enter');
        if (when === 'failed') await message.getByRole('alert').waitFor();
        if (place === 'thread') await page.getByRole('button', { name: 'Close thread' }).click();
        else await page.evaluate(() => (window as any).__deftLeaveChat());
        await box.waitFor({ state: 'detached' });
        assert.equal(await closingAsks(), when === 'failed');
        assert.deepEqual(await unsaved(page), when === 'typed' ? [] : [{ kind: 'edit' }]);
        if (when.startsWith('on its way')) {
          await page.evaluate((status: number) => (window as any).__answerPatch({ status, body: {} }), when.endsWith('saved') ? 200 : 500);
          if (when.endsWith('failed')) await page.getByRole('alert').filter({ hasText: 'Your edit was not saved. It is still open where you left it.' }).waitFor();
          assert.deepEqual(await unsaved(page), when.endsWith('saved') ? [] : [{ kind: 'edit' }]);
        }

        if (place === 'thread') await page.getByRole('button', { name: /2 thread replies/ }).click();
        else await page.evaluate(() => (window as any).__deftBackToChat());
        await (place === 'thread' ? reply(page, 'r2') : page.locator('[data-message-id="m1"]')).waitFor();
        if (when.endsWith('saved')) {
          assert.equal(await box.count(), 0);
          return;
        }
        await box.getByText('write to them').waitFor();
        assert.equal(await message.getByRole('alert').count(), when === 'typed' ? 0 : 1);
        await message.getByRole('button', { name: 'Cancel editing' }).click();
        await box.waitFor({ state: 'detached' });
        assert.equal(await closingAsks(), false);
        assert.deepEqual(errors, []);
      } finally { await close(); }
    });
  }

  if (place === 'thread') test('thread: after a save the keyboard goes back to the menu button, also when the thread was closed and opened again meanwhile', async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Close thread' }).click();
      await box.waitFor({ state: 'detached' });
      await page.getByRole('button', { name: /2 thread replies/ }).click();
      await box.click();
      await page.evaluate(() => (window as any).__answerPatch({ status: 200, body: {} }));
      await box.waitFor({ state: 'detached' });
      await page.waitForFunction((which: string) => document.activeElement?.matches(`[data-thread-reply="${which}"] [data-reply-more]`), id);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  for (const closed of [false, true]) test(`${place}: an edit goes on with what was typed while its save was on its way${closed ? ', also when it was closed meanwhile' : ''}`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await page.keyboard.type(' today');
      if (closed) await page.evaluate(() => (window as any).__deftLeaveChat());
      await page.evaluate(() => (window as any).__answerPatch({ status: 200, body: {} }));
      if (closed) {
        await page.evaluate(() => (window as any).__deftBackToChat());
        if (place === 'thread') await page.getByRole('button', { name: /2 thread replies/ }).click();
      }
      await box.getByText('write to them today').waitFor();
      assert.deepEqual(await unsaved(page), []);
      assert.equal(await page.getByText('This message was changed somewhere else meanwhile.').count(), 0, 'its own save, not heard of yet');
      await box.click();
      await page.keyboard.press('Enter');
      await box.waitFor({ state: 'detached' });
      assert.match((await patches(page)).content, /to them today<\/p>$/);
      assert.deepEqual(await calls(page, 'PATCH'), [`/api/messages/${id}`, `/api/messages/${id}`]);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit saved again while its save is on its way is sent after that one, and not twice with the same words`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.type(' today');
      await page.keyboard.press('Enter');
      assert.deepEqual(await calls(page, 'PATCH'), [`/api/messages/${id}`]);
      await page.evaluate(() => (window as any).__answerPatch({ status: 200, body: {} }));
      await box.waitFor({ state: 'detached' });
      assert.deepEqual(await calls(page, 'PATCH'), [`/api/messages/${id}`, `/api/messages/${id}`]);
      assert.match((await patches(page)).content, /to them today<\/p>$/);
      assert.deepEqual(await unsaved(page), []);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit that began anew while a save is on its way waits for that one too, and the browser asks before it is lost`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    const message = place === 'thread' ? reply(page, id) : page.locator(`[data-message-id="${id}"]`);
    const closingAsks = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      const { content } = await patches(page);
      await page.keyboard.press('Escape');
      await box.waitFor({ state: 'detached' });
      await message.hover();
      await message.getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await box.waitFor();
      // The live word of the save that was left on its way.
      await deliver(page, 'message:edited', { id, space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content, edited_at: '2026-10-22T10:05:00.000Z', metadata: null });
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
      assert.equal(await closingAsks(), false);
      await page.keyboard.type(' today');
      await page.keyboard.press('Enter');
      assert.equal(await closingAsks(), true, 'it was not sent yet');
      assert.equal(await page.getByText('This message was changed somewhere else meanwhile.').count(), 0);
      assert.deepEqual(await calls(page, 'PATCH'), [`/api/messages/${id}`]);
      await page.evaluate(() => (window as any).__answerPatch({ status: 200, body: {} }));
      await box.waitFor({ state: 'detached' });
      assert.match((await patches(page)).content, / today<\/p>$/);
      assert.equal(await closingAsks(), false);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: the words of a save that is on its way are not sent again from a box that was opened anew`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    const message = place === 'thread' ? reply(page, id) : page.locator(`[data-message-id="${id}"]`);
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Escape');
      await box.waitFor({ state: 'detached' });
      await message.hover();
      await message.getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await box.waitFor();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      assert.deepEqual(await unsaved(page), [{ kind: 'edit' }]);
      await page.evaluate(() => (window as any).__answerPatch({ status: 200, body: {} }));
      await box.waitFor({ state: 'detached' });
      assert.deepEqual(await calls(page, 'PATCH'), [`/api/messages/${id}`]);
      assert.deepEqual(await unsaved(page), []);
      assert.equal(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit on its way whose message is gone does not wait for anybody`, async () => {
    const { page, errors, close } = await openEdit({ held: true });
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await page.evaluate(() => (window as any).__deftLeaveChat());
      await page.evaluate(() => (window as any).__answerPatch({ status: 404, body: { error: 'Message not found', code: 'NOT_FOUND' } }));
      await page.getByRole('alert').filter({ hasText: 'Your edit was not saved. The message is no longer there.' }).waitFor();
      assert.deepEqual(await unsaved(page), []);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit says when the message was changed somewhere else meanwhile, and not because of its own save`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    const said = page.getByText('This message was changed somewhere else meanwhile. Saving replaces that.');
    const edited = (content: string) => deliver(page, 'message:edited', { id, space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content, edited_at: '2026-10-22T10:05:00.000Z', metadata: null });
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await edited((await patches(page)).content);
      await page.waitForTimeout(100);
      assert.equal(await said.count(), 0);
      await edited('<p>From the phone</p>');
      await said.waitFor();
      await box.getByText('to them').waitFor();
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit says when the words of before an earlier edit were brought back meanwhile`, async () => {
    const { page, errors, close, id, box } = await openEdit();
    const message = place === 'thread' ? reply(page, id) : page.locator(`[data-message-id="${id}"]`);
    const said = page.getByText('This message was changed somewhere else meanwhile. Saving replaces that.');
    const edited = (content: string) => deliver(page, 'message:edited', { id, space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content, edited_at: '2026-10-22T10:05:00.000Z', metadata: null });
    const before = place === 'thread' ? '<p>I will <s>call</s> write</p>' : '<p>I will write</p>';
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await box.waitFor({ state: 'detached' });
      await edited((await patches(page)).content);
      await message.getByText('to them').waitFor();
      await message.hover();
      await message.getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await box.waitFor();
      assert.equal(await said.count(), 0);
      await edited(before);
      await said.waitFor();
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit whose message is gone says so, stays to be read, and is not asked about`, async () => {
    const { page, errors, close, id, box } = await openEdit();
    try {
      await page.evaluate((path: string) => { (window as any).__answers[path] = { status: 404, body: { error: 'Message not found', code: 'NOT_FOUND' } }; }, `PATCH /api/messages/${id}`);
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await page.getByRole('alert').filter({ hasText: 'Message not found' }).waitFor();
      await box.getByText('to them').waitFor();
      assert.deepEqual(await unsaved(page), []);
      assert.equal(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), false);
      await page.evaluate(() => { const w = window as any; w.__deftLeaveChat(); w.__deftBackToChat(); });
      await page.locator('[data-message-id="m1"]').waitFor();
      if (place === 'thread') { await page.getByRole('button', { name: /2 thread replies/ }).click(); await reply(page, 'r2').waitFor(); }
      assert.equal(await box.count(), 0);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit left on its way is told when it fails after another one was begun`, async () => {
    const { page, errors, close, box } = await openEdit({ held: true });
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await page.evaluate(() => { const w = window as any; w.__deftLeaveChat(); w.__deftBackToChat(); });
      if (place === 'thread') { await page.locator('[data-message-id="m1"]').waitFor(); await page.getByRole('button', { name: /2 thread replies/ }).click(); }
      await box.waitFor();
      await deliver(page, 'message:new', { id: 'own2', space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: '<p>One more thing</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null,
        is_deleted: false, is_pinned: false, edited_at: null, created_at: '2026-10-22T10:00:09.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
      const other = place === 'thread' ? reply(page, 'own2') : page.locator('[data-message-id="own2"]');
      await other.hover();
      await other.getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await other.getByRole('textbox', { name: 'Edit message' }).waitFor();
      await page.evaluate(() => (window as any).__answerPatch({ status: 500, body: { error: 'Unavailable' } }));
      await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).waitFor();
      assert.deepEqual(await unsaved(page), [{ kind: 'edit' }], 'its words wait, so they are asked about');
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  for (const how of ['only typed', 'failed', 'failed later'] as const) test(`${place}: the words of an edit (${how}) are there again after the edit of another message took its box`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: how !== 'only typed' });
    const message = (which: string) => (place === 'thread' ? reply(page, which) : page.locator(`[data-message-id="${which}"]`));
    const edit = async (which: string) => {
      await message(which).hover();
      await message(which).getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await message(which).getByRole('textbox', { name: 'Edit message' }).waitFor();
    };
    const fail = () => page.evaluate(() => (window as any).__answerPatch({ status: 500, body: { error: 'Unavailable' } }));
    try {
      await deliver(page, 'message:new', { id: 'own2', space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: '<p>One more thing</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null,
        is_deleted: false, is_pinned: false, edited_at: null, created_at: '2026-10-22T10:00:09.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
      await message('own2').waitFor();
      await page.keyboard.type(' to them');
      if (how !== 'only typed') await page.keyboard.press('Enter');
      if (how === 'failed') { await fail(); await message(id).getByRole('alert').waitFor(); }
      await edit('own2');
      assert.equal(await box.count(), 0);
      if (how === 'failed later') await fail();
      await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).waitFor();
      assert.deepEqual(await unsaved(page), how === 'only typed' ? [] : [{ kind: 'edit' }]);
      await edit(id);
      await box.getByText('to them').waitFor();
      assert.equal(await message(id).getByRole('alert').count(), how === 'only typed' ? 0 : 1, 'what failed still says so');
      assert.deepEqual(await unsaved(page), how === 'only typed' ? [] : [{ kind: 'edit' }]);
      // The other one had nothing typed into it: nothing is said, and it begins with its own words.
      await edit('own2');
      assert.equal((await message('own2').getByRole('textbox', { name: 'Edit message' }).innerText()).trim(), 'One more thing');
      await edit(id);
      await box.getByText('to them').waitFor();
      await box.press('Escape');
      await edit(id);
      assert.equal(await box.getByText('to them').count(), 0);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  for (const then of ['a third one is edited', 'the second one is closed'] as const) test(`${place}: a save that hangs keeps its words when ${then}`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    const message = (which: string) => (place === 'thread' ? reply(page, which) : page.locator(`[data-message-id="${which}"]`));
    const edit = async (which: string) => {
      await message(which).hover();
      await message(which).getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await message(which).getByRole('textbox', { name: 'Edit message' }).waitFor();
    };
    const fail = () => page.evaluate(() => (window as any).__answerPatch({ status: 500, body: { error: 'Unavailable' } }));
    try {
      for (const [own, at] of [['own2', '09'], ['own3', '10']]) await deliver(page, 'message:new', { id: own, space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: `<p>More in ${own}</p>`, user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null,
        is_deleted: false, is_pinned: false, edited_at: null, created_at: `2026-10-22T10:00:${at}.000Z`, reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
      await message('own3').waitFor();
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await edit('own2');
      if (then === 'a third one is edited') {
        await edit('own3');
        await fail();
        await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).waitFor();
        await edit(id);
        await box.getByText('to them').waitFor();
      } else {
        await message('own2').getByRole('textbox', { name: 'Edit message' }).press('Escape');
        await edit(id);
        await box.getByText('to them').waitFor();
        await fail();
        await message(id).getByRole('alert').filter({ hasText: 'Unavailable' }).waitFor();
        await box.getByText('to them').waitFor();
        assert.deepEqual(await unsaved(page), [{ kind: 'edit' }]);
      }
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: a second save of a message that waits for the first one says for itself how it went`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    const message = (which: string) => (place === 'thread' ? reply(page, which) : page.locator(`[data-message-id="${which}"]`));
    const edit = async (which: string) => {
      await message(which).hover();
      await message(which).getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await message(which).getByRole('textbox', { name: 'Edit message' }).waitFor();
    };
    // The save after this one waits for an answer of its own.
    const answer = (status: number) => page.evaluate(([path, code]: [string, number]) => {
      const w = window as any, now = w.__answerPatch;
      w.__answers[path] = new Promise((resolve) => { w.__answerPatch = resolve; });
      now({ status: code, body: {} });
    }, [`PATCH /api/messages/${id}`, status] as [string, number]);
    const sent = async (times: number) => { for (let i = 0; i < 100 && (await calls(page, 'PATCH')).length < times; i += 1) await page.waitForTimeout(50); };
    try {
      await deliver(page, 'message:new', { id: 'own2', space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: '<p>One more thing</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null,
        is_deleted: false, is_pinned: false, edited_at: null, created_at: '2026-10-22T10:00:09.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
      await message('own2').waitFor();
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await edit('own2');
      await edit(id);
      // Only looked at: its save is on its way, so nothing is said when the box goes on.
      await edit('own2');
      assert.equal(await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).count(), 0);
      await edit(id);
      await box.press('Control+End');
      await page.keyboard.type(' soon');
      await page.keyboard.press('Enter');
      await edit('own2');
      await answer(500);
      await sent(2);
      assert.match((await page.evaluate(() => (window as any).__deftLastPatch)).content, /to them soon/);
      assert.equal(await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).count(), 0, 'the newer words are on their way');
      await answer(200);
      await page.waitForFunction(() => (window as any).__unsaved().length === 0);
      assert.equal(await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).count(), 0);
      assert.equal((await calls(page, 'PATCH')).length, 2);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: the old words typed again while the newer ones are being saved wait too`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    const message = (which: string) => (place === 'thread' ? reply(page, which) : page.locator(`[data-message-id="${which}"]`));
    try {
      await deliver(page, 'message:new', { id: 'own2', space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: '<p>One more thing</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null,
        is_deleted: false, is_pinned: false, edited_at: null, created_at: '2026-10-22T10:00:09.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
      await message('own2').waitFor();
      await page.keyboard.type(' x');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Backspace');
      await message('own2').hover();
      await message('own2').getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).waitFor();
      await page.evaluate(() => (window as any).__answerPatch({ status: 200, body: {} }));
      await page.waitForFunction(() => (window as any).__unsaved().length === 0);
      await message(id).hover();
      await message(id).getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await box.waitFor();
      assert.doesNotMatch(await box.innerText(), / x$/);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: the first words typed again after a save that worked and one that failed wait too`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    const message = (which: string) => (place === 'thread' ? reply(page, which) : page.locator(`[data-message-id="${which}"]`));
    const answer = (status: number) => page.evaluate(([path, code]: [string, number]) => {
      const w = window as any, now = w.__answerPatch;
      w.__answers[path] = new Promise((resolve) => { w.__answerPatch = resolve; });
      now({ status: code, body: code === 200 ? {} : { error: 'Unavailable' } });
    }, [`PATCH /api/messages/${id}`, status] as [string, number]);
    try {
      await deliver(page, 'message:new', { id: 'own2', space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: '<p>One more thing</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null,
        is_deleted: false, is_pinned: false, edited_at: null, created_at: '2026-10-22T10:00:09.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
      await message('own2').waitFor();
      await page.keyboard.type(' x');
      await page.keyboard.press('Enter');
      await page.keyboard.type('y');
      await page.keyboard.press('Enter');
      await answer(200);
      for (let i = 0; i < 100 && (await calls(page, 'PATCH')).length < 2; i += 1) await page.waitForTimeout(50);
      await answer(500);
      await message(id).getByRole('alert').waitFor();
      for (let i = 0; i < 3; i += 1) await page.keyboard.press('Backspace');
      assert.doesNotMatch(await box.innerText(), / xy?$/);
      await message('own2').hover();
      await message('own2').getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      // The message says "... x" now, so the first words are a change that is not saved.
      await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).waitFor();
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit begun anew after two saves is not changed by the answer to the first of them`, async () => {
    const { page, errors, close, id, box } = await openEdit({ held: true });
    const message = (which: string) => (place === 'thread' ? reply(page, which) : page.locator(`[data-message-id="${which}"]`));
    const edit = async (which: string) => {
      await message(which).hover();
      await message(which).getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await message(which).getByRole('textbox', { name: 'Edit message' }).waitFor();
    };
    try {
      await deliver(page, 'message:new', { id: 'own2', space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: '<p>One more thing</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null,
        is_deleted: false, is_pinned: false, edited_at: null, created_at: '2026-10-22T10:00:09.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
      await message('own2').waitFor();
      await page.keyboard.type(' x');
      await page.keyboard.press('Enter');
      await page.keyboard.type('y');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Escape');
      await box.waitFor({ state: 'detached' });
      await edit(id);
      await page.evaluate(() => (window as any).__answerPatch({ status: 200, body: {} }));
      for (let i = 0; i < 100 && (await calls(page, 'PATCH')).length < 2; i += 1) await page.waitForTimeout(50);
      await page.waitForFunction(() => (window as any).__unsaved().length === 0);
      await edit('own2');
      await box.waitFor({ state: 'detached' });
      assert.equal(await page.getByRole('alert').filter({ hasText: EARLIER_WAITS }).count(), 0, 'nothing was typed in it');
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: words left over from an edit say when the message was changed somewhere else meanwhile`, async () => {
    const { page, errors, close, id, box } = await openEdit();
    const message = (which: string) => (place === 'thread' ? reply(page, which) : page.locator(`[data-message-id="${which}"]`));
    const edit = async (which: string) => {
      await message(which).hover();
      await message(which).getByRole('button', { name: 'More message actions' }).click();
      await pick(page, 'Edit');
      await message(which).getByRole('textbox', { name: 'Edit message' }).waitFor();
    };
    try {
      await deliver(page, 'message:new', { id: 'own2', space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: '<p>One more thing</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', user_avatar: null,
        is_deleted: false, is_pinned: false, edited_at: null, created_at: '2026-10-22T10:00:09.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: [] });
      await message('own2').waitFor();
      await page.keyboard.type(' to them');
      await edit('own2');
      await deliver(page, 'message:edited', { id, space_id: 's1', parent_id: place === 'thread' ? 'm1' : null, content: '<p>From the phone</p>', edited_at: '2026-10-22T10:05:00.000Z', metadata: null });
      await message(id).getByText('From the phone').waitFor();
      await edit(id);
      await box.getByText('to them').waitFor();
      const said = page.getByText('This message was changed somewhere else meanwhile. Saving replaces that.');
      await said.waitFor();
      await edit('own2');
      assert.equal(await said.count(), 0);
      await edit(id);
      await said.waitFor();
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  for (const status of [200, 404]) test(`${place}: an edit that failed is asked about no more once the person deleted the message, also without the live word of it (${status})`, async () => {
    const { page, errors, close, id, box } = await openEdit();
    const message = place === 'thread' ? reply(page, id) : page.locator(`[data-message-id="${id}"]`);
    try {
      await page.evaluate((path: string) => { (window as any).__answers[path] = { status: 500, body: { error: 'Unavailable' } }; }, `PATCH /api/messages/${id}`);
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await message.getByRole('alert').waitFor();
      assert.deepEqual(await unsaved(page), [{ kind: 'edit' }]);
      if (status !== 200) await page.evaluate((path: string) => { (window as any).__answers[path] = { status: 404, body: { error: 'Message not found', code: 'NOT_FOUND' } }; }, `DELETE /api/messages/${id}`);
      // Saving it with nothing left in it offers to delete it.
      await box.click();
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Delete');
      await page.keyboard.press('Enter');
      await page.getByRole('dialog', { name: 'Delete message' }).getByRole('button', { name: 'Delete' }).click();
      await box.waitFor({ state: 'detached' });
      await page.waitForFunction((path: string) => (window as any).__deftApiCalls.some((call: any) => call.method === 'DELETE' && call.path === path), `/api/messages/${id}`);
      await page.waitForTimeout(100);
      assert.deepEqual(await unsaved(page), []);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit that failed is not asked about once the session has ended`, async () => {
    const { page, errors, close, id, box } = await openEdit();
    const closingAsks = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    try {
      await page.evaluate((path: string) => { (window as any).__answers[path] = { status: 500, body: { error: 'Unavailable' } }; }, `PATCH /api/messages/${id}`);
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await box.locator('xpath=ancestor::*[@data-thread-reply or @data-message-id][1]').getByRole('alert').waitFor();
      assert.equal(await closingAsks(), true);
      await page.evaluate(() => (window as any).__deftEndSession());
      assert.equal(await closingAsks(), false);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit does not wait for the next person who signs in`, async () => {
    const { page, errors, close, box } = await openEdit();
    try {
      await page.keyboard.type(' to them');
      await page.evaluate(() => { const w = window as any; w.__deftEndSession(); w.__deftLeaveChat(); w.__deftBackToChat(); });
      await page.locator('[data-message-id="m1"]').waitFor();
      if (place === 'thread') { await page.getByRole('button', { name: /2 thread replies/ }).click(); await reply(page, 'r2').waitFor(); }
      assert.equal(await box.count(), 0);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: an edit that was opened and not changed is closed with its ${place === 'thread' ? 'thread' : 'page'}`, async () => {
    const { page, errors, close, box } = await openEdit();
    try {
      if (place === 'thread') await page.getByRole('button', { name: 'Close thread' }).click();
      else await page.evaluate(() => (window as any).__deftLeaveChat());
      await box.waitFor({ state: 'detached' });
      if (place === 'thread') await page.getByRole('button', { name: /2 thread replies/ }).click();
      else await page.evaluate(() => (window as any).__deftBackToChat());
      await (place === 'thread' ? reply(page, 'r2') : page.locator('[data-message-id="m1"]')).waitFor();
      assert.equal(await box.count(), 0);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  // Priya wrote m2 in the room, and r1 in the thread. `held`: a save waits for __answerPatch.
  const openEdit = async ({ held = false, ...more }: { thread?: boolean; onDocument?: boolean; held?: boolean } = {}) => {
    const opened = await open({ thread: place === 'thread', ...more });
    const { page } = opened;
    const id = place === 'thread' ? 'r1' : 'm2';
    if (held) await page.evaluate((path: string) => {
      const w = window as any;
      w.__answers[path] = new Promise((resolve) => { w.__answerPatch = resolve; });
    }, `PATCH /api/messages/${id}`);
    const message = place === 'thread' ? reply(page, id) : page.locator(`[data-message-id="${id}"]`);
    await message.hover();
    await message.getByRole('button', { name: 'More message actions' }).click();
    await pick(page, 'Edit');
    const box = message.getByRole('textbox', { name: 'Edit message' });
    await box.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
    return { ...opened, id, box };
  };
  const patches = (page: any) => page.evaluate(() => (window as any).__deftLastPatch);

  test(`${place}: Enter saves the words as they are now`, async () => {
    const { page, errors, close, id, box } = await openEdit();
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Enter');
      await box.waitFor({ state: 'detached' });
      assert.match((await patches(page)).content, /to them<\/p>$/);
      assert.deepEqual(await calls(page, 'PATCH'), [`/api/messages/${id}`]);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: Enter in the same moment as the last word still sends that word`, async () => {
    const { page, errors, close, id, box } = await openEdit();
    try {
      // The editor has read the word, and the key comes before the page has drawn again.
      await page.evaluate(async () => {
        document.execCommand('insertText', false, ' at once');
        await Promise.resolve();
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      await box.waitFor({ state: 'detached' });
      assert.match((await patches(page)).content, /at once<\/p>$/);
      assert.deepEqual(await calls(page, 'PATCH'), [`/api/messages/${id}`]);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: Escape after typing sends nothing and leaves the message as it was`, async () => {
    const { page, errors, close, box } = await openEdit();
    try {
      await page.keyboard.type(' to them');
      await page.keyboard.press('Escape');
      await box.waitFor({ state: 'detached' });
      assert.deepEqual(await calls(page, 'PATCH'), []);
      assert.equal(await page.getByText('to them').count(), 0);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  test(`${place}: Escape while a word is being composed keeps the box, the words and the thread`, async () => {
    const { page, errors, close, box } = await openEdit({ thread: true, onDocument: true });
    try {
      await page.keyboard.type(' to them ');
      const ime = await page.context().newCDPSession(page);
      await ime.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
      await page.evaluate(() => window.addEventListener('keydown', (event) => { (window as any).__composing = event.isComposing; }, { capture: true }));
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => (window as any).__composing), true);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await box.count(), 1, 'the box is still open');
      assert.match(await box.innerText(), /to them にほ/);
      assert.equal(await reply(page, 'r2').count(), 1, 'the thread is still open');
      await ime.send('Input.insertText', { text: '日本' });
      assert.match(await box.innerText(), /to them 日本$/);
      // The word is done: Escape is for the box again, and then for the thread.
      await page.keyboard.press('Escape');
      await box.waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => (window as any).__composing), false);
      assert.equal(await reply(page, 'r2').count(), 1, 'the thread is still open');
      assert.deepEqual(await calls(page, 'PATCH'), []);
      assert.deepEqual(errors, []);
    } finally { await close(); }
  });

  for (const button of ['Save message', 'Cancel editing']) {
    test(`${place}: Escape on "${button}" ends the edit, and the thread stays open`, async () => {
      const { page, errors, close, box } = await openEdit({ thread: true, onDocument: true });
      try {
        await page.keyboard.type(' to them');
        await page.getByRole('button', { name: button }).focus();
        await page.keyboard.press('Escape');
        await box.waitFor({ state: 'detached' });
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.equal(await reply(page, 'r2').count(), 1, 'the thread is still open');
        assert.deepEqual(await calls(page, 'PATCH'), []);
        // The next Escape is for the thread.
        await page.keyboard.press('Escape');
        await reply(page, 'r2').waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
      } finally { await close(); }
    });
  }
}

test('ArrowUp in the empty message box leaves the words of the edit that is open', async () => {
  const { page, errors, close } = await open({ thread: false });
  try {
    const message = page.locator('[data-message-id="m2"]'), box = message.getByRole('textbox', { name: 'Edit message' });
    const up = async () => { await page.locator('.deft-composer-editor').last().click(); await page.keyboard.press('ArrowUp'); };
    await up();
    await box.waitFor();
    await box.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' to them');
    await up();
    await box.click();
    await page.keyboard.press('Enter');
    await box.waitFor({ state: 'detached' });
    assert.match((await page.evaluate(() => (window as any).__deftLastPatch)).content, /to them<\/p>$/);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('another person\'s edit and delete show live', async () => {
  const { page, errors, close } = await open();
  try {
    await deliver(page, 'message:edited', { id: 'r2', space_id: 's1', content: '<p>Thanks, see you <s>there</s> here</p>', edited_at: '2026-10-22T10:05:00.000Z' });
    await reply(page, 'r2').locator('s').getByText('there').waitFor();
    await deliver(page, 'message:deleted', { id: 'r2', space_id: 's1' });
    await reply(page, 'r2').getByText('This message was deleted').waitFor();
    await page.getByText('1 reply', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('by keyboard: the arrows reach React, the first emoji is sent, and the list closes', async () => {
  const { page, errors, close } = await open();
  try {
    await reply(page, 'r1').getByRole('button', { name: 'More message actions' }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'React');
    await page.keyboard.press('Enter');
    const search = page.getByRole('textbox', { name: 'Search emoji' });
    await search.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search emoji');
    await page.keyboard.type('smile');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await search.waitFor({ state: 'detached' });
    assert.ok((await calls(page, 'POST')).includes('/api/messages/r1/reactions'));
    const { emoji } = await page.evaluate(() => (window as any).__deftLastPost);
    await deliver(page, 'reaction:added', { message_id: 'r1', emoji, user_id: 'u-priya' });
    await reply(page, 'r1').getByRole('button', { name: emoji, pressed: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the rest of the menu: quote goes with the next reply, remind, save, forward', async () => {
  const { page, errors, close } = await open();
  try {
    await openMenu(page, 'r2');
    await pick(page, 'Quote');
    await page.getByRole('button', { name: 'Remove quote' }).waitFor();
    await page.evaluate(() => { (window as any).__answers['POST /api/messages/s1'] = { body: { id: 'r3', space_id: 's1', parent_id: 'm1', content: '<p>Yes</p>', user_id: 'u-priya', user_name: 'Priya Shah', user_kind: 'human', is_deleted: false, edited_at: null, created_at: '2026-10-22T10:06:00.000Z' } }; });
    const box = page.locator('.ProseMirror').last();
    await box.click();
    await page.keyboard.type('Yes');
    await page.keyboard.press('Enter');
    await reply(page, 'r3').waitFor();
    const sent = await page.evaluate(() => (window as any).__deftLastPost);
    assert.equal(sent.parent_id, 'm1');
    assert.match(sent.content, /^<blockquote[^>]*><strong>Lee Moreau<\/strong><br\/>Thanks, see you there<\/blockquote><p>Yes<\/p>$/);
    assert.equal(await page.getByRole('button', { name: 'Remove quote' }).count(), 0);

    await openMenu(page, 'r2');
    await pick(page, 'Remind me');
    await pick(page, 'In 1 hour');
    await page.getByText('Reminder set: in 1 hour').waitFor();
    assert.equal((await page.evaluate(() => (window as any).__deftLastPost)).source_message_id, 'r2');

    await openMenu(page, 'r2');
    await pick(page, 'Save for later');
    await page.waitForFunction(() => (window as any).__deftLastPost?.message_id === 'r2');
    await openMenu(page, 'r2');
    await menuOf(page).getByRole('menuitem', { name: 'Remove from saved' }).waitFor();
    await pick(page, 'Forward');
    await page.getByRole('dialog', { name: 'Forward to...' }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

for (const smaller of [false, true]) test(`Remind me brings its first time into view in a low window${smaller ? ', also when the list got smaller meanwhile' : ''}`, async () => {
  const { page, errors, close } = await open({ height: 420 });
  try {
    await openMenu(page, 'r2');
    const remind = menuOf(page).getByRole('menuitem', { name: 'Remind me', exact: true });
    // At the very bottom of the menu, so that the times open under its edge.
    await remind.evaluate((el: HTMLElement) => el.scrollIntoView({ block: 'end' }));
    // As when the box under the list grows: the menu has another size once the times are in it.
    if (smaller) await reply(page, 'r2').evaluate((el: HTMLElement) => {
      let list = el.parentElement!;
      while (!/auto|scroll/.test(getComputedStyle(list).overflowY)) list = list.parentElement!;
      const box = document.createElement('div');
      box.style.cssText = 'height:60px;flex:none';
      list.after(box);
    });
    await remind.click();
    const first = menuOf(page).getByRole('menuitem', { name: 'In 20 minutes', exact: true });
    await first.waitFor();
    await page.waitForFunction((el: HTMLElement) => {
      const { left, top, width, height } = el.getBoundingClientRect();
      return [top + 2, top + height - 2].every((y) => el.contains(document.elementFromPoint(left + width / 2, y)));
    }, await first.elementHandle());
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('Escape in the emoji list of a reply without reactions goes back to its menu button', async () => {
  const { page, errors, close } = await open();
  try {
    await openMenu(page, 'r1');
    await pick(page, 'React');
    const search = page.getByRole('textbox', { name: 'Search emoji' });
    await search.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search emoji');
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'detached' });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await page.evaluate(() => document.activeElement?.closest('[data-thread-reply]')?.getAttribute('data-thread-reply')), 'r1');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'More message actions');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

for (const [phone, theme] of [[false, 'light'], [true, 'dark']] as const) {
  test(`struck-through words are struck through in the room and the thread (${phone ? 'phone' : 'laptop'}, ${theme})`, async () => {
    const { page, close } = await open({ phone, theme });
    try {
      const lines = await page.locator('.message-content s').evaluateAll((all: HTMLElement[]) => all.map((el) => [el.textContent, getComputedStyle(el).textDecorationLine]));
      // The room (the message), and the thread (the same message, then the reply).
      assert.deepEqual(lines, [['Monday', 'line-through'], ['Monday', 'line-through'], ['call', 'line-through']]);
    } finally { await close(); }
  });
}

test('/remind: words that are no time set nothing and stay in the box; a time is set and named', async () => {
  const { page, errors, close } = await open({ thread: false });
  try {
    const box = page.locator('.ProseMirror').last();
    await box.click();
    await page.keyboard.type('/remind check email');
    await page.keyboard.press('Enter');
    await page.getByRole('alert').getByText('When? Try "/remind 30m check email" or "/remind tomorrow 9am check email".').waitFor();
    assert.equal((await box.innerText()).trim(), '/remind check email');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('/remind tomorrow 3 check email');
    await page.keyboard.press('Enter');
    await page.getByRole('alert').getByText('That time is not clear. Try "/remind 1h30m check email" or "/remind tomorrow 3pm check email".').waitFor();
    assert.equal((await box.innerText()).trim(), '/remind tomorrow 3 check email');
    assert.deepEqual((await calls(page, 'POST')).filter((path) => path === '/api/reminders' || path === '/api/messages/s1'), []);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('/remind tomorrow 9am check email');
    await page.keyboard.press('Enter');
    await page.getByText(/^Reminder set for \w+day, \w{3} \d+(, \d{4})? at 9:00 AM: "check email"$/).waitFor();
    assert.equal((await box.innerText()).trim(), '');
    assert.equal((await page.evaluate(() => (window as any).__deftLastPost)).content, 'check email');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('after a lost connection the saved messages are read once, for the room, the thread beside it and the list of them', async () => {
  const { page, errors } = await open();
  try {
    await page.evaluate(() => { localStorage.setItem('deft-access-token', 'x'); (window as any).__openSaved(); });
    await page.getByRole('dialog', { name: 'Saved messages' }).waitFor();
    const reads = () => page.evaluate(() => (window as any).__deftApiCalls.filter((one: any) => one.method === 'GET' && one.path === '/api/bookmarks').length);
    const before = await reads();
    // Saved in another window meanwhile.
    await page.evaluate(() => {
      (window as any).__answers['GET /api/bookmarks'] = { body: [{ message_id: 'm2', space_id: 's1', id: 'b1', message_content: '<p>I will write</p>', author_name: 'Priya Shah', space_name: 'general', message_created_at: '2026-10-22T10:00:00Z', created_at: '2026-10-22T10:00:00Z' }] };
      (window as any).__deftDeliver('disconnect', 'transport close');
      (window as any).__deftDeliver('connect');
      (window as any).__deftDeliver('presence:init', []);
    });
    await page.waitForTimeout(3600);
    assert.equal(await reads() - before, 1);
    await page.getByRole('dialog', { name: 'Saved messages' }).getByText('I will write').waitFor();
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test('unit: handleEditBoxKeyDown respects IME composition (including keyCode 229), code-block shortcuts, and context-aware editBoxHint', async () => {
  const { page, errors, close } = await open();
  try {
    const result = await page.evaluate(() => {
      const { Editor, StarterKitWithOwnClasses, editBoxHint, handleEditBoxKeyDown, isSelectionInCode } = (window as any).__editBoxUnit;
      const makeEvent = (overrides: Record<string, unknown>) => {
        let prevented = false;
        let stopped = false;
        return {
          key: 'Enter',
          shiftKey: false,
          ctrlKey: false,
          metaKey: false,
          isComposing: false,
          keyCode: 13,
          preventDefault: () => { prevented = true; },
          stopPropagation: () => { stopped = true; },
          ...overrides,
          get prevented() { return prevented; },
          get stopped() { return stopped; },
        };
      };

      const hints = {
        proseNonMac: editBoxHint(false, false),
        proseMac: editBoxHint(false, true),
        codeNonMac: editBoxHint(true, false),
        codeMac: editBoxHint(true, true),
      };

      const host = document.createElement('div');
      document.body.appendChild(host);
      const proseEditor = new Editor({
        element: host,
        content: '<p>hello</p>',
        extensions: [StarterKitWithOwnClasses.configure({ heading: false, link: false, trailingNode: false })],
      });
      proseEditor.commands.focus('end');
      const proseInCode = isSelectionInCode(proseEditor.state);
      let saves = 0;
      let cancels = 0;
      const actions = { onSave: () => { saves += 1; }, onCancel: () => { cancels += 1; } };

      const composingTrue = makeEvent({ key: 'Enter', isComposing: true, keyCode: 13 });
      const composing229 = makeEvent({ key: 'Enter', isComposing: false, keyCode: 229 });
      const esc229 = makeEvent({ key: 'Escape', isComposing: false, keyCode: 229 });
      const shiftEnter = makeEvent({ key: 'Enter', shiftKey: true });
      const plainEnter = makeEvent({ key: 'Enter' });
      const plainEsc = makeEvent({ key: 'Escape', keyCode: 27 });

      const prose = {
        proseInCode,
        composingTrueRet: handleEditBoxKeyDown(proseEditor.view, composingTrue, actions),
        composingTruePrevented: composingTrue.prevented,
        composing229Ret: handleEditBoxKeyDown(proseEditor.view, composing229, actions),
        composing229Prevented: composing229.prevented,
        esc229Ret: handleEditBoxKeyDown(proseEditor.view, esc229, actions),
        esc229Stopped: esc229.stopped,
        shiftEnterRet: handleEditBoxKeyDown(proseEditor.view, shiftEnter, actions),
        savesBeforePlainEnter: saves,
        cancelsBeforePlainEsc: cancels,
        plainEnterRet: handleEditBoxKeyDown(proseEditor.view, plainEnter, actions),
        plainEnterPrevented: plainEnter.prevented,
        savesAfterPlainEnter: saves,
        plainEscRet: handleEditBoxKeyDown(proseEditor.view, plainEsc, actions),
        plainEscStopped: plainEsc.stopped,
        cancelsAfterPlainEsc: cancels,
      };
      proseEditor.destroy();

      const codeEditor = new Editor({
        element: host,
        content: '<pre><code>let a = 1;</code></pre>',
        extensions: [StarterKitWithOwnClasses.configure({ heading: false, link: false, trailingNode: false })],
      });
      codeEditor.commands.focus('end');
      const codeInCode = isSelectionInCode(codeEditor.state);
      let codeSaves = 0;
      const codeActions = { onSave: () => { codeSaves += 1; }, onCancel: () => {} };

      const code229 = makeEvent({ key: 'Enter', keyCode: 229 });
      handleEditBoxKeyDown(codeEditor.view, code229, codeActions);
      const after229 = codeEditor.state.doc.firstChild?.textContent ?? '';

      const codeEnter = makeEvent({ key: 'Enter' });
      const codeEnterRet = handleEditBoxKeyDown(codeEditor.view, codeEnter, codeActions);
      const codeShiftEnter = makeEvent({ key: 'Enter', shiftKey: true });
      const codeShiftRet = handleEditBoxKeyDown(codeEditor.view, codeShiftEnter, codeActions);
      const afterNewlines = codeEditor.state.doc.firstChild?.textContent ?? '';
      const savesAfterNewlines = codeSaves;

      const codeCtrlEnter = makeEvent({ key: 'Enter', ctrlKey: true });
      const ctrlRet = handleEditBoxKeyDown(codeEditor.view, codeCtrlEnter, codeActions);
      const codeMetaEnter = makeEvent({ key: 'Enter', metaKey: true });
      const metaRet = handleEditBoxKeyDown(codeEditor.view, codeMetaEnter, codeActions);
      codeEditor.commands.exitCode();
      const afterExitInCode = isSelectionInCode(codeEditor.state);

      codeEditor.destroy();
      host.remove();
      return {
        hints,
        prose,
        code: {
          codeInCode,
          after229,
          codeEnterRet,
          codeEnterPrevented: codeEnter.prevented,
          codeShiftRet,
          codeShiftPrevented: codeShiftEnter.prevented,
          afterNewlines,
          savesAfterNewlines,
          ctrlRet,
          metaRet,
          codeSaves,
          afterExitInCode,
        },
      };
    });

    assert.deepEqual(result.hints, {
      proseNonMac: 'Escape to cancel \u00b7 Enter to save',
      proseMac: 'Escape to cancel \u00b7 Enter to save',
      codeNonMac: 'Escape to cancel \u00b7 Ctrl+Enter to save',
      codeMac: 'Escape to cancel \u00b7 Cmd+Enter to save',
    });
    assert.deepEqual(result.prose, {
      proseInCode: false,
      composingTrueRet: true,
      composingTruePrevented: false,
      composing229Ret: true,
      composing229Prevented: false,
      esc229Ret: false,
      esc229Stopped: true,
      shiftEnterRet: false,
      savesBeforePlainEnter: 0,
      cancelsBeforePlainEsc: 0,
      plainEnterRet: true,
      plainEnterPrevented: true,
      savesAfterPlainEnter: 1,
      plainEscRet: true,
      plainEscStopped: true,
      cancelsAfterPlainEsc: 1,
    });
    assert.deepEqual(result.code, {
      codeInCode: true,
      after229: 'let a = 1;',
      codeEnterRet: true,
      codeEnterPrevented: true,
      codeShiftRet: true,
      codeShiftPrevented: true,
      afterNewlines: 'let a = 1;\n\n',
      savesAfterNewlines: 0,
      ctrlRet: true,
      metaRet: true,
      codeSaves: 2,
      afterExitInCode: false,
    });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('thread EditBox: composition Enter (incl. keyCode 229) never saves, keyCode 229 Escape stays open, Shift+Enter keeps break, and prose hint stays short', async () => {
  const { page, errors, close } = await open({ onDocument: true });
  try {
    await openMenu(page, 'r1');
    await pick(page, 'Edit');
    const box = reply(page, 'r1').getByRole('textbox', { name: 'Edit message' });
    await box.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
    const hint = (await reply(page, 'r1').getByText('Escape to cancel').innerText()).trim();
    assert.equal(hint, 'Escape to cancel \u00b7 Enter to save');

    // Neither isComposing Enter nor Safari keyCode 229 Enter saves the edit.
    await box.evaluate((el: HTMLElement) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 13, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 229, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 229, bubbles: true, cancelable: true }));
    });
    await withTimeout(
      page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
      5_000,
      'composition settle',
    );
    assert.equal(await box.count(), 1, 'edit box stays open on composition Enter/Escape');
    assert.equal(await reply(page, 'r2').count(), 1, 'thread stays open on keyCode 229 Escape');
    assert.deepEqual(await calls(page, 'PATCH'), []);

    // Shift+Enter keeps a prose break; plain Enter saves.
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('next line');
    assert.deepEqual(await calls(page, 'PATCH'), []);
    await page.keyboard.press('Enter');
    await box.waitFor({ state: 'detached' });
    assert.deepEqual(await calls(page, 'PATCH'), ['/api/messages/r1']);
    assert.match((await page.evaluate(() => (window as any).__deftLastPatch)).content, /<br\s*\/?>next line<\/p>$/);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('thread EditBox in code block: Enter and Shift+Enter insert newlines; Ctrl+Enter, Meta+Enter, and Save button save and return focus', async () => {
  const { page, errors, close } = await open();
  const codeHint = process.platform === 'darwin'
    ? 'Escape to cancel \u00b7 Cmd+Enter to save'
    : 'Escape to cancel \u00b7 Ctrl+Enter to save';
  try {
    // Replace r1 with a code-block reply via live edit before editing.
    await deliver(page, 'message:edited', {
      id: 'r1', space_id: 's1', parent_id: 'm1', content: '<pre><code>const a = 1;</code></pre>',
      edited_at: '2026-10-22T10:04:00.000Z',
    });
    await reply(page, 'r1').locator('pre').getByText('const a = 1;').waitFor();

    const startCodeEdit = async () => {
      await openMenu(page, 'r1');
      await pick(page, 'Edit');
      const box = reply(page, 'r1').getByRole('textbox', { name: 'Edit message' });
      await box.waitFor();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit message');
      await reply(page, 'r1').getByText(codeHint, { exact: true }).waitFor();
      return box;
    };

    // Enter and Shift+Enter add newlines inside code; Ctrl+Enter saves and returns focus to menu button.
    let box = await startCodeEdit();
    await page.keyboard.press('Enter');
    await page.keyboard.type('const b = 2;');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('const c = 3;');
    assert.deepEqual(await calls(page, 'PATCH'), [], 'Enter and Shift+Enter in code do not save');
    assert.equal((await box.locator('pre').innerText()).trim(), 'const a = 1;\nconst b = 2;\nconst c = 3;');
    // Hold PATCH across the key chord (matching real network I/O and the held focus-return test above)
    // so focusMenuButton's rAF always runs after EditBox has unmounted.
    await page.evaluate(() => {
      const w = window as any;
      w.__answers['PATCH /api/messages/r1'] = new Promise((resolve) => { w.__answerPatch = resolve; });
    });
    await page.keyboard.press('Control+Enter');
    await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.method === 'PATCH' && c.path === '/api/messages/r1'));
    await page.evaluate(() => {
      const w = window as any;
      const answer = w.__answerPatch;
      delete w.__answers['PATCH /api/messages/r1'];
      answer({ status: 200, body: {} });
    });
    await box.waitFor({ state: 'detached' });
    assert.deepEqual(await calls(page, 'PATCH'), ['/api/messages/r1']);
    assert.match((await page.evaluate(() => (window as any).__deftLastPatch)).content, /const a = 1;\nconst b = 2;\nconst c = 3;/);
    await page.waitForFunction(() => document.activeElement?.matches('[data-thread-reply="r1"] [data-reply-more]'));

    // Meta+Enter saves from code.
    box = await startCodeEdit();
    await page.keyboard.press('Enter');
    await page.keyboard.type('// meta');
    await page.keyboard.press('Meta+Enter');
    await box.waitFor({ state: 'detached' });
    assert.equal((await calls(page, 'PATCH')).length, 2);
    assert.match((await page.evaluate(() => (window as any).__deftLastPatch)).content, /\/\/ meta/);

    // Clicking the Save button (✓) saves from code.
    box = await startCodeEdit();
    await page.keyboard.press('Enter');
    await page.keyboard.type('// click');
    await reply(page, 'r1').getByRole('button', { name: 'Save message' }).click();
    await box.waitFor({ state: 'detached' });
    assert.equal((await calls(page, 'PATCH')).length, 3);
    assert.match((await page.evaluate(() => (window as any).__deftLastPatch)).content, /\/\/ click/);

    // Top-level <pre> HTML still sanitizes embedded scripts, and angle-bracket plain text stays non-HTML.
    await deliver(page, 'message:edited', {
      id: 'r1', space_id: 's1', parent_id: 'm1', content: '<pre><script>window.__xss=1</script><code>safe</code></pre>',
      edited_at: '2026-10-22T10:05:00.000Z',
    });
    await reply(page, 'r1').locator('span.message-content pre').getByText('safe', { exact: true }).waitFor();
    assert.equal(await reply(page, 'r1').locator('script').count(), 0);
    assert.equal(await page.evaluate(() => (window as any).__xss), undefined);

    await deliver(page, 'message:edited', {
      id: 'r2', space_id: 's1', parent_id: 'm1', content: '<hello world>',
      edited_at: '2026-10-22T10:06:00.000Z',
    });
    await reply(page, 'r2').locator('div.message-content').waitFor({ state: 'attached' });
    assert.equal(await reply(page, 'r2').locator('span.message-content').count(), 0);

    await deliver(page, 'message:edited', {
      id: 'r2', space_id: 's1', parent_id: 'm1', content: '<https://example.com>',
      edited_at: '2026-10-22T10:07:00.000Z',
    });
    await reply(page, 'r2').locator('div.message-content a[href="https://example.com"]').getByText('https://example.com', { exact: true }).waitFor();
    assert.equal(await reply(page, 'r2').locator('span.message-content').count(), 0);

    // Legacy mention markers stay literal inside <pre>/<code> while still rendering outside code.
    await deliver(page, 'message:edited', {
      id: 'r1', space_id: 's1', parent_id: 'm1', content: '<pre><code>&lt;@u1|Sam&gt;</code></pre>',
      edited_at: '2026-10-22T10:08:00.000Z',
    });
    await reply(page, 'r1').locator('span.message-content pre code').getByText('<@u1|Sam>', { exact: true }).waitFor();
    assert.equal(await reply(page, 'r1').locator('pre span').count(), 0);

    await deliver(page, 'message:edited', {
      id: 'r2', space_id: 's1', parent_id: 'm1', content: '<p>Ping &lt;@u2|Lee&gt; <code>&lt;@u1|Sam&gt;</code></p>',
      edited_at: '2026-10-22T10:09:00.000Z',
    });
    await reply(page, 'r2').locator('span.message-content').getByText('@Lee', { exact: true }).waitFor();
    await reply(page, 'r2').locator('span.message-content code').getByText('<@u1|Sam>', { exact: true }).waitFor();
    assert.equal(await reply(page, 'r2').locator('code span').count(), 0);

    await deliver(page, 'message:edited', {
      id: 'r1', space_id: 's1', parent_id: 'm1', content: '<pre title="a > </pre>">&lt;@u1|Quoted&gt;</pre>',
      edited_at: '2026-10-22T10:10:00.000Z',
    });
    await reply(page, 'r1').locator('span.message-content pre').getByText('<@u1|Quoted>', { exact: true }).waitFor();
    assert.equal(await reply(page, 'r1').locator('pre span').count(), 0);

    await deliver(page, 'message:edited', {
      id: 'r2', space_id: 's1', parent_id: 'm1', content: '<pre title=docs/>&lt;@u1|Slash&gt;</pre>',
      edited_at: '2026-10-22T10:11:00.000Z',
    });
    await reply(page, 'r2').locator('span.message-content pre').getByText('<@u1|Slash>', { exact: true }).waitFor();
    assert.equal(await reply(page, 'r2').locator('pre span').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('forwarded code-only answer renders sanitized pre/code without stripping', { timeout: 30_000 }, async () => {
  const forwardedCode = '<blockquote><pre><code>const ship = 42;</code></pre></blockquote><p><em>Forwarded from #ops</em></p>';
  assert.equal(forwardedMarkdown(forwardedCode), null);
  const { page, errors, close } = await withTimeout(open(), 15_000, 'open thread page');
  try {
    await withTimeout(deliver(page, 'message:new', {
      id: 'r3',
      space_id: 's1',
      parent_id: 'm1',
      user_id: 'u-lee',
      user_name: 'Lee Moreau',
      user_kind: 'human',
      user_avatar: null,
      content: forwardedCode,
      metadata: { forwarded_answer: true },
      is_deleted: false,
      edited_at: null,
      created_at: '2026-10-22T10:12:00.000Z',
      reactions: [],
      file_ids: [],
    }), 10_000, 'deliver forwarded code reply');
    await withTimeout(
      reply(page, 'r3').locator('span.message-content blockquote pre code').getByText('const ship = 42;', { exact: true }).waitFor(),
      10_000,
      'wait for forwarded code block',
    );
    await withTimeout(
      reply(page, 'r3').locator('span.message-content').getByText('Forwarded from #ops', { exact: true }).waitFor(),
      10_000,
      'wait for forwarded label',
    );
    assert.equal(await withTimeout(reply(page, 'r3').locator('div.message-content').count(), 5_000, 'count markdown wrappers'), 0);
    const rendered: string = await withTimeout(reply(page, 'r3').locator('span.message-content').innerText(), 5_000, 'read forwarded reply text');
    assert.doesNotMatch(rendered, /<\/?(?:blockquote|pre|code|p|em)\b/i);
    assert.deepEqual(errors, []);
  } finally {
    await withTimeout(close(), 5_000, 'close thread context');
  }
});

test('room and thread message menus jump by typed letters while preserving arrows, Tab, shortcuts, and IME', async () => {
  const { page, errors, close } = await open();
  const activeText = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
  try {
    // 1. Room message menu (space-chat.tsx).
    const roomMsg = page.locator('[data-message-id="m2"]');
    await roomMsg.hover();
    await roomMsg.getByRole('button', { name: 'More message actions' }).click();
    await menuOf(page).waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Edit');

    await page.keyboard.press('f');
    assert.equal(await activeText(), 'Forward', 'room menu jumps to Forward on "f"');

    await page.waitForTimeout(600);
    await page.keyboard.press('c');
    assert.equal(await activeText(), 'Capture recent discussion', 'room menu searches forward from current item on "c"');
    await page.keyboard.press('c');
    assert.equal(await activeText(), 'Copy link', 'room menu wraps to Copy link on repeated "c"');

    await page.waitForTimeout(600);
    await page.keyboard.type('mar', { delay: 30 });
    assert.equal(await activeText(), 'Mark unread', 'room menu matches multi-letter prefix');

    // Arrows, Home, End still work and reset typeahead.
    await page.keyboard.press('ArrowDown');
    assert.equal(await activeText(), 'Quote');
    await page.keyboard.press('End');
    assert.equal(await activeText(), 'Delete');
    await page.keyboard.press('Home');
    assert.equal(await activeText(), 'Edit');

    // Modifier shortcuts, IME composition, and unmatched "?" are not intercepted.
    await page.keyboard.press('Control+f');
    await page.keyboard.press('Alt+f');
    await page.keyboard.press('Meta+f');
    const qPrevented = await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: '?', bubbles: true, cancelable: true });
      document.activeElement?.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    assert.equal(qPrevented, false, 'unmatched "?" stays available for shortcuts');
    await page.evaluate(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true, isComposing: true }),
      );
    });
    assert.equal(await activeText(), 'Edit');

    // Tab closes the menu and returns focus to its trigger.
    await page.keyboard.press('Tab');
    await menuOf(page).waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More message actions');

    // 2. Thread reply menu (thread-panel.tsx).
    await openMenu(page, 'r1');
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'React');

    await page.keyboard.press('s');
    assert.equal(await activeText(), 'Save for later', 'thread menu jumps to Save for later on "s"');
    await page.keyboard.press('s');
    assert.equal(await activeText(), 'Save to Knowledge', 'thread menu cycles on repeated "s"');

    // Space inside a running word matches multi-word item and keeps the menu open.
    await page.waitForTimeout(600);
    await page.keyboard.type('save f', { delay: 30 });
    assert.equal(await activeText(), 'Save for later');
    assert.equal(await menuOf(page).isVisible(), true);

    await page.waitForTimeout(600);
    await page.keyboard.type('rem', { delay: 30 });
    assert.equal(await activeText(), 'Remind me');
    await page.keyboard.press('ArrowUp');
    assert.equal(await activeText(), 'Save to Knowledge');

    await page.keyboard.press('Tab');
    await menuOf(page).waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'More message actions');
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});
