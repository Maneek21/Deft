import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

// The message box while a message is on its way, with the real RichComposer in Chromium: the cursor stays in the box,
// page shortcuts stay quiet, and what is typed meanwhile is the next message. DEFT_TEST_HEADED=1 runs it in a window.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

const ORIGIN = 'http://127.0.0.1';
let bundle = '';
let css = '';
let browser: any;

before(async () => {
  const result = await build({
    stdin: {
      contents: `import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { RichComposer } from './src/components/rich-composer';
import { api } from '@/lib/api';
import { chatDraftKey, keepOnlyChatDraftsFor } from '@/lib/chat-drafts';
import { isEditableEventTarget } from '@/lib/global-shortcuts';
const who = { orgId: 'org-1', userId: 'user-1' };
keepOnlyChatDraftsFor(who);
Object.assign(window, { sent: [], calls: [], shortcuts: [], commands: [], htmls: [], blurs: 0, held: [], delay: 0, hold: false, fail: '' });
window.signOut = () => api.clearTokens();
// The app layout acts on letters pressed outside a text field.
document.addEventListener('keydown', (e) => { if (!isEditableEventTarget(e.target) && e.key.length === 1) window.shortcuts.push(e.key); });
document.addEventListener('focusout', (e) => { if (e.target.classList.contains('deft-editor')) window.blurs++; });
async function answer(entry) {
  window.calls.push(entry);
  const fail = window.fail;
  if (window.hold) await new Promise((resolve, reject) => window.held.push((no) => (no ? reject(new Error(no)) : resolve())));
  else if (window.delay) await new Promise((resolve) => setTimeout(resolve, window.delay));
  if (fail) throw new Error(fail);
  window.sent.push(entry);
}
function Room({ room }) {
  const [files, setFiles] = useState([]);
  const [off, setOff] = useState(false);
  window.attach = (id) => flushSync(() => setFiles((all) => [...all, { id, name: id + '.pdf', url: '/' + id, type: 'application/pdf', size: 10 }]));
  window.turnOff = (value) => flushSync(() => setOff(value));
  const deliver = async (text, extra, come) => {
    const ids = files.map((file) => file.id);
    // As the chat does: they leave the box at the press, and come back if the message is not sent.
    setFiles([]);
    try {
      await come?.();
      await answer({ room, text: text.trim(), ...(ids.length ? { files: ids } : {}), ...extra });
    } catch (error) { setFiles((all) => [...files, ...all]); throw error; }
  };
  return <RichComposer draftKey={chatDraftKey(who, room.split('/')[0], room.split('/')[1])} placeholder={'Message ' + room} spaceId="a" disabled={off}
    onSend={(html, text, turn) => deliver(text, {}, async () => { await turn.come(); window.htmls.push(html); })} onScheduleSend={(at, html, text) => deliver(text, { scheduled: true })}
    onSlashCommand={async (name, args) => { await answer({ room, command: name, args }); }}
    onEditLastMessage={() => window.commands.push('edit last')}
    pendingFiles={files} onRemovePendingFile={() => {}} onFileSelect={() => {}} onPaste={() => {}} uploading={false} uploadProgress={0} />;
}
function Page() {
  const [room, setRoom] = useState('a');
  window.show = (next) => flushSync(() => setRoom(next));
  return <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
    <p data-room={room}>{room}</p><input aria-label="Search" /><Room key={room} room={room} /></div>;
}
createRoot(document.getElementById('root')).render(<Page />);`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    loader: { '.css': 'empty' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
  });
  bundle = result.outputFiles[0].text;
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', '@import "tailwindcss" source(none);\n@source "../components/rich-composer.tsx";');
  css = (await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') })).css;
  browser = await chromium.launch({ headless: !process.env.DEFT_TEST_HEADED, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const HEAD = '<meta name="viewport" content="width=device-width">';

async function open(t: any, options: object = {}) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, ...options });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', (route: any) => (new URL(route.request().url()).pathname === '/chat'
    ? route.fulfill({ contentType: 'text/html', body: `<!doctype html>${HEAD}<div id="root"></div>` }) : route.abort()));
  const load = async () => {
    await page.goto(`${ORIGIN}/chat`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: 'window.__name = (value) => value;' });
    await page.addScriptTag({ content: bundle });
    await page.locator('.deft-editor').waitFor();
  };
  await load();
  const box = page.locator('.deft-editor');
  const w = (name: string): Promise<any> => page.evaluate((key: string) => (window as any)[key], name);
  return {
    context, page, box, load, w,
    set: (values: object) => page.evaluate((all: object) => { Object.assign(window, all); }, values),
    show: async (room: string) => { await page.evaluate((next: string) => (window as any).show(next), room); await page.locator(`[data-room="${room}"]`).waitFor(); await box.waitFor(); },
    text: async () => (await box.innerText()).trim().replace(/\n+/g, '|'),
    inBox: () => page.evaluate(() => document.activeElement?.classList.contains('deft-editor') ?? false),
    calls: (count: number) => page.waitForFunction((n: number) => (window as any).calls.length >= n, count),
    settle: (no?: string) => page.evaluate(async (why?: string) => { (window as any).held.shift()(why); await new Promise((resolve) => setTimeout(resolve, 60)); }, no),
    texts: async () => (await w('sent')).map((entry: any) => entry.text),
    write: async (words: string) => { await box.click(); await page.keyboard.type(words); },
  };
}
const SEND = 'Send message from composer toolbar';

for (const delay of [20, 300, 3000]) {
  for (const how of ['Enter', 'the Send button']) {
    test(`a send of ${delay} ms with ${how} keeps the cursor, and what is typed meanwhile is the next message`, async (t) => {
      const b = await open(t);
      await b.set({ delay });
      await b.write('first one');
      if (how === 'Enter') await b.page.keyboard.press('Enter');
      else await b.page.getByRole('button', { name: SEND }).click();
      await b.page.keyboard.type('gr and more', { delay: 5 });
      assert.equal(await b.inBox(), true, 'the cursor is in the box');
      await b.page.waitForFunction(() => (window as any).sent.length === 1);
      await b.page.waitForTimeout(50);
      await b.page.keyboard.type(' words');
      assert.equal(await b.text(), 'gr and more words');
      assert.deepEqual(await b.w('shortcuts'), []);
      assert.equal(await b.w('blurs'), 0, 'the box never lost the focus');
      await b.page.keyboard.press('Enter');
      await b.page.waitForFunction(() => (window as any).sent.length === 2);
      assert.deepEqual(await b.texts(), ['first one', 'gr and more words']);
      assert.equal(await b.text(), '');
    });
  }
}

test('messages sent while another is on its way go one after the other, once each', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.press('Enter');
  for (const words of ['two', 'three']) { await b.page.keyboard.type(words); await b.page.keyboard.press('Enter'); }
  await b.page.keyboard.type('four');
  assert.deepEqual((await b.w('calls')).map((entry: any) => entry.text), ['one'], 'the next one waits');
  for (const count of [2, 3]) { await b.settle(); await b.calls(count); }
  await b.settle();
  assert.deepEqual(await b.texts(), ['one', 'two', 'three']);
  assert.equal(await b.text(), 'four');
  assert.equal(await b.inBox(), true);
});

test('a refused message comes back before the newer text, also with others waiting, and can be sent again', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('two');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('thr');
  await b.settle('This message is too long.');
  await b.page.getByRole('alert').filter({ hasText: 'This message is too long.' }).waitFor();
  assert.equal(await b.text(), 'one|two|thr');
  await b.page.keyboard.type('ee');
  assert.equal(await b.text(), 'one|two|three', 'the cursor stayed where it was');
  assert.equal((await b.w('calls')).length, 1, 'the waiting one did not go ahead of it');
  await b.page.keyboard.press('Enter');
  await b.calls(2);
  await b.settle();
  assert.deepEqual(await b.texts(), ['one\n\ntwo\n\nthree']);
  assert.equal(await b.page.getByRole('alert').count(), 0);

  // Nothing newer: the text is back as it was, with the cursor at its end.
  await b.page.keyboard.type('**Failed** to fetch');
  await b.page.keyboard.press('Enter');
  await b.calls(3);
  await b.settle('Failed to fetch');
  await b.page.keyboard.type('!');
  assert.equal(await b.text(), 'Failed to fetch!');
  await b.page.keyboard.press('Backspace');
  await b.page.keyboard.press('Enter');
  await b.calls(4);
  await b.settle();
  const htmls = await b.w('htmls');
  assert.equal(htmls[3], htmls[2], 'sent again unchanged, so the server can tell it is the same message');
});

test('undo and redo after sending never bring the sent text back', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('keep this word');
  await b.page.keyboard.press('Control+Shift+ArrowLeft');
  await b.page.keyboard.press('Delete');
  await b.page.keyboard.press('Enter');
  for (const keys of ['Control+Z', 'Control+Z', 'Control+Z', 'Control+Shift+Z']) await b.page.keyboard.press(keys);
  assert.equal(await b.text(), '');
  await b.page.keyboard.type('next');
  await b.settle();
  await b.page.keyboard.press('Control+Z');
  await b.page.keyboard.press('Control+Z');
  assert.equal(await b.text(), '');
  await b.page.keyboard.press('Control+Shift+Z');
  assert.equal(await b.text(), 'next');
});

test('a paste while a message is on its way is kept for the next one', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.box.evaluate((box: HTMLElement) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'pasted');
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  assert.equal(await b.text(), 'pasted');
  await b.settle();
  assert.equal(await b.text(), 'pasted');
  assert.deepEqual(await b.texts(), ['one']);
});

test('writing with an input method goes on while a message is sent, and through a refusal', async (t) => {
  const b = await open(t);
  const cdp = await b.context.newCDPSession(b.page);
  const compose = (words: string) => cdp.send('Input.imeSetComposition', { text: words, selectionStart: words.length, selectionEnd: words.length });
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await compose('に');
  await compose('にほ');
  await b.settle('Not allowed');
  await compose('にほん');
  await cdp.send('Input.insertText', { text: '日本' });
  assert.equal(await b.text(), 'one|日本');

  // Send pressed in the middle of a word, as a phone keyboard always has one open.
  await compose('go');
  await b.page.getByRole('button', { name: SEND }).click();
  await b.calls(2);
  await compose('n');
  await compose('ne');
  await cdp.send('Input.insertText', { text: 'next' });
  await b.settle();
  assert.deepEqual(await b.texts(), ['one\n\n日本go']);
  assert.equal(await b.text(), 'next');
  assert.equal(await b.w('blurs'), 0);
});

test('a file goes with the message it was sent with, and not with the one that waited', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.page.evaluate(() => (window as any).attach('plan'));
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('two');
  await b.page.keyboard.press('Enter');
  await b.settle();
  await b.calls(2);
  await b.settle();
  assert.deepEqual(await b.w('sent'), [{ room: 'a', text: 'one', files: ['plan'] }, { room: 'a', text: 'two' }]);

  // Only a file: the box is empty, and a second press sends nothing more.
  await b.page.evaluate(() => (window as any).attach('photo'));
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.press('Enter');
  await b.settle();
  assert.equal((await b.w('calls')).length, 3);
});

test('what is attached after Send is for the next message, not for one that waits', async (t) => {
  const b = await open(t);
  const attach = (id: string) => b.page.evaluate((name: string) => (window as any).attach(name), id);
  const send = async (words: string) => { await b.page.keyboard.type(words); await b.page.keyboard.press('Enter'); };
  await b.set({ hold: true });
  await b.box.click();
  await send('one');
  await send('two');
  await attach('late');
  await b.settle();
  await b.calls(2);
  await b.settle();
  assert.deepEqual(await b.w('sent'), [{ room: 'a', text: 'one' }, { room: 'a', text: 'two' }]);
  await send('three');
  await b.calls(3);
  await b.settle();
  assert.deepEqual((await b.w('sent'))[2], { room: 'a', text: 'three', files: ['late'] });

  // Each waiting message has its own.
  await b.set({ sent: [], calls: [] });
  await attach('plan');
  await send('one');
  await attach('photo');
  await send('two');
  await attach('notes');
  await send('three');
  await send('four');
  for (const count of [2, 3, 4]) { await b.settle(); await b.calls(count); }
  await b.settle();
  assert.deepEqual(await b.w('sent'), [
    { room: 'a', text: 'one', files: ['plan'] }, { room: 'a', text: 'two', files: ['photo'] },
    { room: 'a', text: 'three', files: ['notes'] }, { room: 'a', text: 'four' },
  ]);
});

test('a command that waits leaves the attached file to the message after it', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.evaluate(() => (window as any).attach('plan'));
  for (const words of ['/remind 5m tea', 'two']) { await b.page.keyboard.type(words); await b.page.keyboard.press('Enter'); }
  for (const count of [2, 3]) { await b.settle(); await b.calls(count); }
  await b.settle();
  assert.deepEqual((await b.w('sent')).slice(1), [{ room: 'a', command: 'remind', args: '5m tea' }, { room: 'a', text: 'two', files: ['plan'] }]);
});

test('switching the room while messages are on their way: both arrive in their room, and no text shows in the other', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('two');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('half');
  await b.show('b');
  assert.equal(await b.text(), '');
  await b.settle();
  await b.calls(2);
  await b.show('a');
  assert.equal(await b.text(), 'half', 'only what was not sent yet');
  await b.settle();
  assert.deepEqual(await b.w('sent'), [{ room: 'a', text: 'one' }, { room: 'a', text: 'two' }]);
  assert.equal(await b.text(), 'half');
});

test('a message refused after the room was left is kept in its own room, before newer text', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  for (const back of [false, true]) {
    await b.show('a/thread');
    await b.write('one');
    await b.page.keyboard.press('Enter');
    await b.page.keyboard.type('two');
    await b.page.keyboard.press('Enter');
    await b.page.keyboard.type('half');
    await b.show('a');
    if (back) await b.show('a/thread');
    await b.settle('No access');
    if (back) await b.page.getByRole('alert').filter({ hasText: 'No access' }).waitFor();
    else { assert.equal(await b.text(), '', 'nothing in the other room'); await b.show('a/thread'); }
    assert.equal(await b.text(), 'one|two|half');
    await b.box.click();
    await b.page.keyboard.press('Control+A');
    await b.page.keyboard.press('Delete');
  }
});

test('left with a command waiting: what was sent before it goes, and the command and what followed it are back, in order', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  for (const no of [undefined, 'No access']) {
    await b.set({ calls: [] });
    for (const [at, words] of ['one', 'two', '/remind 5m tea', 'three'].entries()) {
      await b.write(words);
      if (at === 3) await b.page.evaluate(() => (window as any).attach('plan'));
      await b.page.keyboard.press('Enter');
    }
    await b.page.keyboard.type('half');
    await b.show('b');
    await b.settle();
    await b.calls(2);
    await b.settle(no);
    assert.deepEqual((await b.w('calls')).map((entry: any) => entry.text), ['one', 'two']);
    await b.show('a');
    assert.equal(await b.text(), `${no ? 'two|' : ''}/remind 5m tea|three|half`);
    await b.box.click();
    await b.page.keyboard.press('Control+A');
    await b.page.keyboard.press('Delete');
  }
});

test('commands and messages of one box run in the order they were sent, and a refused command brings back what followed it', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  for (const words of ['/remind 5m tea', 'two', '/remind 9m cake', 'four']) { await b.write(words); await b.page.keyboard.press('Enter'); }
  assert.equal((await b.w('calls')).length, 1);
  for (const count of [2, 3]) { await b.settle(); await b.calls(count); }
  assert.deepEqual((await b.w('calls')).map((entry: any) => entry.text ?? entry.args), ['5m tea', 'two', '9m cake']);
  await b.settle('Failed to set reminder');
  await b.page.getByRole('alert').filter({ hasText: 'Failed to set reminder' }).waitFor();
  assert.equal(await b.text(), '/remind 9m cake|four');
  assert.equal((await b.w('calls')).length, 3);
});

test('a waiting message is not sent once the person has signed out', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('two');
  await b.page.keyboard.press('Enter');
  await b.show('b');
  await b.page.evaluate(() => (window as any).signOut());
  await b.settle();
  assert.equal((await b.w('calls')).length, 1);
  await b.show('a');
  assert.equal(await b.text(), '');
});

test('a reload while messages are on their way brings back only what had not left yet', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('two');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('half');
  await b.load();
  assert.equal(await b.text(), 'two|half');

  await b.box.click();
  await b.page.keyboard.press('Control+A');
  await b.set({ hold: true });
  await b.page.keyboard.type('three');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('four');
  await b.page.keyboard.press('Enter');
  await b.show('b');
  await b.load();
  assert.equal(await b.text(), 'four', 'also when the room had been left');
});

test('the focus is not taken from another field, before or after the answer', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  for (const no of [undefined, 'No access']) {
    await b.write('one');
    await b.page.keyboard.press('Enter');
    await b.page.getByLabel('Search').click();
    await b.page.keyboard.type('gr');
    await b.settle(no);
    await b.page.keyboard.type('x');
    assert.equal(await b.page.getByLabel('Search').inputValue(), 'grx');
    await b.page.getByLabel('Search').fill('');
  }
  assert.equal(await b.text(), 'one');
});

test('Send with the keyboard puts the cursor in the box, and a double press keeps it there', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.getByRole('button', { name: SEND }).focus();
  await b.page.keyboard.press('Space');
  await b.page.waitForFunction(() => document.activeElement?.classList.contains('deft-editor'));
  await b.settle();
  await b.set({ shortcuts: [] }); // the Space on the button itself
  await b.page.keyboard.type('two');
  await b.page.getByRole('button', { name: SEND }).dblclick();
  await b.page.keyboard.type('gr');
  assert.equal(await b.text(), 'gr');
  await b.settle();
  assert.deepEqual(await b.texts(), ['one', 'two']);
  assert.deepEqual(await b.w('shortcuts'), []);
});

test('on a phone Send keeps the keyboard open, and does not open a closed one', async (t) => {
  const b = await open(t, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await b.set({ hold: true });
  const send = b.page.getByRole('button', { name: 'Send message', exact: true });
  await b.box.tap();
  await b.page.keyboard.type('one');
  await send.tap();
  await b.calls(1);
  const at = await send.boundingBox();
  await b.page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2); // once more, on the grey button
  await b.page.keyboard.type('two');
  await b.settle();
  assert.equal(await b.inBox(), true);
  assert.equal(await b.w('blurs'), 0);
  assert.equal(await b.text(), 'two');

  await b.box.evaluate((box: HTMLElement) => box.blur());
  await send.tap();
  await b.calls(2);
  assert.equal(await b.inBox(), false, 'not while it is on its way');
  await b.settle('No access');
  assert.equal(await b.inBox(), false, 'nor when it comes back');
  assert.equal(await b.text(), 'two');
});

test('slash commands and scheduled messages leave the box free in the same way', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('/remind 5m tea');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('after');
  await b.settle('Failed to set reminder');
  assert.equal(await b.text(), '/remind 5m tea|after');
  await b.page.keyboard.press('Control+A');
  await b.page.keyboard.type('/remind 5m tea');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('later');
  await b.settle();
  assert.deepEqual(await b.w('sent'), [{ room: 'a', command: 'remind', args: '5m tea' }]);

  await b.page.getByTitle('Schedule send').click();
  await b.page.getByRole('button', { name: 'In 1 hour' }).click();
  await b.calls(3);
  assert.equal(await b.page.getByRole('dialog', { name: 'Schedule send' }).isVisible(), true, 'open until it is saved');
  await b.settle('Failed to schedule message');
  assert.equal(await b.text(), 'later');
  await b.page.getByRole('button', { name: 'In 1 hour' }).click();
  await b.calls(4);
  await b.settle();
  assert.equal(await b.page.getByRole('dialog', { name: 'Schedule send' }).count(), 0);
  await b.page.waitForFunction(() => document.activeElement?.classList.contains('deft-editor'));
  assert.equal(await b.text(), '');
  assert.deepEqual((await b.w('sent'))[1], { room: 'a', text: 'later', scheduled: true });
});

test('ArrowUp in the emptied box does not open an older message while one is on its way', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.press('ArrowUp');
  assert.deepEqual(await b.w('commands'), []);
  await b.settle();
  await b.page.keyboard.press('ArrowUp');
  assert.deepEqual(await b.w('commands'), ['edit last']);
});

test('a box that is off stays off through a send, and a waiting message comes back to it', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('one');
  await b.page.keyboard.press('Enter');
  await b.page.keyboard.type('two');
  await b.page.keyboard.press('Enter');
  await b.page.evaluate(() => (window as any).turnOff(true));
  await b.settle();
  assert.equal(await b.box.getAttribute('contenteditable'), 'false');
  assert.equal(await b.text(), 'two');
  assert.equal((await b.w('calls')).length, 1);
});

test('a command in a box that was closed and opened again waits for the message still on its way, and comes back when its box closes', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  const send = async (words: string) => { await b.write(words); await b.page.keyboard.press('Enter'); };
  await send('one');
  await b.show('b');
  await b.show('a');
  await send('/remind 5m tea');
  await b.page.waitForTimeout(100);
  assert.equal((await b.w('calls')).length, 1, 'it waits');
  await b.show('b');
  await b.show('a');
  assert.equal(await b.text(), '/remind 5m tea');
  await b.page.keyboard.press('Control+End');
  await b.box.press('Enter');
  await b.settle();
  await b.calls(2);
  await b.settle();
  assert.deepEqual(await b.w('sent'), [{ room: 'a', text: 'one' }, { room: 'a', command: 'remind', args: '5m tea' }]);
  assert.equal(await b.text(), '');
});

test('a command without an answer holds nothing once its box is closed; refused later, it alone comes back', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  const send = async (words: string) => { await b.write(words); await b.page.keyboard.press('Enter'); };
  await send('/remind 5m tea');
  await send('two');
  assert.equal((await b.w('calls')).length, 1);
  await b.show('b');
  await b.calls(2);
  await b.show('a');
  await send('three');
  await b.page.waitForTimeout(100);
  assert.equal((await b.w('calls')).length, 2, 'the messages still go one after the other');
  await b.page.evaluate(() => (window as any).held.splice(1, 1)[0]());
  await b.calls(3);
  await b.page.keyboard.type('half');
  await b.settle('Failed to set reminder');
  await b.page.getByRole('alert').filter({ hasText: 'Failed to set reminder' }).waitFor();
  assert.equal(await b.text(), '/remind 5m tea|half');
  await b.settle();
  assert.deepEqual(await b.texts(), ['two', 'three']);
});

test('a command that ran in a closed box puts nothing in the box of the next session', async (t) => {
  const b = await open(t);
  await b.set({ hold: true });
  await b.write('/remind 5m tea');
  await b.page.keyboard.press('Enter');
  await b.calls(1);
  await b.show('b');
  await b.page.evaluate(() => (window as any).signOut());
  await b.settle('Failed to set reminder');
  await b.show('a');
  assert.equal(await b.text(), '');
  assert.equal(await b.page.getByRole('alert').count(), 0);
});
