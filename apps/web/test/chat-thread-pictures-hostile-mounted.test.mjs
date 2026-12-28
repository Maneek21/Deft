// Hostile mounted tests: pictures in the thread side panel (blind tester, 167).
// Made-up people and files only. Mounts the real ThreadPanel against the test api.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { signIn } from './mounted/signed-in.mjs';

const web = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// One generic harness: each test describes its threads and how each file
// request answers (window.buildThreads / window.fileResponder) before mount.
async function buildAssets() {
  const contents = `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {ThreadPanel} from './src/components/thread-panel';
    import {THREAD_ROOT, THREAD_REPLY} from './test/mounted/deft-chat-fixtures';
    import {api} from '@/lib/api';
    const pngBytes = () => Uint8Array.from(atob('${PNG}'), (c) => c.charCodeAt(0));
    window.fileKit = {
      png: () => new Response(new Blob([pngBytes()], {type: 'image/png'}), {headers: {'content-type': 'image/png'}}),
      corrupt: () => new Response(new Blob(['definitely not a picture'], {type: 'image/png'}), {headers: {'content-type': 'image/png'}}),
      status: (status, body = '', type = 'application/json') => new Response(body, {status, headers: {'content-type': type}}),
      canvas: async (w, h) => {
        const c = new OffscreenCanvas(w, h);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#3a7'; ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = '#a37'; ctx.fillRect(0, 0, Math.max(1, w / 2), Math.max(1, h / 2));
        return new Response(await c.convertToBlob({type: 'image/png'}), {headers: {'content-type': 'image/png'}});
      },
    };
    window.fileRequests = [];
    window.threadClosed = 0;
    const originalFetch = api.fetch;
    api.fetch = async (url, options) => {
      if (!url.startsWith('/api/files/')) return originalFetch(url, options);
      window.fileRequests.push({url, signal: !!(options && options.signal)});
      const id = decodeURIComponent(url.slice('/api/files/'.length));
      const answer = await (window.fileResponder ? window.fileResponder(id, options) : window.fileKit.png());
      if (answer === 'network-error') throw new TypeError('Failed to fetch');
      return answer;
    };
    window.threads = window.buildThreads({ROOT: THREAD_ROOT, REPLY: THREAD_REPLY});
    window.__deftApiOverride = (method, bare) => {
      const m = method === 'GET' && bare.match(/^\\/api\\/messages\\/([^/]+)\\/thread$/);
      if (m && window.threads[m[1]]) return {body: window.threads[m[1]]};
      return undefined;
    };
    function Harness() {
      const [parent, setParent] = React.useState(window.threads[window.startThread || 't1'].parent);
      window.showThread = (id) => setParent(window.threads[id].parent);
      return <ThreadPanel parentMessage={parent} spaceId="s1" onClose={() => { window.threadClosed += 1; }} />;
    }
    createRoot(document.getElementById('root')).render(<Harness />);
  `;
  const result = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' }, bundle: true, write: false,
    platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"test"' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    plugins: [{ name: 'pictures-chat-context', setup(b) {
      b.onResolve({ filter: /^@\/lib\/chat-context$/ }, () => ({ path: 'context', namespace: 'stub' }));
      b.onResolve({ filter: /^\.\/api$/ }, (args) => path.dirname(args.importer) === path.join(web, 'src', 'lib')
        ? { path: path.join(web, 'test/mounted/deft-api.ts') } : undefined);
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'ts', contents:
        `export const useChatContext = () => ({spaces: [{id:'s1', name:'orchard', type:'public'}], orgMembers: []});` }));
    } }],
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);
      @source "../components/thread-panel.tsx";
      @source "../components/protected-file.tsx";
      @source "../components/lightbox.tsx";
      @source "../components/rich-composer.tsx";`);
  const css = await postcss([tailwind({ base: web })]).process(source, { from: path.join(web, 'src/app/globals.css') });
  return { js: result.outputFiles[0].text, css: css.css };
}

let assetsPromise;
let browserPromise;
test.after(async () => { if (browserPromise) await (await browserPromise).close(); });

const file = (id, name, type = 'image/png') => ({ id, name, type, size: 2048, url: `/api/files/${id}` });

// setup runs in the page before the panel mounts. It must set window.buildThreads.
async function run(t, setup, check, { sizes = [[1280, 800], [390, 844]] } = {}) {
  assetsPromise ??= buildAssets();
  browserPromise ??= chromium.launch({ headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const [assets, browser] = await Promise.all([assetsPromise, browserPromise]);
  for (const [width, height] of sizes) await t.test(`${width}x${height}`, async () => {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(8000);
    const errors = [], imageRequests = [], consoleErrors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    await page.route('**/*', (route) => {
      const req = route.request();
      if (req.resourceType() === 'image' || req.url().includes('.invalid')) imageRequests.push(req.url());
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>' });
    });
    try {
      await page.goto('http://127.0.0.1/chat?space=s1&thread=t1');
      await signIn(page);
      await page.evaluate(() => {
        window.created = []; window.revoked = [];
        const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
        URL.createObjectURL = (blob) => { const u = create(blob); window.created.push(u); return u; };
        URL.revokeObjectURL = (u) => { window.revoked.push(u); revoke(u); };
      });
      await page.evaluate(setup);
      await page.addStyleTag({ content: assets.css });
      await page.addScriptTag({ content: assets.js });
      await check(page, { width, height });
      assert.deepEqual(errors, [], 'no uncaught runtime errors');
      assert.deepEqual(imageRequests, [], 'no picture ever goes over a public URL; only protected blob addresses');
      if (consoleErrors.length) t.diagnostic(`console errors: ${consoleErrors.join(' | ').slice(0, 400)}`);
    } finally { await page.close(); }
  });
}

const preview = (page) => page.getByRole('img', { name: 'Image preview', exact: true });
const thumb = (page, name) => page.getByRole('button', { name, exact: true });

async function loaded(page, name, nth = 0) {
  await thumb(page, name).nth(nth).waitFor();
  await page.waitForFunction(([name, nth]) => {
    const img = [...document.images].filter((i) => i.alt === name)[nth];
    return img?.complete && img.naturalWidth > 0;
  }, [name, nth]);
}

async function noRevokedImages(page) {
  await page.waitForTimeout(150);
  assert.deepEqual(await page.evaluate(() => [...document.images].map((i) => i.src).filter((s) => window.revoked.includes(s))), [],
    'no image keeps a revoked blob address');
}

async function openByClick(page, name, nth = 0) {
  await loaded(page, name, nth);
  const src = await thumb(page, name).nth(nth).locator('img').getAttribute('src');
  await thumb(page, name).nth(nth).click();
  await preview(page).waitFor();
  assert.equal(await preview(page).getAttribute('src'), src, `the preview shows ${name}, the one clicked`);
  return src;
}

async function escapeTwice(page) {
  await page.keyboard.press('Escape');
  await preview(page).waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.threadClosed), 0, 'first Escape closes only the picture');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.threadClosed === 1);
}

const deliver = (page, event, payload) => page.evaluate(([e, p]) => window.__deftDeliver(e, p), [event, payload]);

// ---------------------------------------------------------------------------

test('two pictures in one reply each open their own preview; a PDF beside them stays a download', (t) =>
  run(t, () => {
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Orchard survey', files: [] }, replies: [{ ...REPLY,
      user_name: 'Wren Okafor', content: 'Two angles',
      files: [
        { id: 'pic-north', name: 'north-gate.png', type: 'image/png', size: 2048, url: '/api/files/pic-north' },
        { id: 'pic-south', name: 'south-gate.png', type: 'image/png', size: 2048, url: '/api/files/pic-south' },
        { id: 'doc-plan', name: 'gate-plan.pdf', type: 'application/pdf', size: 4096, url: '/api/files/doc-plan' },
      ] }] } });
  }, async (page) => {
    const north = await openByClick(page, 'north-gate.png');
    await page.keyboard.press('Escape');
    await preview(page).waitFor({ state: 'detached' });
    const south = await openByClick(page, 'south-gate.png');
    assert.notEqual(north, south, 'two pictures get two distinct addresses');
    assert.equal(await preview(page).count(), 1, 'only one preview at a time');
    await page.keyboard.press('Escape');
    await preview(page).waitFor({ state: 'detached' });
    assert.equal(await page.getByRole('img', { name: 'gate-plan.pdf' }).count(), 0, 'a PDF is never shown as a picture');
    assert.equal(await page.getByRole('button', { name: /gate-plan\.pdf/ }).count(), 1, 'the PDF stays a download chip');
    assert.equal(await page.evaluate(() => window.fileRequests.some((r) => r.url.endsWith('/doc-plan'))), false,
      'the PDF is not fetched until someone downloads it');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('the same file in two replies: deleting the other reply keeps the open preview; deleting its own reply closes it', (t) =>
  run(t, () => {
    const shared = { id: 'pic-shared', name: 'shared-map.png', type: 'image/png', size: 2048, url: '/api/files/pic-shared' };
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Map thread', files: [] }, replies: [
      { ...REPLY, id: 'r-first', user_name: 'Ines Varga', content: 'First post of map', files: [shared] },
      { ...REPLY, id: 'r-second', user_name: 'Kofi Brand', content: 'Reposting map', files: [shared], created_at: '2026-10-22T10:06:00.000Z' },
    ] } });
  }, async (page) => {
    await loaded(page, 'shared-map.png', 0);
    await loaded(page, 'shared-map.png', 1);
    assert.equal(await thumb(page, 'shared-map.png').count(), 2, 'one thumbnail per reply');
    const src = await openByClick(page, 'shared-map.png', 1);
    await deliver(page, 'message:deleted', { id: 'r-first', space_id: 's1' });
    await page.getByText('This message was deleted').waitFor();
    await page.waitForTimeout(200);
    assert.equal(await preview(page).count(), 1, 'the preview of the surviving reply stays open');
    assert.equal(await page.evaluate((s) => window.revoked.includes(s), src), false, 'its address is not revoked');
    assert.ok(await preview(page).evaluate((img) => img.complete && img.naturalWidth > 0), 'the preview still shows the picture');
    await deliver(page, 'message:deleted', { id: 'r-second', space_id: 's1' });
    await preview(page).waitFor({ state: 'detached' });
    await noRevokedImages(page);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('a delete arriving in the same instant as the click (either order) leaves no preview and no revoked image', (t) =>
  run(t, () => {
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Race thread', files: [] }, replies: [
      { ...REPLY, id: 'r-a', user_name: 'Pell Arno', content: 'Race A', files: [{ id: 'pic-a', name: 'race-a.png', type: 'image/png', size: 9, url: '/api/files/pic-a' }] },
      { ...REPLY, id: 'r-b', user_name: 'Pell Arno', content: 'Race B', files: [{ id: 'pic-b', name: 'race-b.png', type: 'image/png', size: 9, url: '/api/files/pic-b' }], created_at: '2026-10-22T10:07:00.000Z' },
    ] } });
  }, async (page) => {
    await loaded(page, 'race-a.png');
    await loaded(page, 'race-b.png');
    // Click, then delete, synchronously.
    await page.evaluate(() => {
      document.querySelector('img[alt="race-a.png"]').closest('button').click();
      window.__deftDeliver('message:deleted', { id: 'r-a', space_id: 's1' });
    });
    await page.waitForTimeout(300);
    assert.equal(await preview(page).count(), 0, 'click-then-delete: the preview of the deleted reply is closed');
    await noRevokedImages(page);
    // Delete, then click the stale button, synchronously.
    await page.evaluate(() => {
      const button = document.querySelector('img[alt="race-b.png"]').closest('button');
      window.__deftDeliver('message:deleted', { id: 'r-b', space_id: 's1' });
      button.click();
    });
    await page.waitForTimeout(300);
    assert.equal(await preview(page).count(), 0, 'delete-then-click: no preview of a deleted reply');
    await noRevokedImages(page);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('an edit that drops a legacy picture marker closes its preview; an edit that keeps the picture does not', (t) =>
  run(t, () => {
    const marker = '[[file:pic-old:old-sketch.png:image/png:2048:/api/files/pic-old]]';
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Sketch thread', files: [] }, replies: [
      { ...REPLY, id: 'r-sketch', user_name: 'Juno Pike', content: 'My sketch ' + marker, files: [] },
    ] } });
    window.marker = marker;
  }, async (page) => {
    const src = await openByClick(page, 'old-sketch.png');
    await deliver(page, 'message:edited', { id: 'r-sketch', space_id: 's1', content: 'My sketch, v2 ' + await page.evaluate(() => window.marker), edited_at: '2026-10-22T11:00:00.000Z' });
    await page.getByText('(edited)').waitFor();
    await page.waitForTimeout(200);
    assert.equal(await preview(page).count(), 1, 'a text-only edit keeps the preview open');
    assert.equal(await page.evaluate((s) => window.revoked.includes(s), src), false, 'a text-only edit does not revoke the picture');
    await deliver(page, 'message:edited', { id: 'r-sketch', space_id: 's1', content: 'Sketch removed', edited_at: '2026-10-22T11:05:00.000Z' });
    await page.getByText('Sketch removed').waitFor();
    await preview(page).waitFor({ state: 'detached' });
    assert.equal(await page.getByRole('img', { name: 'old-sketch.png' }).count(), 0, 'the picture leaves with the marker');
    await noRevokedImages(page);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('the thread parent deleted while its picture is open closes the preview', (t) =>
  run(t, () => {
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, user_name: 'Sable Rook', content: 'Parent with picture',
      files: [{ id: 'pic-parent', name: 'parent-shot.png', type: 'image/png', size: 2048, url: '/api/files/pic-parent' }] },
    replies: [{ ...REPLY, content: 'plain reply', files: [] }] } });
  }, async (page) => {
    await openByClick(page, 'parent-shot.png');
    await deliver(page, 'message:deleted', { id: 't1', space_id: 's1' });
    await preview(page).waitFor({ state: 'detached' });
    await noRevokedImages(page);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('a preview belongs to its thread even when both threads hold the same file', (t) =>
  run(t, () => {
    const shared = { id: 'pic-both', name: 'common.png', type: 'image/png', size: 9, url: '/api/files/pic-both' };
    window.buildThreads = ({ ROOT, REPLY }) => ({
      t1: { parent: { ...ROOT, content: 'Thread Alder', files: [] }, replies: [{ ...REPLY, id: 'r-alder', content: 'alder reply', files: [shared] }] },
      t2: { parent: { ...ROOT, id: 't2', content: 'Thread Birch', files: [] }, replies: [{ ...REPLY, id: 'r-birch', content: 'birch reply', files: [shared] }] },
    });
  }, async (page) => {
    const alderSrc = await openByClick(page, 'common.png');
    await page.evaluate(() => window.showThread('t2'));
    await page.getByText('Thread Birch').first().waitFor();
    await page.getByText('birch reply').waitFor();
    await loaded(page, 'common.png');
    await page.waitForTimeout(200);
    assert.equal(await preview(page).count(), 0, 'thread A preview never shows in thread B');
    const birchSrc = await openByClick(page, 'common.png');
    assert.notEqual(birchSrc, alderSrc);
    await page.evaluate(() => window.showThread('t1'));
    await page.getByText('alder reply').waitFor();
    await loaded(page, 'common.png');
    await page.waitForTimeout(300);
    assert.equal(await preview(page).count(), 0, 'back in thread A, neither preview reappears');
    await noRevokedImages(page);
    await openByClick(page, 'common.png');
    await escapeTwice(page);
  }));

test('a picture whose fetch resolves after the thread was left never appears and leaks no address', (t) =>
  run(t, () => {
    window.held = [];
    window.holdFiles = true;
    window.fileResponder = (id) => window.holdFiles
      ? new Promise((resolve) => window.held.push({ id, release: () => resolve(window.fileKit.png()) }))
      : window.fileKit.png();
    window.buildThreads = ({ ROOT, REPLY }) => ({
      t1: { parent: { ...ROOT, content: 'Thread Cedar', files: [] }, replies: [{ ...REPLY, id: 'r-cedar', content: 'cedar reply', files: [{ id: 'pic-slow', name: 'slow.png', type: 'image/png', size: 9, url: '/api/files/pic-slow' }] }] },
      t2: { parent: { ...ROOT, id: 't2', content: 'Thread Dogwood', files: [] }, replies: [{ ...REPLY, id: 'r-dog', content: 'dogwood reply', files: [] }] },
    });
  }, async (page) => {
    await page.getByRole('status', { name: 'Loading slow.png' }).waitFor();
    await page.evaluate(() => window.showThread('t2'));
    await page.getByText('dogwood reply').waitFor();
    await page.evaluate(() => { window.holdFiles = false; window.held.splice(0).forEach((h) => h.release()); });
    await page.waitForTimeout(400);
    assert.equal(await page.getByRole('img', { name: 'slow.png' }).count(), 0, 'no late picture in the other thread');
    assert.equal(await preview(page).count(), 0);
    const live = await page.evaluate(() => window.created.filter((u) => !window.revoked.includes(u)));
    assert.deepEqual(live, [], 'a late answer creates no address that outlives the thread');
    await page.evaluate(() => window.showThread('t1'));
    await openByClick(page, 'slow.png');
    await escapeTwice(page);
  }));

test('rapid thread switching while pictures load ends with exactly the current thread pictures and no leaked addresses', (t) =>
  run(t, () => {
    window.held = [];
    window.holdFiles = true;
    window.fileResponder = (id) => window.holdFiles
      ? new Promise((resolve) => window.held.push({ id, release: () => resolve(window.fileKit.png()) }))
      : window.fileKit.png();
    const pic = (id) => ({ id, name: id + '.png', type: 'image/png', size: 9, url: '/api/files/' + id });
    window.buildThreads = ({ ROOT, REPLY }) => ({
      t1: { parent: { ...ROOT, content: 'Thread Elm', files: [pic('elm-1')] }, replies: [{ ...REPLY, id: 'r-elm', content: 'elm reply', files: [pic('elm-2'), pic('elm-3')] }] },
      t2: { parent: { ...ROOT, id: 't2', content: 'Thread Fir', files: [pic('fir-1')] }, replies: [{ ...REPLY, id: 'r-fir', content: 'fir reply', files: [pic('fir-2')] }] },
    });
  }, async (page) => {
    for (const id of ['t2', 't1', 't2', 't1', 't2', 't1', 't2', 't1']) {
      await page.evaluate((x) => window.showThread(x), id);
      await page.waitForTimeout(15);
    }
    await page.getByText('elm reply').waitFor();
    await page.waitForTimeout(200);
    await page.evaluate(() => { window.holdFiles = false; window.held.splice(0).reverse().forEach((h) => h.release()); });
    for (const name of ['elm-1.png', 'elm-2.png', 'elm-3.png']) await loaded(page, name);
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => ({
      shown: [...document.images].filter((i) => i.src.startsWith('blob:')).map((i) => i.alt).sort(),
      live: window.created.filter((u) => !window.revoked.includes(u)).length,
      shownSrcs: [...document.images].filter((i) => i.src.startsWith('blob:')).length,
    }));
    assert.deepEqual(state.shown, ['elm-1.png', 'elm-2.png', 'elm-3.png'], 'only the current thread pictures show, once each');
    assert.equal(state.live, state.shownSrcs, 'every live address is a picture on screen; nothing leaked');
    await openByClick(page, 'elm-2.png');
    await escapeTwice(page);
  }));

test('refused, missing, failing, offline and undecodable pictures show an error in place; healthy siblings still work', (t) =>
  run(t, () => {
    window.fileResponder = (id) => ({
      'pic-403': () => window.fileKit.status(403, JSON.stringify({ error: 'You cannot see this picture', code: 'FORBIDDEN' })),
      'pic-404': () => window.fileKit.status(404, ''),
      'pic-500': () => window.fileKit.status(500, '<html><body>Upstream exploded</body></html>', 'text/html'),
      'pic-offline': () => 'network-error',
      'pic-garbled': () => window.fileKit.corrupt(),
    }[id] || (() => window.fileKit.png()))();
    const pic = (id, name) => ({ id, name, type: 'image/png', size: 9, url: '/api/files/' + id });
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Failure thread', files: [pic('pic-parent-ok', 'parent-ok.png')] }, replies: [{ ...REPLY,
      content: 'A mixed bag', files: [pic('pic-403', 'refused.png'), pic('pic-ok', 'healthy.png'), pic('pic-404', 'missing.png'),
        pic('pic-500', 'broken-server.png'), pic('pic-offline', 'offline.png'), pic('pic-garbled', 'garbled.png'),
        { id: 'doc-x', name: 'notes.pdf', type: 'application/pdf', size: 9, url: '/api/files/doc-x' }] }] } });
  }, async (page) => {
    const expected = {
      'refused.png': /refused\.png: You cannot see this picture/,
      'missing.png': /missing\.png: .*404/,
      'broken-server.png': /broken-server\.png: .*500/,
      'offline.png': /offline\.png: .+/,
      'garbled.png': /garbled\.png: .+/,
    };
    for (const [name, text] of Object.entries(expected)) {
      await page.getByRole('alert').filter({ hasText: text }).waitFor();
      assert.equal(await page.getByRole('img', { name, exact: true }).count(), 0, `${name} shows no broken picture`);
      assert.equal(await thumb(page, name).count(), 0, `${name} offers nothing to open`);
    }
    assert.equal(await page.locator('body').evaluate((b) => b.innerText.includes('Upstream exploded')), false, 'raw server HTML is not shown');
    await openByClick(page, 'healthy.png');
    await page.keyboard.press('Escape');
    await preview(page).waitFor({ state: 'detached' });
    await openByClick(page, 'parent-ok.png');
    await page.keyboard.press('Escape');
    await preview(page).waitFor({ state: 'detached' });
    assert.equal(await page.getByRole('button', { name: /notes\.pdf/ }).count(), 1, 'the PDF is still a download');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('an undecodable picture opened before its decode error lands never leaves a broken full-size preview', (t) =>
  run(t, () => {
    window.fileResponder = () => window.fileKit.corrupt();
    // Click the thumbnail the instant it exists, before the browser has tried to decode it.
    new MutationObserver(() => {
      const img = document.querySelector('img[alt="fast-garbled.png"]');
      if (img && !window.clickedEarly) { window.clickedEarly = true; img.closest('button').click(); }
    }).observe(document.documentElement, { childList: true, subtree: true });
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Garbled thread', files: [] }, replies: [{ ...REPLY,
      content: 'garbled reply', files: [{ id: 'pic-fast', name: 'fast-garbled.png', type: 'image/png', size: 9, url: '/api/files/pic-fast' }] }] } });
  }, async (page) => {
    await page.getByRole('alert').filter({ hasText: 'fast-garbled.png' }).waitFor();
    assert.equal(await page.evaluate(() => window.clickedEarly), true, 'the early click happened');
    await page.waitForTimeout(500);
    const broken = await preview(page).evaluateAll((imgs) => imgs.filter((i) => i.complete && i.naturalWidth === 0).length);
    assert.equal(broken, 0, 'no full-size preview of a picture that cannot be shown');
  }));

test('pictures are fetched only through the protected file API, even with odd ids and absolute legacy URLs', (t) =>
  run(t, () => {
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Routing thread', files: [
      { id: '../../admin/secret', name: 'dots.png', type: 'image/png', size: 9, url: 'https://public-cdn.invalid/dots.png' },
    ] }, replies: [{ ...REPLY,
      content: 'Legacy external [[file:pic-ext:external.png:image/png:9:https://public-cdn.invalid/external.png]]',
      files: [{ id: 'pic q#1', name: 'spaced.png', type: 'image/png', size: 9, url: 'https://public-cdn.invalid/spaced.png?token=leak' }] }] } });
  }, async (page) => {
    for (const name of ['dots.png', 'external.png', 'spaced.png']) await loaded(page, name);
    const urls = (await page.evaluate(() => window.fileRequests.map((r) => r.url))).sort();
    assert.deepEqual(urls, ['/api/files/..%2F..%2Fadmin%2Fsecret', '/api/files/pic%20q%231', '/api/files/pic-ext'].sort(),
      'every request is /api/files/<encoded id>');
    const srcs = await page.evaluate(() => [...document.images].map((i) => i.src));
    assert.ok(srcs.every((s) => s.startsWith('blob:')), `every picture shows a protected blob: ${srcs.join(', ')}`);
    assert.equal(await page.locator('body').evaluate((b) => b.innerHTML.includes('public-cdn.invalid')), false, 'the public URL is never in the page');
    assert.ok(await page.evaluate(() => window.fileRequests.every((r) => r.signal)), 'each fetch can be cancelled');
    await openByClick(page, 'spaced.png');
    await escapeTwice(page);
  }));

test('very wide, very tall and huge pictures stay inside the panel and the preview stays inside the screen', (t) =>
  run(t, () => {
    window.fileResponder = (id) => ({ 'pic-wide': () => window.fileKit.canvas(4000, 40), 'pic-tall': () => window.fileKit.canvas(40, 4000),
      'pic-huge': () => window.fileKit.canvas(5000, 5000) }[id] || (() => window.fileKit.png()))();
    const pic = (id, name) => ({ id, name, type: 'image/png', size: 9, url: '/api/files/' + id });
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Aspect thread', files: [] }, replies: [{ ...REPLY,
      content: 'odd shapes', files: [pic('pic-wide', 'panorama.png'), pic('pic-tall', 'tower.png'), pic('pic-huge', 'mural.png')] }] } });
  }, async (page, { width, height }) => {
    for (const name of ['panorama.png', 'tower.png', 'mural.png']) {
      await loaded(page, name);
      const box = await page.getByRole('img', { name, exact: true }).boundingBox();
      assert.ok(box.x >= -1 && box.x + box.width <= width + 1, `${name} thumbnail fits the screen width (${JSON.stringify(box)})`);
      assert.ok(box.height <= 301, `${name} thumbnail is at most 300px tall (${box.height})`);
      const overflow = await page.getByRole('img', { name, exact: true }).evaluate((img) => {
        const bad = [];
        for (let el = img.parentElement; el && el !== document.body; el = el.parentElement) {
          const ox = getComputedStyle(el).overflowX;
          if ((ox === 'auto' || ox === 'scroll') && el.scrollWidth > el.clientWidth + 1) bad.push(`${el.className} ${el.scrollWidth}>${el.clientWidth}`);
        }
        return bad;
      });
      assert.deepEqual(overflow, [], `${name} makes no panel scroll sideways`);
      await thumb(page, name).click();
      await preview(page).waitFor();
      const pbox = await preview(page).boundingBox();
      assert.ok(pbox.x >= -1 && pbox.y >= -1 && pbox.x + pbox.width <= width + 1 && pbox.y + pbox.height <= height + 1,
        `${name} preview fits the screen (${JSON.stringify(pbox)})`);
      const close = await page.getByRole('button', { name: 'Close image preview' }).boundingBox();
      assert.ok(close && close.x >= 0 && close.y >= 0 && close.x + close.width <= width && close.y + close.height <= height, 'the close button is on screen');
      await page.keyboard.press('Escape');
      await preview(page).waitFor({ state: 'detached' });
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'the page never scrolls sideways');
    assert.equal(await page.evaluate(() => window.threadClosed), 0);
  }));

test('keyboard only: Tab reaches the picture, Enter and Space open it, Escape closes picture then thread', (t) =>
  run(t, () => {
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Keys thread', files: [] }, replies: [{ ...REPLY,
      content: 'keyboard reply', files: [{ id: 'pic-key', name: 'keyhole.png', type: 'image/png', size: 9, url: '/api/files/pic-key' }] }] } });
  }, async (page) => {
    await loaded(page, 'keyhole.png');
    await page.evaluate(() => document.activeElement?.blur());
    let reached = false;
    for (let i = 0; i < 80 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await page.evaluate(() => document.activeElement?.querySelector?.('img[alt="keyhole.png"]') != null);
    }
    assert.ok(reached, 'Tab reaches the picture');
    for (const key of ['Enter', 'Space']) {
      await page.keyboard.press(key);
      await preview(page).waitFor();
      const where = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent?.slice(0, 40) || document.activeElement?.tagName);
      t.diagnostic(`focus while the preview is open (${key}): ${where}`);
      await page.keyboard.press('Escape');
      await preview(page).waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => window.threadClosed), 0, 'Escape closed only the picture');
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('mouse: backdrop and the close button close only the picture; clicking the picture itself keeps it open', (t) =>
  run(t, () => {
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Mouse thread', files: [] }, replies: [{ ...REPLY,
      content: 'mouse reply', files: [{ id: 'pic-mouse', name: 'meadow.png', type: 'image/png', size: 9, url: '/api/files/pic-mouse' }] }] } });
  }, async (page) => {
    await openByClick(page, 'meadow.png');
    await preview(page).click();
    await page.waitForTimeout(150);
    assert.equal(await preview(page).count(), 1, 'clicking the picture keeps the preview');
    await page.mouse.click(5, 5);
    await preview(page).waitFor({ state: 'detached' });
    await openByClick(page, 'meadow.png');
    await page.getByRole('button', { name: 'Close image preview' }).click();
    await preview(page).waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.threadClosed), 0, 'the thread stays open');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('a new reply with a picture arriving while a preview is open keeps the preview and shows the new picture', (t) =>
  run(t, () => {
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Live thread', files: [] }, replies: [{ ...REPLY,
      content: 'first live', files: [{ id: 'pic-live-1', name: 'live-one.png', type: 'image/png', size: 9, url: '/api/files/pic-live-1' }] }] } });
  }, async (page) => {
    const src = await openByClick(page, 'live-one.png');
    await page.evaluate(() => window.__deftDeliver('message:new', {
      id: 'r-live-2', parent_id: 't1', space_id: 's1', content: 'second live', user_id: 'u-tamsin', user_name: 'Tamsin Hale', user_avatar: null,
      is_deleted: false, edited_at: null, created_at: '2026-10-22T10:30:00.000Z', reactions: [], reply_count: 0, latest_reply_at: null, file_ids: ['pic-live-2'],
      files: [{ id: 'pic-live-2', name: 'live-two.png', type: 'image/png', size: 9, url: '/api/files/pic-live-2' }],
    }));
    await page.getByText('second live').waitFor();
    await loaded(page, 'live-two.png');
    assert.equal(await preview(page).getAttribute('src'), src, 'the open preview is unchanged');
    await escapeTwice(page);
  }));

test('a picture with a preview keeps its place while it loads, and opening it loads the full picture at the same size', (t) =>
  run(t, () => {
    window.heldPreview = [];
    window.heldFull = [];
    window.fileResponder = (id, options) => new Promise((resolve) => {
      if (new Headers(options?.headers).get('X-Deft-Picture') === 'preview') {
        window.heldPreview.push(async () => {
          const small = await window.fileKit.canvas(800, 600);
          resolve(new Response(await small.blob(), { headers: { 'content-type': 'image/webp', 'X-Deft-Picture': '1600x1200' } }));
        });
      } else window.heldFull.push(async (ok) => resolve(ok ? await window.fileKit.canvas(1600, 1200) : window.fileKit.status(404)));
    });
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Orchard', files: [] }, replies: [{ ...REPLY, content: 'Survey',
      files: [{ id: 'pic-big', name: 'big.jpg', type: 'image/jpeg', size: 1_500_000, url: '/api/files/pic-big', width: 1600, height: 1200 }] }] } });
  }, async (page, { width }) => {
    const waiting = page.getByRole('status', { name: 'Loading big.jpg' });
    await waiting.waitFor();
    const reserved = await waiting.boundingBox();
    await page.evaluate(() => window.heldPreview.shift()());
    await loaded(page, 'big.jpg');
    const shown = await thumb(page, 'big.jpg').locator('img').boundingBox();
    assert.deepEqual([Math.round(shown.width), Math.round(shown.height)], [Math.round(reserved.width), Math.round(reserved.height)], 'the page does not move');
    assert.ok(Math.abs(shown.width / shown.height - 4 / 3) < 0.02 && shown.height <= 300.5);
    assert.equal(await page.evaluate(() => window.fileRequests.length), 1, 'the list never loads the full file');

    const small = await openByClick(page, 'big.jpg');
    await page.getByText('Loading the full picture').waitFor();
    const before = await preview(page).boundingBox();
    assert.ok(before.width <= width * 0.9 + 1);
    await page.evaluate(() => window.heldFull.shift()(true));
    await page.waitForFunction(() => [...document.images].some((i) => i.alt === 'Image preview' && i.naturalWidth === 1600));
    assert.equal(await page.getByText('Loading the full picture').count(), 0);
    const after = await preview(page).boundingBox();
    assert.deepEqual([Math.round(after.width), Math.round(after.height)], [Math.round(before.width), Math.round(before.height)]);
    const full = await preview(page).getAttribute('src');
    assert.notEqual(full, small);
    await page.keyboard.press('Escape');
    await preview(page).waitFor({ state: 'detached' });
    assert.equal(await page.evaluate((s) => window.revoked.includes(s), full), true, 'the full picture is let go when it closes');

    await openByClick(page, 'big.jpg');
    await page.waitForFunction(() => window.heldFull.length === 1);
    await page.evaluate(() => window.heldFull.shift()(false));
    await page.getByRole('alert').filter({ hasText: 'Could not load the full picture' }).waitFor();
    assert.equal(await preview(page).count(), 1, 'the small preview stays');
    await escapeTwice(page);
    await noRevokedImages(page);
  }));

test('a preview whose size header is hidden still opens the full picture', (t) =>
  run(t, () => {
    window.fileResponder = async (id, options) => {
      const small = new Headers(options?.headers).get('X-Deft-Picture') === 'preview';
      const drawn = await window.fileKit.canvas(small ? 800 : 1600, small ? 600 : 1200);
      return new Response(await drawn.blob(), { headers: { 'content-type': small ? 'image/webp' : 'image/png' } });
    };
    const pic = (id, name, size) => ({ id, name, type: 'image/jpeg', size: 1_500_000, url: '/api/files/' + id, ...size });
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Orchard', files: [] }, replies: [{ ...REPLY, content: 'Survey',
      files: [pic('pic-known', 'known.jpg', { width: 1600, height: 1200 }), pic('pic-unknown', 'unknown.jpg', {})] }] } });
  }, async (page, { width }) => {
    for (const name of ['known.jpg', 'unknown.jpg']) {
      await loaded(page, name);
      await thumb(page, name).click();
      await page.waitForFunction(() => [...document.images].some((i) => i.alt === 'Image preview' && i.naturalWidth === 1600));
      const box = await preview(page).boundingBox();
      assert.ok(box.width <= width * 0.9 + 1 && Math.abs(box.width / box.height - 4 / 3) < 0.02, JSON.stringify(box));
      assert.equal((await preview(page).getAttribute('style') ?? '').includes('1600px'), name === 'known.jpg', 'the size the list knows keeps its place');
      await page.keyboard.press('Escape');
      await preview(page).waitFor({ state: 'detached' });
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('the open picture has a Download button that saves the original file under its own name, with mouse and keyboard', (t) =>
  run(t, () => {
    window.failDownloads = false;
    window.fileResponder = async (id, options) => {
      const small = new Headers(options?.headers).get('X-Deft-Picture') === 'preview';
      if (id === 'pic-plain') return window.fileKit.png();
      if (!small && window.failDownloads) return window.fileKit.status(404, '{"error":"File not found"}');
      const drawn = await window.fileKit.canvas(small ? 80 : 1600, small ? 60 : 1200);
      return new Response(await drawn.blob(), { headers: small ? { 'content-type': 'image/webp', 'X-Deft-Picture': '1600x1200' } : { 'content-type': 'image/png' } });
    };
    window.saved = [];
    HTMLAnchorElement.prototype.click = function click() {
      const { href, download } = this;
      window.saved.push(fetch(href).then((r) => r.blob()).then((b) => createImageBitmap(b)).then((i) => ({ download, width: i.width })));
    };
    window.buildThreads = ({ ROOT, REPLY }) => ({ t1: { parent: { ...ROOT, content: 'Orchard', files: [] }, replies: [{ ...REPLY, content: 'Survey', files: [
      { id: 'pic-big', name: 'big orchard.jpg', type: 'image/jpeg', size: 1_500_000, url: '/api/files/pic-big', width: 1600, height: 1200 },
      { id: 'pic-plain', name: 'plain.png', type: 'image/png', size: 90, url: '/api/files/pic-plain' },
    ] }] } });
  }, async (page, { width, height }) => {
    const saved = () => page.evaluate(() => Promise.all(window.saved));
    await loaded(page, 'big orchard.jpg');
    await thumb(page, 'big orchard.jpg').click();
    await preview(page).waitFor();
    const button = page.getByRole('button', { name: 'Download big orchard.jpg', exact: true });
    const [box, close] = await Promise.all([button.boundingBox(), page.getByRole('button', { name: 'Close image preview' }).boundingBox()]);
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= close.x && box.y + box.height <= height && close.x + close.width <= width, 'beside the close button, on screen');
    assert.ok(box.width >= close.width - 1 && Math.abs(box.height - close.height) < 1, `as large as the close button: ${JSON.stringify([box, close])}`);
    await button.click();
    await page.waitForFunction(() => window.saved.length === 1);
    assert.deepEqual(await saved(), [{ download: 'big orchard.jpg', width: 1600 }], 'the full picture, not the preview');
    assert.equal(await preview(page).count(), 1, 'the picture stays open');

    await button.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.saved.length === 2);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Close image preview');

    await page.evaluate(() => { window.failDownloads = true; });
    await button.click();
    await page.getByRole('alert').filter({ hasText: 'File not found' }).waitFor();
    assert.equal((await saved()).length, 2);
    await page.keyboard.press('Escape');
    await preview(page).waitFor({ state: 'detached' });

    await openByClick(page, 'plain.png');
    await page.getByRole('button', { name: 'Download plain.png', exact: true }).click();
    await page.waitForFunction(() => window.saved.length === 3);
    assert.deepEqual((await saved())[2], { download: 'plain.png', width: 1 }, 'a picture without a preview too');
    await escapeTwice(page);
  }));
