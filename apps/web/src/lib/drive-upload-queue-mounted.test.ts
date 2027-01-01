import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The real upload queue (useDriveUploads in components/drive/drive-upload.tsx), mounted in
// Chromium with the API mocked. Sol re-test (#708 at a9d995246): with uploads waiting in the queue,
// files switched off (capabilities false, or a 404) must start nothing more: what is queued fails,
// what is sending is cancelled, and a file added while off is never sent.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const launch = () => chromium.launch(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {});
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const OFF = 'Files aren’t switched on in this workspace.';

const upload = path.join(web, 'src/components/drive/drive-upload.tsx');

let bundled: string | null = null;
async function bundle(): Promise<string> {
  bundled ??= await bundleOf(`import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { useDriveUploads } from ${JSON.stringify(upload)};
function Harness() {
  const [enabled, setEnabled] = useState(true);
  const uploads = useDriveUploads({ maxBytes: 1000000, enabled, onUploaded: () => {} });
  window.__switchOff = () => setEnabled(false);
  // Off and straight back on, each committed at once: cancelled uploads settle after files are on again.
  window.__offAndOn = () => { flushSync(() => setEnabled(false)); flushSync(() => setEnabled(true)); };
  window.__cancel = (name) => uploads.cancel(uploads.items.find((item) => item.name === name).key);
  window.__add = (names) => uploads.add(names.map((name) => new File(['notes'], name, { type: 'text/plain' })), { driveId: 'd1', folderId: null });
  return createElement('ul', null, uploads.items.map((item) =>
    createElement('li', { key: item.key, 'data-name': item.name, 'data-status': item.status, 'data-message': item.message ?? '' }, item.name)));
}
createRoot(document.getElementById('root')).render(createElement(Harness));`);
  return bundled;
}

async function bundleOf(contents: string): Promise<string> {
  const result = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
  });
  return result.outputFiles[0].text as string;
}

type Item = { name: string; status: string; message: string };
const signIn = (tab: any, who: string) => tab.evaluate((token: string) => {
  localStorage.setItem('deft-access-token', token);
  localStorage.setItem('deft-refresh-token', token);
}, who);

/** Two uploads start in the same tick, so their requests may arrive in either order. */
const sorted = (names: string[]): string[] => [...names].sort();
const itemsOf = (tab: any): Promise<Item[]> => tab.$$eval('li', (rows: Element[]) => rows.map((row) => ({
  name: row.getAttribute('data-name') ?? '', status: row.getAttribute('data-status') ?? '', message: row.getAttribute('data-message') ?? '',
})));

test('mounted: files switched off while uploads wait, nothing more is sent; what waited fails and what was sending is cancelled', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage();
    tab.setDefaultTimeout(15_000);
    /** Every upload the queue sent, as the requests arrived. Each one is held open until the test ends. */
    const sent: string[] = [];
    await tab.route('**/*', (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/upload-queue') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' });
      if (request.method() === 'POST' && url.pathname === '/api/drive-files') {
        sent.push(decodeURIComponent(request.headers()['x-deft-file-name'] ?? ''));
        return; // held: the upload stays "sending" until it is cancelled
      }
      return route.abort();
    });
    await tab.goto(`${ORIGIN}/upload-queue`);
    await signIn(tab, 'priya');
    await tab.addScriptTag({ content: await bundle() });
    await tab.waitForFunction(() => typeof (window as any).__add === 'function');

    await tab.evaluate(() => (window as any).__add(['one.txt', 'two.txt', 'three.txt']));
    const end = Date.now() + 15_000;
    while (sent.length < 2 && Date.now() < end) await tab.waitForTimeout(50);
    assert.deepEqual(sorted(sent), ['one.txt', 'two.txt'], 'two upload at once, the third waits');

    await tab.evaluate(() => (window as any).__switchOff());
    await tab.waitForFunction(() => [...document.querySelectorAll('li')].every((row) => row.getAttribute('data-status') === 'failed'));
    await tab.evaluate(() => (window as any).__add(['four.txt']));
    await tab.waitForSelector('li[data-name="four.txt"]');
    await tab.waitForTimeout(1000);

    assert.deepEqual(sorted(sent), ['one.txt', 'two.txt'], 'nothing is sent after files are switched off');
    const items = await itemsOf(tab);
    assert.deepEqual(items.map((item) => item.name), ['one.txt', 'two.txt', 'three.txt', 'four.txt']);
    for (const item of items) {
      assert.equal(item.status, 'failed', `${item.name} failed`);
      assert.equal(item.message, OFF, `${item.name} says files are off`);
    }
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: files off and straight back on: what was cancelled still says files were off, nothing old restarts, and a new upload is sent', async () => {
  const browser = await launch();
  try {
    const tab = await browser.newPage();
    tab.setDefaultTimeout(15_000);
    const sent: string[] = [];
    await tab.route('**/*', (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/upload-queue') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' });
      if (request.method() === 'POST' && url.pathname === '/api/drive-files') {
        sent.push(decodeURIComponent(request.headers()['x-deft-file-name'] ?? ''));
        return; // held
      }
      return route.abort();
    });
    await tab.goto(`${ORIGIN}/upload-queue`);
    await signIn(tab, 'priya');
    await tab.addScriptTag({ content: await bundle() });
    await tab.waitForFunction(() => typeof (window as any).__add === 'function');

    await tab.evaluate(() => (window as any).__add(['one.txt', 'two.txt', 'three.txt']));
    const end = Date.now() + 15_000;
    while (sent.length < 2 && Date.now() < end) await tab.waitForTimeout(50);
    assert.deepEqual(sorted(sent), ['one.txt', 'two.txt']);

    await tab.evaluate(() => (window as any).__offAndOn());
    await tab.waitForFunction(() => [...document.querySelectorAll('li')].every((row) => row.getAttribute('data-status') === 'failed'));
    // Cancelling one that already ended changes nothing.
    await tab.evaluate(() => (window as any).__cancel('three.txt'));
    await tab.waitForTimeout(500);
    assert.deepEqual(sorted(sent), ['one.txt', 'two.txt'], 'nothing cancelled or waiting restarts when files are on again');
    for (const item of await itemsOf(tab)) assert.deepEqual([item.status, item.message], ['failed', OFF], `${item.name} says files were off`);

    await tab.evaluate(() => (window as any).__add(['four.txt']));
    const again = Date.now() + 15_000;
    while (sent.length < 3 && Date.now() < again) await tab.waitForTimeout(50);
    assert.deepEqual(sorted(sent.slice(0, 2)), ['one.txt', 'two.txt']);
    assert.deepEqual(sent.slice(2), ['four.txt'], 'a new upload is sent once files are on again');
    await tab.close();
  } finally {
    await browser.close();
  }
});

// 169 L-115: a workspace whose file storage is full. The server refuses each upload with its own words
// (apps/api/test/workspace-limits.test.ts); Drive's upload list and the chat composer's upload line show them.
test('mounted: file storage full, Drive and chat both show the server’s reason', async () => {
  const FULL = 'This workspace has used its file storage (10 GB), so this file was not saved. Ask the workspace owner about more space. Everything else works as usual.';
  const script = await bundleOf(`import { createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { DriveUploadList, useDriveUploads } from ${JSON.stringify(upload)};
import { UploadProgress, useFileUpload } from ${JSON.stringify(path.join(web, 'src/components/file-upload.tsx'))};
function Harness() {
  const drive = useDriveUploads({ maxBytes: 1000000, enabled: true, onUploaded: () => { window.__saved = true; } });
  const chat = useFileUpload();
  const file = () => new File(['notes'], 'venue-plan.txt', { type: 'text/plain' });
  window.__drive = () => drive.add([file()], { driveId: 'd1', folderId: null });
  window.__chat = () => chat.uploadFiles([file()]);
  return createElement(Fragment, null,
    createElement(DriveUploadList, { items: drive.items, onCancel: drive.cancel, onDismiss: drive.dismissFinished }),
    createElement('div', { id: 'chat' }, createElement(UploadProgress, { progress: chat.progress, uploading: chat.uploading, error: chat.error, onDismissError: () => chat.setError(null) })));
}
createRoot(document.getElementById('root')).render(createElement(Harness));`);
  const browser = await launch();
  try {
    const tab = await browser.newPage();
    tab.setDefaultTimeout(15_000);
    const refused: string[] = [];
    await tab.route('**/*', (route: any) => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/uploads') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' });
      if (route.request().method() === 'POST' && (url.pathname === '/api/drive-files' || url.pathname === '/api/upload')) {
        refused.push(url.pathname);
        return route.fulfill({ status: 413, contentType: 'application/json', body: JSON.stringify({ error: FULL, code: 'WORKSPACE_STORAGE_FULL' }) });
      }
      return route.abort();
    });
    await tab.goto(`${ORIGIN}/uploads`);
    await signIn(tab, 'priya');
    await tab.addScriptTag({ content: script });
    await tab.waitForFunction(() => typeof (window as any).__drive === 'function');

    await tab.evaluate(() => (window as any).__drive());
    const uploads = tab.getByRole('region', { name: 'Uploads' });
    await uploads.getByText('1 upload failed').waitFor();
    await uploads.getByText(FULL, { exact: true }).waitFor();

    await tab.evaluate(() => (window as any).__chat());
    await tab.locator('#chat').getByText(FULL, { exact: true }).waitFor();
    assert.deepEqual(refused, ['/api/drive-files', '/api/upload'], 'each file is sent once: a full storage is not tried again');
    assert.equal(await tab.evaluate(() => (window as any).__saved ?? false), false, 'nothing is shown as saved');
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted: files sent from chat one after the other stop when the session ends', async () => {
  const script = await bundleOf(`import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useFileUpload } from ${JSON.stringify(path.join(web, 'src/components/file-upload.tsx'))};
function Harness() {
  const chat = useFileUpload();
  window.__send = (names) => { window.__done = null; void chat.uploadFiles(names.map((name) => new File(['notes'], name, { type: 'text/plain' }))).then((files) => { window.__done = files.length; }); };
  return createElement('p', null, 'ready');
}
createRoot(document.getElementById('root')).render(createElement(Harness));`);
  const browser = await launch();
  try {
    const tab = await browser.newPage();
    tab.setDefaultTimeout(15_000);
    const sent: string[] = [];
    let answer: () => Promise<void> = async () => {};
    await tab.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/uploads') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' });
      if (url.pathname !== '/api/upload') return route.abort();
      const name = /filename="([^"]+)"/.exec(route.request().postData() ?? '')?.[1] ?? '';
      sent.push(name);
      const reply = () => route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: name, url: `/${name}`, name, type: 'text/plain', size: 5 }) });
      if (name === 'first.txt') answer = reply; else await reply();
    });
    await tab.goto(`${ORIGIN}/uploads`);
    await signIn(tab, 'priya');
    await tab.addScriptTag({ content: script });
    await tab.getByText('ready').waitFor();

    for (const [switched, all] of [[false, ['first.txt', 'second.txt']], [true, ['first.txt']]] as const) {
      sent.length = 0;
      await tab.evaluate(() => (window as any).__send(['first.txt', 'second.txt']));
      for (const end = Date.now() + 5_000; sent.length < 1 && Date.now() < end;) await tab.waitForTimeout(20);
      if (switched) await signIn(tab, 'leo');
      await answer();
      await tab.waitForFunction(() => (window as any).__done !== null);
      assert.deepEqual(sent, all);
      assert.equal(await tab.evaluate(() => (window as any).__done), all.length);
    }
  } finally {
    await browser.close();
  }
});
