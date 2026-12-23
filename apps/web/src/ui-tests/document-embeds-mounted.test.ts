import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { EMBED_FRAME_ORIGINS } from '@deft/doc-schema/embeds';

// Figma, YouTube and Loom blocks in the mounted document editor and its
// read-only copy, in Chromium: nothing is asked of another site before Load,
// what the frame is given, a pasted address stays a link until "Show as
// embed", the form, and a plain link in an earlier version.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';
const VIDEO = 'dQw4w9WgXcQ';
const KEY = 'AbCdEfGhIjKlMnOpQrStUv';

let script = '';
let browser: any;

before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import * as Y from 'yjs';
import { DocumentEditor, DocumentReadOnly } from ${JSON.stringify(path.join(web, 'src/components/documents/document-editor.tsx'))};
window.notices = [];
const root = createRoot(document.getElementById('root'));
const names = new Map();
const user = { id: 'u1', color: '#333' };
window.showEditor = (editable) => {
  const ydoc = window.ydoc ??= new Y.Doc();
  const provider = window.provider ??= { on() {}, off() {}, awareness: { clientID: ydoc.clientID, doc: ydoc, states: new Map(), getStates: () => new Map(), getLocalState: () => null, setLocalState() {}, setLocalStateField() {}, on() {}, off() {} } };
  root.render(h(DocumentEditor, { documentId: 'doc1', provider, ydoc, user, names, editable, onNotice: (t) => window.notices.push(t), onEditor: (e) => { window.editor = e; } }));
};
window.showVersion = (content) => root.render(h(DocumentReadOnly, { content, embedsAsLinks: true }));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({
          contents: args.path === 'next/navigation'
            ? 'export const usePathname = () => "/d/doc1"; export const useParams = () => ({}); export const useRouter = () => ({ push() {}, replace() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams();'
            : args.path === 'next/link'
              ? "import { createElement } from 'react'; export default function Link({ children, prefetch, ...rest }) { return createElement('a', rest, children); }"
              : 'export default function dynamic() { return () => null; }',
          loader: 'js', resolveDir: web,
        }));
      },
    }],
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});

after(async () => { await browser?.close(); });

async function open() {
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  const outside: Array<{ url: string; referer: string | null }> = [];
  await page.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === ORIGIN) {
      if (url.pathname === '/d/doc1') {
        return route.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': `frame-src 'self' ${EMBED_FRAME_ORIGINS.join(' ')}` }, body: '<!doctype html><div id="root"></div>' });
      }
      return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"x","code":"X"}' });
    }
    outside.push({ url: request.url(), referer: request.headers().referer ?? null });
    return route.fulfill({ contentType: 'text/html', body: '<p>player</p>' });
  });
  await page.goto(`${ORIGIN}/d/doc1`);
  await page.addScriptTag({ content: script });
  return { page, outside };
}

const editorOf = (page: any) => page.locator('.deft-document-editor');
const attrs = (page: any) => page.evaluate(() => (window as any).editor.getJSON().content.filter((n: any) => n.type === 'image').map((n: any) => [n.attrs.src, n.attrs.alt]));
async function paste(page: any, text: string, html = '') {
  await page.evaluate(([plain, rich]: string[]) => {
    const data = new DataTransfer();
    data.setData('text/plain', plain!);
    if (rich) data.setData('text/html', rich);
    (window as any).editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, [text, html]);
  await page.waitForTimeout(50);
}

test('a pasted address stays a link until "Show as embed"; the frame loads on Load alone, sandboxed and without a referrer', async () => {
  const { page, outside } = await open();
  await page.evaluate(() => (window as any).showEditor(true));
  await editorOf(page).waitFor();
  await editorOf(page).click();
  const offer = page.getByRole('button', { name: 'Show as embed' });

  await paste(page, 'https://example.com/page');
  assert.equal(await offer.count(), 0, 'another site gets no offer');
  await page.keyboard.press('Enter');
  await page.keyboard.type('See ');
  await paste(page, `https://youtu.be/${VIDEO}`);
  assert.equal(await offer.count(), 0, 'a line with other text gets no offer');
  await page.keyboard.press('Enter');

  await paste(page, `https://youtu.be/${VIDEO}?t=90&si=abc`);
  await offer.waitFor();
  assert.deepEqual(await attrs(page), [], 'it is a link');
  await page.keyboard.press('Escape');
  assert.equal(await offer.count(), 0);
  assert.deepEqual(await attrs(page), [], 'dismissed, it stays a link');
  await page.keyboard.press('Enter');

  await paste(page, `https://youtu.be/${VIDEO}?t=90&si=abc`);
  await offer.click();
  await page.keyboard.type('after');
  assert.deepEqual(await attrs(page), [[`deft-embed:youtube/${VIDEO}/90`, null]], 'only the site, the id and the start; typing goes on below');
  assert.equal(await page.locator('iframe').count(), 0);
  assert.deepEqual(outside, [], 'nothing was asked of another site');
  await page.getByText('YouTube will see that you opened this.').waitFor();

  await page.getByRole('button', { name: 'Load YouTube video' }).click();
  const frame = page.locator('iframe');
  await frame.waitFor();
  await page.frameLocator('iframe').getByText('player').waitFor();
  assert.deepEqual(await frame.evaluate((el: HTMLIFrameElement) => [el.src, el.getAttribute('sandbox'), el.referrerPolicy, el.title]),
    [`https://www.youtube-nocookie.com/embed/${VIDEO}?start=90`, 'allow-scripts allow-same-origin', 'no-referrer', 'YouTube video (YouTube)']);
  assert.deepEqual(outside, [{ url: `https://www.youtube-nocookie.com/embed/${VIDEO}?start=90`, referer: null }]);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Close YouTube video');

  assert.equal(await page.evaluate(() => (window as any).editor.getText().includes('YouTube video: https://www.youtube.com/watch?v=')), true, 'copied text is the name and the address');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('iframe'));
  await page.close();
});

test('the form takes an address and a name, adds any other address as a link, and refuses what is no address', async () => {
  const { page, outside } = await open();
  await page.evaluate(() => (window as any).showEditor(true));
  await editorOf(page).click();
  const form = page.getByRole('dialog', { name: 'Embed' });
  const openForm = () => page.evaluate(() => (window as any).editor.commands.openEmbedForm());
  await openForm();
  await form.getByLabel('Figma, YouTube or Loom address').fill('hello');
  await form.getByRole('button', { name: 'Add' }).click();
  await form.getByRole('alert').waitFor();
  await form.getByLabel('Figma, YouTube or Loom address').fill(`https://www.figma.com/proto/${KEY}/Flow?node-id=1-2`);
  await form.getByLabel('Name (optional)').fill('Checkout');
  await page.keyboard.press('Enter');
  await form.waitFor({ state: 'detached' });
  assert.deepEqual(await attrs(page), [[`deft-embed:figma/proto/${KEY}`, 'Checkout']]);

  await openForm();
  await form.getByLabel('Figma, YouTube or Loom address').fill('https://vimeo.com/1234');
  await page.keyboard.press('Enter');
  assert.equal(await editorOf(page).locator('a[href="https://vimeo.com/1234"]').count(), 1);
  assert.match((await page.evaluate(() => (window as any).notices)).join(), /Only Figma, YouTube and Loom/);
  assert.equal((await attrs(page)).length, 1);

  await page.getByRole('button', { name: 'Edit name' }).click();
  await page.getByLabel('Name', { exact: true }).fill('New name');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Load New name' }).waitFor();
  assert.deepEqual(await attrs(page), [[`deft-embed:figma/proto/${KEY}`, 'New name']]);

  // Someone who can only read can load it and change nothing.
  await page.evaluate(() => (window as any).showEditor(false));
  await page.waitForFunction(() => !(window as any).editor.isEditable);
  // As with a live view of tasks, the block follows at the next change or caret, here an empty one.
  await page.evaluate(() => { const { view, state } = (window as any).editor; view.dispatch(state.tr); });
  await page.getByRole('button', { name: 'Edit name' }).waitFor({ state: 'detached' });
  await openForm();
  assert.equal(await form.count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Load New name' }).count(), 1);
  assert.deepEqual(outside, []);
  await page.close();
});

test('an earlier version shows a plain link, and a reference that is not well formed shows no frame', async () => {
  const { page, outside } = await open();
  await page.evaluate((src: string) => (window as any).showVersion({ type: 'doc', content: [
    { type: 'image', attrs: { src, alt: 'Demo', id: 'a' } },
    { type: 'image', attrs: { src: 'deft-embed:youtube/https://evil.example', alt: 'Bad', id: 'b' } },
  ] }), `deft-embed:youtube/${VIDEO}`);
  const link = page.getByRole('link', { name: 'Demo' });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), `https://www.youtube.com/watch?v=${VIDEO}`);
  assert.equal(await page.getByRole('button').count(), 0);
  assert.equal(await page.getByText('Image not available').count(), 1);
  assert.equal(await page.locator('iframe').count(), 0);
  assert.deepEqual(outside, []);
  await page.close();
});
