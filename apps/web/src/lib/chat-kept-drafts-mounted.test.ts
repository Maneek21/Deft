import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Kept drafts (lib/chat-drafts.ts) with the real RichComposer in Chromium: a
// half-written message survives a channel switch and a reload, comes back
// only in the composer it was typed in (channel or thread), is gone at once
// after a send the server accepts, stays after a failed send, is cleared by
// sign-out (api.clearTokens), waits for the same person after a session that ended by itself, and no request ever carries its text.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
let bundle = '';
let browser: any;

before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { RichComposer } from ${JSON.stringify(path.join(web, 'src/components/rich-composer.tsx'))};
import { api } from ${JSON.stringify(path.join(web, 'src/lib/api.ts'))};
import { chatDraftKey, keepOnlyChatDraftsFor } from ${JSON.stringify(path.join(web, 'src/lib/chat-drafts.ts'))};
const who = { orgId: 'org-juniper', userId: 'user-riley' };
keepOnlyChatDraftsFor(who); // what the auth context does when /me confirms the session
const keys = {
  channelA: chatDraftKey(who, 'space-a'), channelB: chatDraftKey(who, 'space-b'),
  threadX: chatDraftKey(who, 'space-a', 'root-x'), threadY: chatDraftKey(who, 'space-a', 'root-y'),
  signedOut: chatDraftKey(null, 'space-a'),
};
window.__sent = []; window.__fail = false;
let show = () => {};
function Probe() {
  const [k, setK] = useState(new URLSearchParams(location.search).get('k') || 'channelA');
  show = setK;
  return createElement('div', null,
    createElement('p', { 'data-showing': k }, k),
    createElement(RichComposer, {
      key: k, draftKey: keys[k], placeholder: 'Message ' + k, spaceId: 'space-a',
      onSend: async (html, text, turn) => {
        await turn.come();
        // __hold keeps the send in flight until the test calls __release(accepted).
        if (window.__hold) await new Promise((resolve, reject) => { window.__release = (ok) => (ok ? resolve() : reject(new Error('Could not send'))); });
        if (window.__fail) throw new Error('Could not send');
        window.__sent.push(text);
      },
      pendingFiles: [], onRemovePendingFile() {}, onFileSelect() {}, onPaste() {}, uploading: false, uploadProgress: 0,
    }));
}
window.__show = (k) => flushSync(() => show(k));
window.__signOut = () => api.clearTokens();
window.__sessionEnds = () => api.clearTokens({ keepDrafts: true }); // what a refused renewal does
window.__confirm = (person) => keepOnlyChatDraftsFor(person); // the next /me
window.__drafts = () => Object.keys(sessionStorage).filter((key) => key.startsWith('deft-chat-draft:')).sort();
createRoot(document.getElementById('root')).render(createElement(Probe));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** A fresh tab (its own sessionStorage); `requests` lists every request it makes, with its body. */
async function openTab() {
  const context = await browser.newContext();
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const requests: string[] = [];
  tab.on('request', (request: any) => { requests.push(`${request.method()} ${request.url()} ${request.postData() ?? ''}`); });
  await tab.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin === ORIGIN && url.pathname === '/chat') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    return route.abort();
  });
  return { context, tab, requests };
}
async function load(tab: any, k = 'channelA') {
  await tab.goto(`${ORIGIN}/chat?k=${k}`);
  await tab.addScriptTag({ content: 'window.__name = (value) => value;' });
  await tab.addScriptTag({ content: bundle });
  await tab.locator(`[data-showing="${k}"]`).waitFor();
  await tab.locator('.deft-editor').waitFor();
}
async function show(tab: any, k: string) {
  await tab.evaluate((key: string) => (window as any).__show(key), k);
  await tab.locator(`[data-showing="${k}"]`).waitFor();
  await tab.locator('.deft-editor').waitFor();
}
const text = (tab: any) => tab.locator('.deft-editor').innerText().then((value: string) => value.trim());
const drafts = (tab: any): Promise<string[]> => tab.evaluate(() => (window as any).__drafts());

test('a draft survives a channel switch (even inside 400 ms) and a reload, and comes back only in its own composer', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Venue deposit is due Friday');
    await show(tab, 'channelB'); // no wait: the switch itself keeps it
    assert.equal(await text(tab), '', 'channel B starts empty');
    await show(tab, 'channelA');
    assert.equal(await text(tab), 'Venue deposit is due Friday');

    await show(tab, 'threadX');
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Reply only for thread X');
    await show(tab, 'threadY');
    assert.equal(await text(tab), '', 'thread Y does not get thread X\'s draft');
    await show(tab, 'channelA');
    assert.equal(await text(tab), 'Venue deposit is due Friday', 'the channel keeps its own draft, not the thread\'s');

    await load(tab, 'channelA');
    assert.equal(await text(tab), 'Venue deposit is due Friday', 'after a reload');
    await show(tab, 'threadX');
    assert.equal(await text(tab), 'Reply only for thread X', 'thread X after a reload');
    await show(tab, 'channelB');
    assert.equal(await text(tab), '');
  } finally {
    await context.close();
  }
});

test('a send the server accepts removes the draft at once; a failed send keeps the text and the draft', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Catering order confirmed');
    await tab.waitForTimeout(600);
    assert.equal((await drafts(tab)).length, 1);
    await tab.keyboard.press('Enter');
    await tab.waitForFunction(() => (window as any).__sent.length === 1);
    assert.deepEqual(await drafts(tab), [], 'gone straight after the send');
    await load(tab);
    assert.equal(await text(tab), '', 'nothing comes back after a reload');

    await tab.evaluate(() => { (window as any).__fail = true; });
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('This one will fail');
    await tab.keyboard.press('Enter');
    await tab.getByRole('alert').filter({ hasText: 'Could not send' }).waitFor();
    assert.equal(await text(tab), 'This one will fail');
    await tab.waitForTimeout(600);
    assert.equal((await drafts(tab)).length, 1, 'the failed message is still kept');
  } finally {
    await context.close();
  }
});

/** Types `words` in channel A, sends with the server holding the reply, and switches to channel B mid-send. */
async function sendAndLeave(tab: any, words: string) {
  await tab.locator('.deft-editor').click();
  await tab.keyboard.type(words);
  await tab.evaluate(() => { (window as any).__hold = true; });
  await tab.keyboard.press('Enter');
  await tab.waitForFunction(() => typeof (window as any).__release === 'function');
  await show(tab, 'channelB');
}

test('a send the server accepts after you switched away leaves no draft to send twice', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await sendAndLeave(tab, 'Shuttle leaves at nine');
    await tab.evaluate(() => (window as any).__release(true));
    await tab.waitForFunction(() => (window as any).__sent.length === 1);
    assert.deepEqual(await drafts(tab), []);
    await show(tab, 'channelA');
    assert.equal(await text(tab), '', 'the sent text does not come back');
  } finally {
    await context.close();
  }
});

test('a send that fails after you switched away keeps the draft', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await sendAndLeave(tab, 'Shuttle leaves at ten');
    await tab.evaluate(() => (window as any).__release(false));
    await tab.waitForTimeout(300);
    await show(tab, 'channelA');
    assert.equal(await text(tab), 'Shuttle leaves at ten');
  } finally {
    await context.close();
  }
});

test('new text typed before the server accepts the send is kept', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await sendAndLeave(tab, 'Shuttle leaves at noon');
    await show(tab, 'channelA');
    await tab.locator('.deft-editor').click();
    await tab.keyboard.press('Control+A');
    await tab.keyboard.type('Second shuttle at one');
    await show(tab, 'channelB');
    await tab.evaluate(() => (window as any).__release(true));
    await tab.waitForFunction(() => (window as any).__sent.length === 1);
    await show(tab, 'channelA');
    assert.equal(await text(tab), 'Second shuttle at one');
  } finally {
    await context.close();
  }
});

test('coming back while the send is still in flight shows no copy to send twice, whether it is accepted or fails', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await sendAndLeave(tab, 'Shuttle leaves at two');
    await show(tab, 'channelA');
    assert.equal(await text(tab), '', 'back before the answer: no second copy');
    await tab.evaluate(() => (window as any).__release(true));
    await tab.waitForFunction(() => (window as any).__sent.length === 1);
    await show(tab, 'channelB');
    await show(tab, 'channelA');
    assert.equal(await text(tab), '', 'accepted: nothing comes back');

    await sendAndLeave(tab, 'Shuttle leaves at three');
    await show(tab, 'channelA');
    await tab.evaluate(() => (window as any).__release(false));
    await tab.waitForTimeout(300);
    await show(tab, 'channelB');
    await show(tab, 'channelA');
    assert.equal(await text(tab), 'Shuttle leaves at three', 'failed: the text is kept for the next visit');
  } finally {
    await context.close();
  }
});

test('what is put in the box while a send is in flight is the next message, and the accepted one is never offered again', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Shuttle leaves at five');
    await tab.evaluate(() => { (window as any).__hold = true; });
    await tab.keyboard.press('Enter');
    await tab.waitForFunction(() => typeof (window as any).__release === 'function');
    // What the emoji button, a mention pick or a format toggle does: a command, not typing.
    await tab.evaluate(() => (document.querySelector('.deft-editor') as any).editor.chain().insertContent(' 🎉').run());
    assert.equal(await text(tab), '🎉', 'the sent text has left the box');
    await tab.evaluate(() => (window as any).__release(true));
    await tab.waitForFunction(() => (window as any).__sent.length === 1);
    assert.deepEqual(await tab.evaluate(() => (window as any).__sent), ['Shuttle leaves at five'], 'nothing is added to the message being sent');
    assert.equal(await text(tab), '🎉', 'accepted: only the newer text is there');
    await show(tab, 'channelB');
    await show(tab, 'channelA');
    assert.equal(await text(tab), '🎉', 'and the sent text does not come back');
    await tab.locator('.deft-editor').click();
    await tab.keyboard.press('Control+A');
    await tab.keyboard.press('Delete');
    await show(tab, 'channelB');
    assert.deepEqual(await drafts(tab), []);
  } finally {
    await context.close();
  }
});

test('a reload while a send is in flight brings no copy back', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Shuttle leaves at four');
    await tab.waitForTimeout(600);
    await tab.evaluate(() => { (window as any).__hold = true; });
    await tab.keyboard.press('Enter');
    await tab.waitForFunction(() => typeof (window as any).__release === 'function');
    await load(tab);
    assert.equal(await text(tab), '');
    assert.deepEqual(await drafts(tab), []);
  } finally {
    await context.close();
  }
});

test('sign-out clears every kept draft in the tab, even one typed just before it', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Channel draft');
    await show(tab, 'threadX');
    assert.equal((await drafts(tab)).length, 1);
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Thread draft');
    // Sign out before the 400 ms save, then leave the thread: the late save must not land.
    await tab.evaluate(() => (window as any).__signOut());
    await show(tab, 'channelB');
    await tab.waitForTimeout(600);
    assert.deepEqual(await drafts(tab), []);
    await load(tab, 'channelA');
    assert.equal(await text(tab), '');
  } finally {
    await context.close();
  }
});

test('a session that ends by itself keeps the drafts, the last words too, for that person only', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Half a sentence about the venue');
    // Inside the 400 ms before a draft is saved.
    await tab.evaluate(() => (window as any).__sessionEnds());
    await show(tab, 'channelB');
    assert.equal((await drafts(tab)).length, 1);
    await load(tab, 'channelA'); // the same person, signed in again
    assert.equal(await text(tab), 'Half a sentence about the venue');
    await tab.evaluate(() => { (window as any).__sessionEnds(); (window as any).__confirm({ orgId: 'org-juniper', userId: 'user-sam' }); });
    assert.deepEqual(await drafts(tab), [], 'somebody else signed in: gone');
  } finally {
    await context.close();
  }
});

test('a message on its way when the session ends by itself is kept for that person only, in the box it was sent from or left', async () => {
  for (const leave of [false, true]) {
    const { context, tab } = await openTab();
    try {
      await load(tab);
      await tab.locator('.deft-editor').click();
      await tab.keyboard.type('Shuttle leaves at six');
      await tab.evaluate(() => { (window as any).__hold = true; });
      await tab.keyboard.press('Enter');
      await tab.waitForFunction(() => typeof (window as any).__release === 'function');
      if (leave) await show(tab, 'channelB');
      // The server refuses the message because the session is over.
      await tab.evaluate(() => { (window as any).__sessionEnds(); (window as any).__release(false); });
      await tab.waitForTimeout(300);
      await show(tab, 'threadX');
      assert.equal((await drafts(tab)).length, 1);
      await load(tab, 'channelA'); // the same person, signed in again
      assert.equal(await text(tab), 'Shuttle leaves at six');
      await tab.evaluate(() => { (window as any).__sessionEnds(); (window as any).__confirm({ orgId: 'org-juniper', userId: 'user-sam' }); });
      assert.deepEqual(await drafts(tab), [], 'somebody else signed in: gone');
    } finally {
      await context.close();
    }
  }
});

test('a message on its way when the session ends by itself is gone after a sign-out in another tab', async () => {
  const { context, tab } = await openTab();
  try {
    await load(tab);
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Shuttle leaves at six');
    await tab.evaluate(() => { (window as any).__hold = true; });
    await tab.keyboard.press('Enter');
    await tab.waitForFunction(() => typeof (window as any).__release === 'function');
    await show(tab, 'channelB');
    await tab.evaluate(() => {
      (window as any).__sessionEnds();
      localStorage.removeItem('deft-chat-drafts-of'); // what a sign-out in another tab leaves
      (window as any).__release(false);
    });
    await tab.waitForTimeout(300);
    assert.deepEqual(await drafts(tab), []);
    // The same person signs in again, without a reload.
    await tab.evaluate(() => (window as any).__confirm({ orgId: 'org-juniper', userId: 'user-riley' }));
    await show(tab, 'channelA');
    assert.equal(await text(tab), '');
    assert.equal(await tab.getByText('Could not send').count(), 0);
  } finally {
    await context.close();
  }
});

test('nobody signed in keeps nothing, and no request ever carries draft text', async () => {
  const { context, tab, requests } = await openTab();
  try {
    await load(tab, 'signedOut');
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Unsigned words');
    await tab.waitForTimeout(600);
    assert.deepEqual(await drafts(tab), []);

    await show(tab, 'channelA');
    await tab.locator('.deft-editor').click();
    await tab.keyboard.type('Secret launch codename Quarry');
    await show(tab, 'channelB');
    await load(tab, 'channelA');
    assert.equal(await text(tab), 'Secret launch codename Quarry');
    const carrying = requests.filter((line) => /Quarry|Unsigned words/.test(line));
    assert.deepEqual(carrying, [], 'no request carries the draft');
  } finally {
    await context.close();
  }
});
