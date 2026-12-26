import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { MEDIA_SAMPLES, wav } from '../../test/mounted/media-samples';

// Video and audio on the real file page, mounted in Chromium with the API mocked:
// nothing is loaded before Play, one load through the content route, the browser's
// own player over the file in memory, and what is shown when it can't play.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const CANT_PLAY = "This browser can't play this file.";
const PREVIEW = '/api/drive-files/file1/content?purpose=preview';
const LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";
const session = `h.${Buffer.from(JSON.stringify({ id: 'me', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.s`;

let browser: any;
let js = '';
let css = '';
before(async () => {
  const at = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { mutate } from 'swr';
import { AuthProvider } from ${at('lib/auth-context.tsx')};
import FilePage from ${at('app/(app)/f/[fileId]/page.tsx')};
window.__deftTestParams = { fileId: 'file1' };
window.__root = createRoot(document.getElementById('root'));
window.__reread = () => mutate('/api/drive-files/file1');
window.__root.render(createElement(AuthProvider, null, createElement(FilePage)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') }, loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: LINK, loader: 'js', resolveDir: web }));
      },
    }],
  });
  js = result.outputFiles[0].text;
  css = await appStyles(['src/app/(app)/f', 'src/components/drive', 'src/components/controls']);
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); });

type Options = { phone?: boolean; size?: number; downloadOnly?: boolean; status?: number; stream?: boolean };

async function open(name: string, bytes: Uint8Array, options: Options = {}) {
  const tab = await browser.newPage({ viewport: options.phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: Boolean(options.phone) });
  tab.setDefaultTimeout(6000);
  const loads: string[] = [];
  const page = { status: options.status ?? 200, version: 1, name, gone: false };
  const file = () => ({
    id: 'file1', drive_id: 'd1', folder_id: null, name: page.name, size_bytes: options.size ?? bytes.byteLength, mime_type: 'application/octet-stream', kind: 'binary',
    version_count: page.version, preview: 'none', download_only: options.downloadOnly ?? false,
    created_by: 'me', created_at: '2026-12-01T00:00:00Z', updated_by: 'me', updated_at: `2026-12-0${page.version}T00:00:0${page.name === name ? 0 : 1}Z`,
  });
  // Counts the addresses made for media and those taken back; with `stream`, the test hands out the bytes itself.
  await tab.addInitScript(({ stream }: { stream: boolean }) => {
    const w = window as any;
    w.__urls = [];
    const make = URL.createObjectURL.bind(URL);
    const take = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob) => { const url = make(blob); w.__urls.push({ url, type: blob.type, freed: false }); return url; };
    URL.revokeObjectURL = (url: string) => { for (const made of w.__urls) if (made.url === url) made.freed = true; take(url); };
    if (!stream) return;
    const real = window.fetch.bind(window);
    w.__streams = [];
    window.fetch = (input: any, init: any) => {
      if (!String(input).includes('/content')) return real(input, init);
      const entry: any = { aborted: false };
      const body = new ReadableStream({ start(controller) { entry.push = (size: number) => controller.enqueue(new Uint8Array(size)); entry.controller = controller; } });
      init.signal.addEventListener('abort', () => { entry.aborted = true; entry.controller.error(init.signal.reason); });
      w.__streams.push(entry);
      return Promise.resolve(new Response(body, { status: 200 }));
    };
  }, { stream: Boolean(options.stream) });
  await tab.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    switch (url.pathname) {
      case '/f/file1': return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
      case '/api/auth/me': return send(200, { user: { id: 'me', name: 'Ana', email: 'ana@example.test', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } });
      case '/api/members': return send(200, [{ id: 'me', name: 'Ana' }]);
      case '/api/drive-files/capabilities': return send(200, { files_enabled: true, max_file_bytes: 50_000_000, pdf_viewer: true });
      case '/api/drive-files/file1': return page.gone ? send(404, { error: 'File not found', code: 'NOT_FOUND' }) : send(200, { file: file(), drive: { id: 'd1', name: 'Plans', kind: 'workspace' }, folders: [], role: 'view', can_edit: false, can_see_versions: false, can_delete_forever: false });
      case '/api/drive-files/file1/content':
        loads.push(`${url.pathname}${url.search}`);
        return page.status === 200 ? route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.from(bytes) }) : send(page.status, { error: 'No', code: 'NO' });
      default: return route.abort();
    }
  });
  await tab.goto(`${ORIGIN}/f/file1`);
  await tab.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); localStorage.setItem('deft-refresh-token', token); }, session);
  await tab.addScriptTag({ content: js });
  await tab.getByRole('heading', { name }).waitFor();
  const urls = (): Promise<Array<{ url: string; type: string; freed: boolean }>> => tab.evaluate(() => (window as any).__urls);
  return { tab, loads, page, urls, play: tab.getByRole('button', { name: /^Play \(/ }) };
}

const media = (tab: any) => tab.locator('video, audio');

for (const [name, bytes, tag, type] of [
  ['clip.webm', MEDIA_SAMPLES.videoWebm, 'video', 'video/webm'], ['clip.mp4', MEDIA_SAMPLES.videoMp4, 'video', 'video/mp4'],
  ['memo.webm', MEDIA_SAMPLES.audioWebm, 'audio', 'audio/webm'], ['song.mp3', MEDIA_SAMPLES.mp3, 'audio', 'audio/mpeg'],
  ['voice.ogg', MEDIA_SAMPLES.ogg, 'audio', 'audio/ogg'], ['tone.wav', wav(), 'audio', 'audio/wav'],
  ['misnamed.mp3', MEDIA_SAMPLES.videoWebm, 'video', 'video/webm'],
] as const) test(`mounted: ${name} is loaded once after Play and plays in the browser's own ${tag} player`, async () => {
  const { tab, loads, urls, play } = await open(name, bytes);
  await play.waitFor();
  await tab.waitForTimeout(200);
  assert.deepEqual(loads, [], 'nothing is loaded before Play');
  await play.focus();
  await tab.keyboard.press('Enter');
  const player = media(tab);
  await player.waitFor();
  assert.equal(await player.evaluate((el: HTMLMediaElement) => el.tagName.toLowerCase()), tag);
  await tab.waitForFunction(() => document.querySelector<HTMLMediaElement>('video, audio')!.readyState >= 1);
  assert.deepEqual(await player.evaluate((el: HTMLMediaElement) => [el.controls, el.paused, el.autoplay, el.getAttribute('aria-label'), el === document.activeElement]),
    [true, true, false, name, true], 'controls, no autoplay, the name as label, and the keyboard is on it');
  assert.deepEqual((await urls()).map((u) => u.type), [type]);
  await player.evaluate(async (el: HTMLMediaElement) => {
    const ended = new Promise((resolve) => { el.onended = resolve; });
    el.muted = true;
    await el.play();
    await ended;
  });
  assert.deepEqual(loads, [PREVIEW], 'the whole file was loaded once');
  await tab.close();
});

for (const [name, bytes, made] of [
  ['page.mp4', Buffer.from('\0<html><script>document.title = 1</script></html>'), 0],
  ['film.mp4', MEDIA_SAMPLES.mkv, 0],
  // Its sound could be played, its picture not.
  ['phone.mp4', MEDIA_SAMPLES.hevcMp4, 1],
  ['camera.mov', MEDIA_SAMPLES.mov, 1],
] as const) test(`mounted: ${name} that can't be played says so, with Download`, async () => {
  const { tab, urls, play } = await open(name, bytes);
  await play.click();
  await tab.getByRole('alert').getByText(CANT_PLAY, { exact: true }).waitFor();
  assert.equal(await media(tab).count(), 0);
  const preview = tab.getByRole('region', { name: 'Preview' });
  assert.equal(await preview.getByRole('button', { name: 'Download' }).evaluate((el: Element) => el === document.activeElement), true);
  const all = await urls();
  assert.equal(all.length, made, made ? 'the browser was asked' : 'never handed to the browser as media');
  assert.ok(all.every((u) => u.freed));
  await tab.close();
});

test('mounted: progress shows while it loads, and Stop ends the load', async () => {
  const { tab, play } = await open('clip.webm', MEDIA_SAMPLES.videoWebm, { stream: true, size: 1000 });
  await play.press('Enter');
  const bar = tab.getByRole('progressbar', { name: 'Loading clip.webm' });
  await bar.waitFor();
  const stop = tab.getByRole('button', { name: 'Stop loading clip.webm', exact: true });
  assert.equal(await stop.innerText(), 'Stop');
  assert.equal(await stop.evaluate((el: Element) => el === document.activeElement), true, 'the keyboard is on Stop, which names what is loading');
  await tab.evaluate(() => (window as any).__streams[0].push(420));
  await tab.getByText('Loading… 42%').waitFor();
  assert.equal(await bar.getAttribute('aria-valuenow'), '42');
  await tab.keyboard.press('Enter');
  await play.waitFor();
  assert.equal(await tab.evaluate(() => (window as any).__streams[0].aborted), true);
  assert.equal(await play.evaluate((el: Element) => el === document.activeElement), true, 'the keyboard is back on Play');
  assert.equal(await tab.getByRole('alert').count(), 0, 'stopping is not an error');
  await play.press('Enter');
  await bar.waitFor();
  await tab.evaluate(() => (window as any).__root.unmount());
  assert.equal(await tab.evaluate(() => (window as any).__streams[1].aborted), true, 'leaving the page stops it too');
  await tab.close();
});

test('mounted: the memory is freed when the page closes, and a new version starts over; a rename keeps playing', async () => {
  const { tab, page, urls, play, loads } = await open('clip.webm', MEDIA_SAMPLES.videoWebm);
  await play.click();
  await media(tab).waitFor();
  page.name = 'renamed.webm';
  await tab.evaluate(() => (window as any).__reread());
  await tab.getByRole('heading', { name: 'renamed.webm' }).waitFor();
  assert.equal(await media(tab).getAttribute('aria-label'), 'renamed.webm');
  assert.equal((await urls())[0]!.freed, false);
  page.version = 2;
  await tab.evaluate(() => (window as any).__reread());
  await play.waitFor();
  assert.equal(await media(tab).count(), 0);
  assert.equal((await urls())[0]!.freed, true);
  await play.click();
  await media(tab).waitFor();
  await tab.evaluate(() => (window as any).__root.unmount());
  assert.deepEqual((await urls()).map((u) => u.freed), [true, true]);
  assert.equal(loads.length, 2);
  await tab.close();
});

test('mounted: someone who loses access while it plays loses the player with the page', async () => {
  const { tab, page, urls, play } = await open('clip.webm', MEDIA_SAMPLES.videoWebm);
  await play.click();
  await media(tab).waitFor();
  page.gone = true;
  await tab.evaluate(() => (window as any).__reread());
  await tab.getByText('This file isn’t available').waitFor();
  assert.equal(await media(tab).count(), 0);
  assert.equal((await urls())[0]!.freed, true);
  await tab.close();
});

test('mounted: a load that fails says so and can be tried again', async () => {
  const { tab, page, play } = await open('clip.webm', MEDIA_SAMPLES.videoWebm, { status: 404 });
  await play.click();
  await tab.getByRole('alert').getByText("Couldn't load the file. Try again.").waitFor();
  page.status = 200;
  await play.click();
  await media(tab).waitFor();
  await tab.close();
});

test('mounted: on a phone a file over 25 MB suggests downloading and can still be played', async () => {
  const MB = 1024 * 1024;
  const advice = /On a phone, it's better to download it/;
  const big = await open('clip.webm', MEDIA_SAMPLES.videoWebm, { phone: true, size: 32 * MB });
  await big.tab.getByText("This file is 32 MB. On a phone, it's better to download it.").waitFor();
  assert.equal(await big.tab.getByRole('region', { name: 'Preview' }).getByRole('button', { name: 'Download' }).count(), 1);
  assert.equal(await big.play.innerText(), 'Play (32 MB)');
  await big.play.tap();
  await media(big.tab).waitFor();
  const box = await media(big.tab).boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.height <= 844 * 0.7 + 1, 'the video fits the screen');
  await big.tab.close();
  const edge = await open('clip.webm', MEDIA_SAMPLES.videoWebm, { phone: true, size: 25 * MB });
  await edge.play.waitFor();
  assert.equal(await edge.tab.getByText(advice).count(), 0);
  await edge.tab.close();
  const desktop = await open('clip.webm', MEDIA_SAMPLES.videoWebm, { size: 32 * MB });
  await desktop.play.waitFor();
  assert.equal(await desktop.tab.getByText(advice).count(), 0);
  await desktop.tab.close();
});

test('mounted: the sound bar is dark in the dark theme', async () => {
  const { tab, play } = await open('song.mp3', MEDIA_SAMPLES.mp3);
  await play.click();
  const scheme = () => media(tab).evaluate((el: Element) => getComputedStyle(el).colorScheme);
  await media(tab).waitFor();
  assert.notEqual(await scheme(), 'dark');
  await tab.evaluate(() => { document.documentElement.className = 'dark'; });
  assert.equal(await scheme(), 'dark');
  await tab.close();
});

test('mounted: no Play for other kinds of file, nor for one kept for download only', async () => {
  for (const [name, downloadOnly, words] of [['film.mkv', false, 'There’s no preview for this kind of file.'], ['clip.mp4', true, 'This kind of file is kept for download only.']] as const) {
    const { tab, play } = await open(name, MEDIA_SAMPLES.mkv, { downloadOnly });
    await tab.getByText(words).waitFor();
    assert.equal(await play.count(), 0);
    await tab.close();
  }
});
