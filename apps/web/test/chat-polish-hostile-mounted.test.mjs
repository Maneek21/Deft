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

// Exported so a temporary, out-of-repository harness can compile these exact
// bundles without starting the node test runner or launching a browser.
export async function buildHostileAssets(kind) {
  const contents = kind === 'thread' ? `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {ThreadPanel} from './src/components/thread-panel';
    import {THREAD_ROOT, THREAD_REPLY} from './test/mounted/deft-chat-fixtures';
    import {api} from '@/lib/api';
    const file = (id, name, type = 'image/png') => ({id, name, type, size: 1024,
      url: 'https://untrusted.invalid/' + id});
    const a = file('photo-a', 'parent-a.png'), b = file('photo-b', 'reply-b.png');
    const doc = file('document', 'field-notes.pdf', 'application/pdf');
    const legacy = '[[file:photo-b:reply-b.png:image/png:1024:/api/files/photo-b]]';
    let parent = {...THREAD_ROOT, user_name: 'Luma Fable', content: 'Parent with pictures', files: [a, a]};
    let reply = {...THREAD_REPLY, user_name: 'Tavi Moss', content: 'Reply with pictures ' + legacy,
      files: [b, b, file('photo-c', 'reply-c.png'), doc, doc]};
    if (window.hostileCase === 'legacy') {
      parent = {...parent, files: [], content: 'Legacy parent [[file:photo-a:parent-a.png:image/png:1024:/api/files/photo-a]]'};
      reply = {...reply, files: [], content: 'Legacy reply ' + legacy + ' [[file:document:field-notes.pdf:application/pdf:1024:/api/files/document]]'};
    }
    if (['http-error', 'corrupt'].includes(window.hostileCase)) {
      reply = {...reply, content: 'Failed picture with healthy siblings', files: [
        file('bad-image', 'failed.png'), b, doc]};
    }
    window.fileRequests = []; window.threadClosed = 0;
    const originalFetch = api.fetch;
    api.fetch = async (url, options) => {
      if (!url.startsWith('/api/files/')) return originalFetch(url, options);
      window.fileRequests.push(url);
      if (url.endsWith('/bad-image')) return window.hostileCase === 'http-error'
        ? new Response(JSON.stringify({error: 'Picture access denied'}), {status: 403, headers: {'content-type': 'application/json'}})
        : new Response('This is not a PNG', {headers: {'content-type': 'image/png'}});
      return new Response(Uint8Array.from(atob('${PNG}'), c => c.charCodeAt(0)), {headers: {'content-type': 'image/png'}});
    };
    const nextParent = {...parent, id: 't2', content: 'New thread parent', files: []};
    window.__deftApiOverride = (method, bare) => method === 'GET' && bare.endsWith('/thread')
      ? {body: bare.includes('/t2/') ? {parent: nextParent, replies: []} : {parent, replies: [reply]}} : undefined;
    function Harness() {
      const [current, setCurrent] = useState(parent);
      window.switchThread = () => setCurrent(nextParent);
      return <ThreadPanel parentMessage={current} spaceId="s1" onClose={() => {window.threadClosed++;}} />;
    }
    createRoot(document.getElementById('root')).render(<Harness />);
  ` : `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {HuddleOverlay} from './src/components/huddle-overlay';
    window.huddleEvents = [];
    function Harness() {
      const [expanded, setExpanded] = useState(false), [muted, setMuted] = useState(false), [left, setLeft] = useState(false);
      if (left) return <p>Huddle ended</p>;
      return <HuddleOverlay huddleId="hostile-huddle" spaceId="s1" expanded={expanded} muted={muted}
        duration={125} speakingMap={new Map()} connection="connected" selfUserId={null} cameraOn={false} localVideo={null} remoteVideos={new Map()} onToggleCamera={() => {}} participants={[{user_id: 'u-luma', user_name: 'Luma Fable', muted: false}]}
        onToggleExpanded={() => {window.huddleEvents.push('expand'); setExpanded(v => !v);}}
        onToggleMute={() => {window.huddleEvents.push('mute'); setMuted(v => !v);}}
        onLeave={() => {window.huddleEvents.push('leave'); setLeft(true);}} />;
    }
    createRoot(document.getElementById('root')).render(<Harness />);
  `;
  const result = await build({
    stdin: {contents, resolveDir: web, loader: 'tsx'}, bundle: true, write: false,
    platform: 'browser', format: 'iife', define: {'process.env.NODE_ENV': '"test"'},
    banner: {js: 'var process = { env: { NODE_ENV: "test" } };'},
    plugins: [{name: 'hostile-chat-context', setup(b) {
      b.onResolve({filter: /^@\/lib\/chat-context$/}, () => ({path: 'context', namespace: 'stub'}));
      // protected-file.ts reaches the api client as './api'; give it the test api too.
      b.onResolve({ filter: /^\.\/api$/ }, (args) => path.dirname(args.importer) === path.join(web, 'src', 'lib')
        ? { path: path.join(web, 'test/mounted/deft-api.ts') } : undefined);
      b.onLoad({filter: /.*/, namespace: 'stub'}, () => ({loader: 'ts', contents:
        `export const useChatContext = () => ({spaces: [{id:'s1', name:'fern', type:'public'}], orgMembers: [{id:'u-luma', name:'Luma Fable'}]});`}));
    }}],
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
  });
  // Real responsive CSS matters: without it both huddle variants are visible,
  // and a desktop button can accidentally satisfy a phone-sheet assertion.
  const source = (await readFile(path.join(web, 'src/app/globals.css'), 'utf8'))
    .replace('@import "tailwindcss";', `@import "tailwindcss" source(none);
      @source "../components/thread-panel.tsx";
      @source "../components/protected-file.tsx";
      @source "../components/lightbox.tsx";
      @source "../components/huddle-overlay.tsx";
      @source "../components/rich-composer.tsx";`);
  const css = await postcss([tailwind({base: web})]).process(source, {from: path.join(web, 'src/app/globals.css')});
  return {js: result.outputFiles[0].text, css: css.css};
}

// TESTS: the compile-only harness excludes everything below this marker.
const cachedAssets = new Map();
async function run(t, kind, scenario, check) {
  if (!cachedAssets.has(kind)) cachedAssets.set(kind, buildHostileAssets(kind));
  const assets = await cachedAssets.get(kind);
  const browser = await chromium.launch({headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? {executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE} : {})});
  try {
    for (const width of [1280, 390]) await t.test(`${width}px`, async () => {
      const page = await browser.newPage({viewport: {width, height: 844}});
      page.setDefaultTimeout(8000);
      const errors = [], externalRequests = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => {
        if (route.request().url().includes('untrusted.invalid')) externalRequests.push(route.request().url());
        return route.fulfill({contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root" style="height:100vh"></div></body></html>'});
      });
      try {
        await page.goto('http://127.0.0.1/chat?space=s1&thread=t1');
        await signIn(page);
        await page.evaluate(value => {window.hostileCase = value;}, scenario);
        await page.addStyleTag({content: assets.css});
        await page.addScriptTag({content: assets.js});
        await check(page, width);
        assert.deepEqual(errors, [], 'no uncaught runtime errors');
        // Only a thread mounts attachments; a huddle run has nothing to fetch.
        if (kind === 'thread') assert.deepEqual(externalRequests, [], 'attachment URLs must never bypass the protected file API');
      } finally { await page.close(); }
    });
  } finally { await browser.close(); }
}

async function loaded(page, name) {
  await page.getByRole('img', {name, exact: true}).waitFor();
  await page.waitForFunction(name => {
    const img = [...document.images].find(img => img.alt === name);
    return img?.complete && img.naturalWidth > 0;
  }, name);
}

async function openAndEscape(page, name, key = 'Enter') {
  await loaded(page, name);
  const button = page.getByRole('button', {name, exact: true});
  const src = await button.locator('img').getAttribute('src');
  assert.ok(src.startsWith('blob:'), 'thumbnail uses a protected blob');
  await button.focus();
  await page.keyboard.press(key);
  const preview = page.getByRole('img', {name: 'Image preview', exact: true});
  await preview.waitFor();
  assert.equal(await preview.getAttribute('src'), src, 'the clicked image, not another attachment, opens');
  await page.keyboard.press('Escape');
  await preview.waitFor({state: 'detached'});
  assert.equal(await page.evaluate(() => window.threadClosed), 0, 'first Escape must only close the picture');
}

test('hostile: multiple parent/reply pictures deduplicate modern and legacy ids and open independently by keyboard', t =>
  run(t, 'thread', 'mixed', async page => {
    for (const [name, key] of [['parent-a.png', 'Enter'], ['reply-b.png', 'Space'], ['reply-c.png', 'Enter']]) {
      await openAndEscape(page, name, key);
      assert.equal(await page.getByRole('img', {name, exact: true}).count(), 1, 'one thumbnail per id in a message');
    }
    assert.equal(await page.getByRole('button', {name: /field-notes.pdf/}).count(), 1, 'duplicate document remains one download card');
    assert.equal((await page.locator('body').innerText()).includes('[[file:'), false, 'legacy markers are hidden');
    assert.deepEqual((await page.evaluate(() => window.fileRequests)).sort(), ['/api/files/photo-a', '/api/files/photo-b', '/api/files/photo-c']);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('hostile: legacy-only parent and reply pictures use protected previews while a legacy PDF downloads', t =>
  run(t, 'thread', 'legacy', async page => {
    await openAndEscape(page, 'parent-a.png');
    await openAndEscape(page, 'reply-b.png');
    const download = page.waitForEvent('download');
    await page.getByRole('button', {name: /field-notes.pdf/}).click();
    assert.equal((await download).suggestedFilename(), 'field-notes.pdf');
    assert.equal(await page.getByRole('img', {name: 'Image preview'}).count(), 0, 'PDF never opens the lightbox');
    assert.ok((await page.evaluate(() => window.fileRequests)).includes('/api/files/document'));
  }));

test('hostile: rejected image fetch shows an error instead of an image and does not break healthy siblings', t =>
  run(t, 'thread', 'http-error', async page => {
    await page.getByRole('alert').filter({hasText: 'failed.png: Picture access denied'}).waitFor();
    assert.equal(await page.getByRole('img', {name: 'failed.png', exact: true}).count(), 0);
    assert.equal(await page.getByRole('button', {name: 'failed.png', exact: true}).count(), 0);
    await openAndEscape(page, 'reply-b.png');
    assert.equal(await page.getByRole('button', {name: /field-notes.pdf/}).count(), 1);
  }));

test('hostile: HTTP 200 with undecodable image bytes shows an error instead of a broken picture', t =>
  run(t, 'thread', 'corrupt', async page => {
    await page.getByRole('alert').filter({hasText: 'failed.png'}).waitFor();
    assert.equal(await page.getByRole('img', {name: 'failed.png', exact: true}).count(), 0);
    await openAndEscape(page, 'reply-b.png');
  }));

test('hostile: changing threads clears the previous thread picture and restores normal Escape', t =>
  run(t, 'thread', 'mixed', async page => {
    await loaded(page, 'parent-a.png');
    await page.getByRole('button', {name: 'parent-a.png', exact: true}).click();
    await page.getByRole('img', {name: 'Image preview'}).waitFor();
    await page.evaluate(() => window.switchThread());
    await page.getByText('New thread parent', {exact: true}).waitFor();
    assert.equal(await page.getByRole('img', {name: 'Image preview'}).count(), 0, 'old picture must not outlive its thread');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.threadClosed === 1);
  }));

test('hostile: desktop panel and actual phone sheet retain keyboard mute, unmute, minimise, expand and leave', t =>
  run(t, 'huddle', 'controls', async (page, width) => {
    const press = async (locator, key = 'Enter') => {await locator.focus(); await page.keyboard.press(key);};
    const open = () => page.getByRole('button', {name: width < 768 ? 'Open huddle in fern' : 'Expand huddle', exact: true});
    await open().waitFor();
    for (let round = 0; round < 2; round++) {
      await press(open());
      const panel = width < 768 ? page.getByRole('dialog', {name: 'Huddle in #fern'})
        : page.locator('[data-huddle-view="panel-laptop"]');
      await panel.waitFor();
      assert.equal(await page.getByRole('dialog').count(), width < 768 ? 1 : 0, 'only the correct responsive variant is accessible');
      assert.equal(await panel.locator('button:disabled').count(), 0, 'no dead controls');
      assert.equal(await page.getByRole('button', {name: /coming soon|screen share|invite|^Share$|^Add$/i}).count(), 0);
      const mic = muted => panel.getByRole('button', {name: width < 768 ? (muted ? 'Unmute' : 'Mute') : (muted ? 'Unmute huddle microphone' : 'Mute huddle microphone'), exact: true});
      await press(mic(false), 'Space');
      await mic(true).waitFor();
      await press(mic(true));
      await mic(false).waitFor();
      if (round === 0) {
        await press(panel.getByRole('button', {name: 'Minimize huddle', exact: true}));
        await open().waitFor();
      } else {
        await press(panel.getByRole('button', {name: 'Leave huddle', exact: true}));
        await page.getByText('Huddle ended', {exact: true}).waitFor();
      }
    }
    assert.deepEqual(await page.evaluate(() => window.huddleEvents), ['expand', 'mute', 'mute', 'expand', 'expand', 'mute', 'mute', 'leave']);
  }));
