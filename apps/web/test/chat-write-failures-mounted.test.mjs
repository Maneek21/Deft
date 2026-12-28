import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// A chat write the server refuses, or that never reaches it, says so: an edit
// stays open with the person's text, a deleted message comes back, and a
// reaction or a pin that was not saved is not left looking like nothing
// happened. The network, socket and auth boundaries are replaced (see
// test/mounted). Made-up people.
const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const LAYOUT_CSS = `
html, body, #root { height: 100%; margin: 0; }
.fixed { position: fixed; } .inset-0 { top: 0; right: 0; bottom: 0; left: 0; } .z-50 { z-index: 50; }
.flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
.flex-shrink-0 { flex-shrink: 0; } .h-full { height: 100%; } .min-w-0 { min-width: 0; }
.overflow-y-auto { overflow-y: auto; } .hidden { display: none; } .relative { position: relative; } .absolute { position: absolute; }
.w-\\[400px\\] { width: 400px; }
@media (min-width: 768px) { .md\\:flex { display: flex; } }
`;
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>${LAYOUT_CSS}</style></head><body><div id="root"></div></body></html>`;

let bundled;
function bundle() {
  bundled ??= build({
    stdin: { contents: ['defty-chat-harness', 'toasts'].map((file) => `import ${JSON.stringify(path.join(web, `test/mounted/${file}.tsx`))};`).join(''), resolveDir: web, loader: 'ts' },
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

const REFUSED = { status: 500, body: { error: 'Failed', code: 'INTERNAL_ERROR' } };

/**
 * Opens the real chat page. `answers` maps "METHOD path" to what the server
 * says ('network-error' for a request that never arrives). m2 is Priya's own
 * message with her thumbs-up on it, and is pinned when `pinned` is set.
 */
async function open({ url = '/chat?space=s1', width = 1280, answers = {}, pinned = false, content = 'Destination message from Priya' } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.request().url().startsWith('http://127.0.0.1/')
    ? route.fulfill({ contentType: 'text/html', body: PAGE_HTML })
    : route.abort());
  await page.goto(`http://127.0.0.1${url}`);
  await page.evaluate(({ answers, pinned, content }) => {
    const message = (id, text, at, more = {}) => ({
      id, space_id: 's1', content: text, user_id: 'u-priya', user_name: 'Priya Shah', user_avatar: null,
      is_deleted: false, is_pinned: false, edited_at: null, created_at: at,
      reactions: [{ emoji: '👍', count: 1, users: ['u-priya'] }, { emoji: '🎉', count: 1, users: ['u-rahul'] }],
      reply_count: 0, latest_reply_at: null, file_ids: [], ...more,
    });
    const root = message('t1', 'Launch is Friday', '2026-10-22T10:00:00.000Z', { reply_count: 1, latest_reply_at: '2026-10-22T10:05:00.000Z' });
    const last = message('m2', content, '2026-10-22T10:10:00.000Z', { is_pinned: pinned });
    const reads = {
      'GET /api/messages/s1': { body: { messages: [root, last] } },
      'GET /api/messages/t1/thread': { body: { parent: root, replies: [message('r1', 'See the plan', '2026-10-22T10:05:00.000Z')] } },
      'GET /api/spaces/s1/pins': { body: pinned ? [{ id: 'p1', message_id: 'm2', content: last.content, author_name: 'Priya Shah', created_at: last.created_at, pinned_at: last.created_at }] : [] },
    };
    window.__deftAnswers = answers;
    window.__deftApiOverride = (method, bare) => window.__deftAnswers[`${method} ${bare}`] ?? reads[`${method} ${bare}`];
  }, { answers, pinned, content });
  await page.addScriptTag({ content: await bundle() });
  await row(page).getByText('Destination message from Priya').waitFor();
  return { page, errors };
}

const row = (page, id = 'm2') => page.locator(`[data-message-id="${id}"]`);
const asked = (page, method, bare) => page.waitForFunction(
  ({ method, bare }) => window.__deftApiCalls.some(call => call.method === method && call.path === bare), { method, bare });
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function deleteOwnMessage(page) {
  await row(page).hover();
  await row(page).getByRole('button', { name: 'Open message actions', exact: true }).first().evaluate(button => button.click());
  await page.getByRole('button', { name: 'Delete', exact: true }).first().click();
  await page.getByRole('button', { name: 'Delete', exact: true }).last().click();
  await asked(page, 'DELETE', '/api/messages/m2');
  await settle(page);
}

for (const width of [1280, 390]) {
  test(`an edit that never reaches the server stays open with its text and says so (${width}px)`, async () => {
    const { page, errors } = await open({ width, answers: { 'PATCH /api/messages/m2': 'network-error' } });
    try {
      await page.locator('.deft-editor').first().click();
      await page.keyboard.press('ArrowUp');
      const edit = page.locator('[aria-label="Edit message"]');
      await edit.waitFor();
      await edit.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' at noon');
      await page.keyboard.press('Enter');
      const alert = page.getByRole('alert');
      await alert.waitFor();
      assert.equal((await alert.innerText()).trim(), 'Your edit was not saved. Try again.');
      assert.equal((await edit.innerText()).trim(), 'Destination message from Priya at noon');
      // Saved on the second try: the box closes and takes the words with it.
      await page.evaluate(() => { window.__deftAnswers = {}; });
      await page.getByRole('button', { name: 'Save message', exact: true }).click();
      await edit.waitFor({ state: 'detached' });
      assert.equal(await alert.count(), 0);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test(`a person tagged in a message is still tagged after it is edited (${width}px)`, async () => {
    const tag = '<span data-deft-ref-kind="person" data-deft-ref-id="u-rahul">@Person</span>';
    const { page, errors } = await open({ width, content: `<p>Destination message from Priya ${tag} please lok</p>` });
    try {
      await page.locator('.deft-editor').first().click();
      await page.keyboard.press('ArrowUp');
      const edit = page.locator('[aria-label="Edit message"]');
      await edit.waitFor();
      await edit.click();
      await page.keyboard.press('End');
      await page.keyboard.press('Backspace');
      await page.keyboard.type('ok');
      await page.keyboard.press('Enter');
      await asked(page, 'PATCH', '/api/messages/m2');
      const saved = await page.evaluate(() => window.__deftLastPatch.content);
      assert.equal(saved, `<p>Destination message from Priya ${tag} please look</p>`);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  test(`a save that fails after another message's edit was opened says so and leaves the new edit alone (${width}px)`, async () => {
    const { page, errors } = await open({ width });
    try {
      await page.evaluate(() => {
        const reads = window.__deftApiOverride;
        window.__deftApiOverride = (method, bare) => method === 'PATCH'
          ? new Promise(resolve => { window.__deftFail = () => resolve({ status: 500, body: { error: 'Failed' } }); })
          : reads(method, bare);
      });
      await page.locator('.deft-editor').first().click();
      await page.keyboard.press('ArrowUp');
      const edit = page.locator('[aria-label="Edit message"]');
      await edit.waitFor();
      await edit.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' at noon');
      await page.keyboard.press('Enter');
      await asked(page, 'PATCH', '/api/messages/m2');
      await row(page, 't1').hover();
      await row(page, 't1').getByRole('button', { name: 'Open message actions', exact: true }).first().evaluate(button => button.click());
      await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
      await row(page, 't1').locator('[aria-label="Edit message"]').waitFor();
      await page.evaluate(() => window.__deftFail());
      await page.getByText('Your edit to the earlier message is not saved. Edit that message again to go on with it.', { exact: true }).waitFor();
      assert.equal((await edit.innerText()).trim(), 'Launch is Friday');
      assert.equal(await row(page, 't1').getByRole('alert').count(), 0);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });

  for (const [label, answer] of [['refused', REFUSED], ['lost on the way', 'network-error']]) {
    test(`a delete that is ${label} brings the message back and says so (${width}px)`, async () => {
      const { page, errors } = await open({ width, answers: { 'DELETE /api/messages/m2': answer } });
      try {
        await deleteOwnMessage(page);
        await page.getByText("Couldn't delete the message. Try again.", { exact: true }).waitFor();
        await row(page).getByText('Destination message from Priya', { exact: true }).waitFor();
        assert.equal(await page.getByText('This message was deleted').count(), 0);
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
  }
}

for (const [label, answer] of [['done', { body: { success: true } }], ['answered "not found"', { status: 404, body: { error: 'Message not found', code: 'NOT_FOUND' } }]]) {
  test(`a delete that is ${label} leaves the message deleted`, async () => {
    const { page, errors } = await open({ answers: { 'DELETE /api/messages/m2': answer } });
    try {
      await deleteOwnMessage(page);
      await row(page).getByText('This message was deleted').waitFor();
      assert.equal(await page.getByText(/Couldn't/).count(), 0);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}

test('a delete whose answer is lost after the server deleted the message does not bring it back', async () => {
  const { page, errors } = await open();
  try {
    await page.evaluate(() => {
      window.__deftAnswers['DELETE /api/messages/m2'] = new Promise(resolve => { window.__deftRelease = resolve; });
    });
    await deleteOwnMessage(page);
    await page.evaluate(() => {
      window.__deftDeliver('message:deleted', { id: 'm2', space_id: 's1' });
      window.__deftRelease('network-error');
    });
    await settle(page);
    await row(page).getByText('This message was deleted').waitFor();
    assert.equal(await page.getByText(/Couldn't/).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

for (const [label, chip, method, bare, status, words] of [
  ['added', '🎉', 'POST', '/api/messages/m2/reactions', 500, "Couldn't add your reaction. Try again."],
  ['removed', '👍', 'DELETE', `/api/messages/m2/reactions/${encodeURIComponent('👍')}`, 500, "Couldn't remove your reaction. Try again."],
  ['added because it is already there', '🎉', 'POST', '/api/messages/m2/reactions', 409, null],
  ['removed because it is already gone', '👍', 'DELETE', `/api/messages/m2/reactions/${encodeURIComponent('👍')}`, 404, null],
]) {
  for (const surface of ['channel', 'thread']) {
    test(`a reaction that could not be ${label} ${words ? 'says so' : 'says nothing'} in the ${surface}`, async () => {
      const thread = surface === 'thread';
      const path = thread ? bare.replace('/m2/', '/r1/') : bare;
      const { page, errors } = await open({
        url: thread ? '/chat?space=s1&thread=t1' : undefined,
        answers: { [`${method} ${path}`]: { status, body: { error: 'Failed', code: 'X' } } },
      });
      try {
        // In the thread the last chip with this emoji is the reply's.
        await page.getByRole('button', { name: new RegExp(chip) }).last().click();
        await asked(page, method, path);
        if (words) await page.getByText(words, { exact: true }).waitFor();
        else { await settle(page); assert.equal(await page.getByText(/Couldn't/).count(), 0); }
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
  }
}

for (const pinned of [false, true]) {
  const verb = pinned ? 'unpin' : 'pin';
  for (const answer of [REFUSED, 'network-error']) {
    test(`a message that could not be ${verb}ned says so (${answer === REFUSED ? 'refused' : 'lost on the way'})`, async () => {
      const key = pinned ? 'DELETE /api/spaces/s1/pins/m2' : 'POST /api/spaces/s1/pins';
      const { page, errors } = await open({ pinned, answers: { [key]: answer } });
      try {
        await row(page).hover();
        await row(page).getByTitle(pinned ? 'Unpin' : 'Pin', { exact: true }).click();
        await page.getByText(`Couldn't ${verb} the message. Try again.`, { exact: true }).waitFor();
        await row(page).hover();
        await row(page).getByTitle(pinned ? 'Unpin' : 'Pin', { exact: true }).waitFor();
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
  }
}

for (const saved of [false, true]) {
  const key = saved ? 'DELETE /api/bookmarks/m2' : 'POST /api/bookmarks';
  const before = saved ? 'Remove from saved' : 'Save for later';
  const after = saved ? 'Save for later' : 'Remove from saved';
  const says = saved ? "Couldn't remove the message from Saved. Try again." : "Couldn't save the message for later. Try again.";
  const press = async (page, name) => { await row(page).hover(); await row(page).getByTitle(name, { exact: true }).click(); };
  const answers = saved ? { 'GET /api/bookmarks': { body: [{ message_id: 'm2' }] } } : {};
  for (const answer of [REFUSED, 'network-error']) {
    test(`"${before}" that was not saved says so, once (${answer === REFUSED ? 'refused' : 'lost on the way'})`, async () => {
      const { page, errors } = await open({ answers: { ...answers, [key]: answer } });
      try {
        await press(page, before);
        await page.getByText(says, { exact: true }).waitFor();
        await press(page, before);
        await settle(page);
        assert.equal(await page.locator('[data-toast]').count(), 1, 'one message');
        assert.deepEqual(errors, []);
      } finally { await page.close(); }
    });
  }
  test(`"${before}" for what is so already is no failure`, async () => {
    const { page, errors } = await open({ answers: { ...answers, [key]: { status: saved ? 404 : 409, body: { error: 'So already' } } } });
    try {
      await press(page, before);
      await row(page).getByTitle(after, { exact: true }).waitFor();
      assert.equal(await page.locator('[data-toast]').count(), 0);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}

test('the pinned list keeps a message it could not unpin and says so', async () => {
  const { page, errors } = await open({ pinned: true, answers: { 'DELETE /api/spaces/s1/pins/m2': REFUSED } });
  try {
    await page.locator('.pinned-bar button').click();
    const list = page.locator('.pinned-dropdown');
    await list.getByRole('button', { name: 'Unpin', exact: true }).click();
    await list.getByRole('alert').waitFor();
    assert.equal((await list.getByRole('alert').innerText()).trim(), "Couldn't unpin the message. Try again.");
    assert.match(await list.innerText(), /Destination message from Priya/);
    await page.evaluate(() => { window.__deftAnswers = {}; });
    await list.getByRole('button', { name: 'Unpin', exact: true }).click();
    await list.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});
