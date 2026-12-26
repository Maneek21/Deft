import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pageHeaders } from './page-headers';

// Figma, YouTube and Loom blocks in the mounted document editor and its
// read-only copy, in Chromium: nothing is asked of another site before Load,
// what the frame is given, a pasted address stays a link until "Show as
// embed", the form, and a plain link in an earlier version.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');
const ORIGIN = 'http://127.0.0.1';
const VIDEO = 'dQw4w9WgXcQ';
const KEY = 'AbCdEfGhIjKlMnOpQrStUv';
const LOOM = '0123456789abcdef0123456789abcdef';
/** The page policy of the app itself (next.config.ts). */
const headers = pageHeaders({ NEXT_PUBLIC_API_URL: ORIGIN, NEXT_PUBLIC_WS_URL: ORIGIN });
const PAGE_HEADERS = { 'content-security-policy': headers['Content-Security-Policy']!, 'referrer-policy': headers['Referrer-Policy']! };

let script = '';
let css = '';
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
  const globals = path.join(web, 'src/app/globals.css');
  const source = (await readFile(globals, 'utf8'))
    .replace('@import "tailwindcss";', '@import "tailwindcss" source(none);\n@source "../components/documents";\n@source "../lib/editor";');
  css = (await postcss([tailwind({ base: web })]).process(source, { from: globals })).css;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});

after(async () => { await browser?.close(); });

async function open(size: { width: number; height: number } = { width: 1440, height: 900 }) {
  const page = await browser.newPage({ viewport: size });
  page.setDefaultTimeout(10_000);
  const outside: Array<{ url: string; referer: string | null }> = [];
  await page.route('**/*', (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === ORIGIN) {
      if (url.pathname === '/d/doc1') {
        return route.fulfill({ contentType: 'text/html', headers: PAGE_HEADERS, body: '<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0"><div id="root" style="padding:0 20px"></div>' });
      }
      return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"x","code":"X"}' });
    }
    outside.push({ url: request.url(), referer: request.headers().referer ?? null });
    return route.fulfill({ contentType: 'text/html', body: '<p>player</p>' });
  });
  await page.goto(`${ORIGIN}/d/doc1`);
  await page.addStyleTag({ content: css });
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

test('a pasted address stays a link until "Show as embed"; the frame loads on Load alone, sandboxed, and YouTube learns the address of the workspace only', async () => {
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
  await page.getByText('YouTube will see that you opened this, and the address of your workspace.').waitFor();

  await page.getByRole('button', { name: 'Load YouTube video' }).click();
  const frame = page.locator('iframe');
  await frame.waitFor();
  await page.frameLocator('iframe').getByText('player').waitFor();
  assert.deepEqual(await frame.evaluate((el: HTMLIFrameElement) => [el.src, el.getAttribute('sandbox'), el.referrerPolicy, el.title]),
    [`https://www.youtube-nocookie.com/embed/${VIDEO}?start=90`, 'allow-scripts allow-same-origin', 'strict-origin-when-cross-origin', 'YouTube video (YouTube)']);
  assert.deepEqual(outside, [{ url: `https://www.youtube-nocookie.com/embed/${VIDEO}?start=90`, referer: `${ORIGIN}/` }]);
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

/** Fills the editor with paragraphs, the caret in the empty one at `index`. */
const fill = (page: any, count: number, index: number) => page.evaluate(([total, at]: number[]) => {
  const { editor } = window as any;
  editor.commands.setContent({ type: 'doc', content: Array.from({ length: total! }, (_, i) => ({ type: 'paragraph', content: i === at ? [] : [{ type: 'text', text: `Line ${i}` }] })) });
  let pos = 0;
  for (let i = 0; i < at!; i += 1) pos += editor.state.doc.child(i).nodeSize;
  editor.chain().focus().setTextSelection(pos + 1).scrollIntoView().run();
}, [count, index]);
const focused = (page: any) => page.evaluate(() => document.activeElement?.textContent || document.activeElement?.getAttribute('aria-label'));

test('the offer is reached with Tab in the middle of a document and in a table, as its message says', async () => {
  const { page, outside } = await open();
  await page.evaluate(() => (window as any).showEditor(true));
  await editorOf(page).click();
  const offer = page.getByRole('button', { name: 'Show as embed' });
  // Another embed below, whose buttons come after the text in the order of the page.
  await fill(page, 5, 2);
  await paste(page, `https://youtu.be/${VIDEO}`);
  await page.getByRole('status').filter({ hasText: 'Press Tab to reach the button.' }).waitFor({ state: 'attached' });
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'Show as embed');
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'Keep the link');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  assert.deepEqual(await attrs(page), [[`deft-embed:youtube/${VIDEO}`, null]]);

  await page.evaluate(() => (window as any).editor.chain().focus('end').insertTable({ rows: 2, cols: 2, withHeaderRow: false }).run());
  await paste(page, `https://www.loom.com/share/${LOOM}`);
  await offer.waitFor();
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'Show as embed');
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => { const found: string[] = []; (window as any).editor.state.doc.descendants((n: any, _: number, parent: any) => { if (n.type.name === 'image') found.push(parent.type.name); }); return found; }), ['doc', 'tableCell']);
  // With no offer, Tab moves through the table as before. The text has the focus again a frame after the embed is there.
  await page.locator('.ProseMirror:focus').waitFor();
  const before = await page.evaluate(() => (window as any).editor.state.selection.from);
  await page.keyboard.press('Tab');
  assert.ok(await page.evaluate(() => (window as any).editor.state.selection.from) > before);
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('ProseMirror')), true);
  assert.deepEqual(outside, []);
  await page.close();
});

test('the offer stays inside the window: above the last line, on a phone, and above an open keyboard', async () => {
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const { page } = await open(size);
    await page.evaluate(() => (window as any).showEditor(true));
    await editorOf(page).click();
    const bar = page.getByRole('group', { name: 'Pasted address' });
    const line = () => page.evaluate(() => (window as any).editor.view.dom.querySelector('a[href*="youtu.be"]').getBoundingClientRect().toJSON());
    await fill(page, 60, 59);
    await paste(page, `https://youtu.be/${VIDEO}`);
    await bar.waitFor();
    // The end of the window right under the line.
    const end = Math.ceil((await line()).bottom) + 10;
    await page.setViewportSize({ width: size.width, height: Math.min(end, size.height) });
    await page.waitForTimeout(100);
    let box = await bar.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= Math.min(end, size.height) && box.x >= 0 && box.x + box.width <= size.width, JSON.stringify(box));
    assert.ok(box.y + box.height <= (await line()).top, JSON.stringify(['it is above the line', box, await line(), end]));

    // A keyboard covers the lower part: the visual viewport shrinks and the window does not.
    await page.setViewportSize(size);
    await fill(page, 60, 5);
    await page.evaluate(() => window.scrollTo(0, 0));
    await paste(page, `https://youtu.be/${VIDEO}`);
    await bar.waitFor();
    const under = await bar.boundingBox();
    assert.ok(under.y >= (await line()).bottom, 'with room it is under the line');
    const height = Math.ceil((await line()).bottom) + 10;
    await page.evaluate(`Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => ${height} });
      window.visualViewport.dispatchEvent(new Event('resize'));`);
    await page.waitForTimeout(50);
    box = await bar.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= height, JSON.stringify([box, height]));
    assert.ok(box.y + box.height <= (await line()).top);
    await page.close();
  }
});

test('a Figma and a Loom frame load under the policy of the page and learn no address, also on a phone', async () => {
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const { page, outside } = await open(size);
    const refused: string[] = [];
    page.on('console', (message: any) => { if (/Content Security Policy/i.test(message.text())) refused.push(message.text()); });
    await page.evaluate(() => (window as any).showEditor(true));
    await editorOf(page).waitFor();
    await page.evaluate(([figma, loom]: string[]) => (window as any).editor.commands.setContent({ type: 'doc', content: [
      { type: 'image', attrs: { src: figma, alt: 'Checkout' } }, { type: 'image', attrs: { src: loom, alt: 'A name far too long for the width of a phone, so it is cut off with dots at the end' } },
      { type: 'paragraph' },
    ] }), [`deft-embed:figma/design/${KEY}`, `deft-embed:loom/${LOOM}/5`]);
    await page.getByText('Figma file. Figma will see that you opened this.', { exact: true }).waitFor();
    await page.getByText('Loom video. Loom will see that you opened this.', { exact: true }).waitFor();
    assert.deepEqual(outside, []);
    await page.getByRole('button', { name: 'Load Checkout' }).click();
    await page.getByRole('button', { name: /^Load A name/ }).click();
    for (const index of [0, 1]) await page.frameLocator('iframe').nth(index).getByText('player').waitFor();
    assert.deepEqual(await page.locator('iframe').evaluateAll((frames: HTMLIFrameElement[]) => frames.map((el) => [el.src, el.getAttribute('sandbox'), el.referrerPolicy])), [
      [`https://embed.figma.com/design/${KEY}?embed-host=deft`, 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox', 'no-referrer'],
      [`https://www.loom.com/embed/${LOOM}?t=5`, 'allow-scripts allow-same-origin', 'no-referrer'],
    ]);
    const asked: Array<{ url: string; referer: string | null }> = outside;
    assert.deepEqual(asked.map((request) => [new URL(request.url).host, request.referer]), [['embed.figma.com', null], ['www.loom.com', null]]);
    assert.deepEqual(refused, []);
    assert.deepEqual(await page.evaluate(() => Array.from(document.querySelectorAll('*')).filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).map((el) => el.outerHTML.slice(0, 200))), []);
    for (const control of await page.locator('[data-embed] :is(button, a, iframe)').all()) {
      const box = await control.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= size.width, JSON.stringify(box));
    }
    // A site that is not one of the three is refused by the same policy.
    await page.evaluate(() => { const frame = document.createElement('iframe'); frame.src = 'https://example.com/'; document.body.append(frame); });
    await page.waitForTimeout(100);
    assert.equal(outside.length, 2);
    await page.close();
  }
});

test('losing the right to edit takes an unfinished name away at once', async () => {
  const { page } = await open();
  await page.evaluate(() => (window as any).showEditor(true));
  await editorOf(page).waitFor();
  await page.evaluate((src: string) => (window as any).editor.commands.setContent({ type: 'doc', content: [{ type: 'image', attrs: { src, alt: 'Demo' } }] }), `deft-embed:youtube/${VIDEO}`);
  await page.getByRole('button', { name: 'Edit name' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Half a na');
  await page.evaluate(() => (window as any).showEditor(false));
  await page.getByLabel('Name', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('button', { name: 'Edit name' }).count(), 0);
  await page.getByRole('button', { name: 'Load Demo' }).waitFor();
  // Given back, it starts from the name the document has.
  await page.evaluate(() => (window as any).showEditor(true));
  await page.getByRole('button', { name: 'Edit name' }).click();
  assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'Demo');
  await page.close();
});

test('copied and pasted inside the editor an embed stays one, in a callout too, and the text copied is a plain link', async () => {
  const { page } = await open();
  await page.evaluate(() => (window as any).showEditor(true));
  await editorOf(page).waitFor();
  const long = 'n'.repeat(400);
  const copied = await page.evaluate(([src, name]: string[]) => {
    const { editor } = window as any;
    editor.commands.setContent({ type: 'doc', content: [
      { type: 'image', attrs: { src, alt: 'Demo' } }, { type: 'callout', attrs: { emoji: '💡' }, content: [{ type: 'image', attrs: { src, alt: name } }] }, { type: 'paragraph' },
    ] });
    editor.commands.selectAll();
    const data = new DataTransfer();
    editor.view.dom.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
    editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] });
    return [data.getData('text/plain'), data.getData('text/html')];
  }, [`deft-embed:youtube/${VIDEO}`, long]);
  assert.match(copied[0], new RegExp(`Demo: https://www\\.youtube\\.com/watch\\?v=${VIDEO}`));
  await editorOf(page).click();
  await paste(page, copied[0], copied[1].replace('n'.repeat(200), long));
  const names = await page.evaluate(() => { const found: string[] = []; (window as any).editor.state.doc.descendants((n: any, _: number, parent: any) => { if (n.type.name === 'image') found.push(`${parent.type.name}:${n.attrs.src}:${n.attrs.alt.length}`); }); return found; });
  assert.deepEqual(names, [`doc:deft-embed:youtube/${VIDEO}:4`, `callout:deft-embed:youtube/${VIDEO}:200`]);
  await page.close();
});
