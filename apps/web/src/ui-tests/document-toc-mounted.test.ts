import '../lib/editor/document-toc.test';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const BOUND_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function evalBounded<T = any>(page: any, fn: any, arg?: any): Promise<T> {
  const run = arg !== undefined ? page.evaluate(fn, arg) : page.evaluate(fn);
  return withTimeout(run, BOUND_MS, 'page.evaluate');
}

const nextFrames = (page: any) => evalBounded(
  page,
  () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
);

let browser: any;
let css = '';
const files = new Map<string, string>();

before(async () => {
  const result = await build({
    stdin: {
      resolveDir: web,
      sourcefile: 'entry.tsx',
      loader: 'tsx',
      contents: `
        import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import * as Y from 'yjs';
        import { prosemirrorJSONToYDoc, updateYFragment, yDocToProsemirrorJSON } from '@tiptap/y-tiptap';
        import { getDocumentSchema } from '@deft/doc-schema/extensions';
        import { DocumentEditor, DocumentReadOnly } from './src/components/documents/document-editor';

        const root = createRoot(document.getElementById('root'));
        const names = new Map([['u1', 'Ana'], ['u2', 'Ben']]);
        const user = { id: 'u1', color: '#2563eb' };
        const makeProvider = (ydoc) => ({
          on() {},
          off() {},
          awareness: {
            clientID: ydoc.clientID,
            doc: ydoc,
            states: new Map(),
            getStates: () => new Map(),
            getLocalState: () => null,
            setLocalState() {},
            setLocalStateField() {},
            on() {},
            off() {},
          },
        });

        const makeYDoc = (clientID, initialDoc, sentList) => {
          const ydoc = new Y.Doc();
          ydoc.clientID = clientID;
          if (initialDoc) {
            const seed = prosemirrorJSONToYDoc(getDocumentSchema(), initialDoc, 'default');
            Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed), 'peer');
            seed.destroy();
          }
          ydoc.on('update', (update, origin) => {
            if (origin !== 'peer') sentList.push(update.length);
          });
          return ydoc;
        };

        const applyPeer = (ydoc, nextDoc) => {
          const peer = new Y.Doc();
          peer.clientID = ydoc.clientID + 100;
          Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
          const updates = [];
          peer.on('update', (update) => updates.push(update));
          const schema = getDocumentSchema();
          const fragment = peer.getXmlFragment('default');
          peer.transact(() => {
            updateYFragment(peer, fragment, schema.nodeFromJSON(nextDoc), { mapping: new Map(), isOMark: new Map() });
          });
          for (const update of updates) Y.applyUpdate(ydoc, update, 'peer');
          peer.destroy();
        };

        let setStateExternal = null;
        function Harness({ initial }) {
          const [state, setState] = useState(initial);
          setStateExternal = setState;
          return (
            <div style={{ padding: '0 20px', maxWidth: 600, margin: '0 auto' }}>
              {state.tallParagraphs && <style>{'.ProseMirror p { min-height: 260px; }'}</style>}
              {state.mode === 'live' && (
                <DocumentEditor
                  documentId="doc-1"
                  provider={state.provider}
                  ydoc={state.ydoc}
                  user={user}
                  names={names}
                  editable={state.editable}
                  onNotice={(msg) => window.notices.push(msg)}
                  onEditor={(editor) => { window.editor = editor; }}
                />
              )}
              {state.mode === 'read-only' && <DocumentReadOnly content={state.content} />}
              {state.mode === 'two' && (
                <div>
                  <div data-editor-slot="first">
                    <DocumentEditor
                      documentId="doc-1"
                      provider={state.firstProvider}
                      ydoc={state.firstYDoc}
                      user={user}
                      names={names}
                      editable={state.editable}
                      onNotice={(msg) => window.notices.push(msg)}
                      onEditor={(editor) => { window.firstEditor = editor; }}
                    />
                  </div>
                  <div data-editor-slot="second">
                    <DocumentEditor
                      documentId="doc-2"
                      provider={state.secondProvider}
                      ydoc={state.secondYDoc}
                      user={user}
                      names={names}
                      editable={state.editable}
                      onNotice={(msg) => window.notices.push(msg)}
                      onEditor={(editor) => { window.secondEditor = editor; }}
                    />
                  </div>
                </div>
              )}
            </div>
          );
        }

        window.notices = [];
        window.sentUpdates = [];

        window.mountLive = ({ initialDoc, lateDoc, editable = true, tallParagraphs = false }) => {
          window.editor = null;
          window.sentUpdates = [];
          const ydoc = makeYDoc(11, initialDoc, window.sentUpdates);
          window.ydoc = ydoc;
          const provider = makeProvider(ydoc);
          root.render(<Harness key={Math.random()} initial={{ mode: 'live', ydoc, provider, editable, tallParagraphs }} />);
          window.deliverLate = () => {
            if (!lateDoc) return;
            const seed = prosemirrorJSONToYDoc(getDocumentSchema(), lateDoc, 'default');
            Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed), 'peer');
            seed.destroy();
          };
        };

        window.mountReadOnly = ({ content, tallParagraphs = false }) => {
          window.editor = null;
          root.render(<Harness key={Math.random()} initial={{ mode: 'read-only', content, tallParagraphs }} />);
        };

        window.setReadOnlyContent = (content) => {
          setStateExternal?.((prev) => ({ ...prev, content }));
        };

        window.mountTwoEditors = ({ firstDoc, secondDoc, editable = true, tallParagraphs = false }) => {
          window.firstEditor = null;
          window.secondEditor = null;
          window.firstSentUpdates = [];
          window.secondSentUpdates = [];
          const firstYDoc = makeYDoc(21, firstDoc, window.firstSentUpdates);
          const secondYDoc = makeYDoc(31, secondDoc, window.secondSentUpdates);
          window.firstYDoc = firstYDoc;
          window.secondYDoc = secondYDoc;
          root.render(
            <Harness
              key={Math.random()}
              initial={{
                mode: 'two',
                firstYDoc,
                firstProvider: makeProvider(firstYDoc),
                secondYDoc,
                secondProvider: makeProvider(secondYDoc),
                editable,
                tallParagraphs,
              }}
            />,
          );
        };

        window.setEditable = (editable) => {
          setStateExternal?.((prev) => ({ ...prev, editable }));
        };

        window.readYDocJson = () => yDocToProsemirrorJSON(window.ydoc, 'default');
        window.applyPeerDoc = (nextDoc) => applyPeer(window.ydoc, nextDoc);
        window.applyPeerFirst = (nextDoc) => applyPeer(window.firstYDoc, nextDoc);
      `,
    },
    entryNames: 'entry',
    chunkNames: 'chunk-[name]-[hash]',
    bundle: true,
    write: false,
    splitting: true,
    outdir: path.join(web, 'out'),
    absWorkingDir: web,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    logLevel: 'silent',
    loader: { '.css': 'empty' },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN),
      'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN),
    },
    alias: {
      '@': path.join(web, 'src'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(link|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({
          contents: args.path === 'next/link'
            ? "import { createElement } from 'react'; export default function Link({ children, prefetch, ...rest }) { return createElement('a', rest, children); }"
            : 'export default function dynamic() { return () => null; }',
          loader: 'js',
          resolveDir: web,
        }));
      },
    }],
  });

  for (const file of result.outputFiles) {
    files.set(path.basename(file.path), file.text);
  }

  css = await appStyles(['src/components/documents', 'src/components/editor', 'src/lib/editor']);
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(async () => { await browser?.close(); });

async function openPage(
  t: any,
  opts: {
    theme?: 'light' | 'dark';
    viewport?: { width: number; height: number };
    hasTouch?: boolean;
    hash?: string;
  } = {},
) {
  const {
    theme = 'light',
    viewport = { width: 1280, height: 800 },
    hasTouch = false,
    hash = '',
  } = opts;
  const context = await browser.newContext({ viewport, hasTouch, reducedMotion: 'reduce' });
  t.after(() => context.close());

  await context.addInitScript('globalThis.__name = (value) => value; globalThis.process = { env: { NODE_ENV: "test" } };');
  await context.addInitScript(() => {
    const w = window as any;
    w.scrollCalls = [];
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (arg?: boolean | ScrollIntoViewOptions) {
      if (this instanceof HTMLElement && this.closest('.ProseMirror') && !this.closest('[data-toc-nav]')) {
        w.scrollCalls.push({
          tag: this.tagName,
          id: this.getAttribute('data-id'),
          text: this.textContent,
          slot: this.closest('[data-editor-slot]')?.getAttribute('data-editor-slot') ?? null,
          arg: arg ?? null,
        });
      }
      return origScrollIntoView.call(this, arg);
    };
  });

  const page = await context.newPage();
  page.setDefaultTimeout(BOUND_MS);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));

  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/d/doc-1') {
      const html = appHtml({ theme, css }).replace('</body>', '<script type="module" src="/entry.js"></script></body>');
      return route.fulfill({ contentType: 'text/html', body: html });
    }
    const body = files.get(path.basename(url.pathname));
    if (!body) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: 'text/javascript', body }).catch(() => {});
  });

  await withTimeout(page.goto(`${ORIGIN}/d/doc-1${hash}`), BOUND_MS, 'goto harness page');
  await withTimeout(page.waitForFunction(() => typeof (window as any).mountLive === 'function'), BOUND_MS, 'harness ready');
  return { page, errors };
}

const HANDBOOK_DOC = {
  type: 'doc',
  content: [
    { type: 'tableOfContents', attrs: { id: 'toc-handbook' } },
    { type: 'heading', attrs: { id: 'h-purpose', level: 2 }, content: [{ type: 'text', text: 'Purpose' }] },
    { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'Why this handbook exists.' }] },
    { type: 'heading', attrs: { id: 'h-works', level: 2 }, content: [{ type: 'text', text: 'How it works' }] },
    { type: 'paragraph', attrs: { id: 'p-2' }, content: [{ type: 'text', text: 'How the workflow runs.' }] },
    { type: 'heading', attrs: { id: 'h-ask', level: 2 }, content: [{ type: 'text', text: 'Who to ask' }] },
    { type: 'paragraph', attrs: { id: 'p-3' }, content: [{ type: 'text', text: 'Reach out to the team.' }] },
    { type: 'heading', attrs: { id: 'h-related', level: 2 }, content: [{ type: 'text', text: 'Related pages' }] },
    {
      type: 'details',
      attrs: { id: 't-closed', open: false },
      content: [
        { type: 'detailsSummary', content: [{ type: 'text', text: 'Archived notes' }] },
        {
          type: 'detailsContent',
          content: [{ type: 'heading', attrs: { id: 'h-hidden', level: 2 }, content: [{ type: 'text', text: 'Hidden section' }] }],
        },
      ],
    },
  ],
};

test('handbook marker renders 4 H2 links in live and stored read-only modes with zero Yjs writes and zero URL hash changes', async (t) => {
  const { page, errors } = await openPage(t, { hash: '#keep-token' });
  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ lateDoc: doc, editable: true }), HANDBOOK_DOC);
  await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, 'editor mounted');
  await evalBounded(page, () => (window as any).deliverLate());

  const nav = page.locator('[data-table-of-contents][data-id="toc-handbook"] [data-toc-nav]');
  await withTimeout(nav.waitFor(), BOUND_MS, 'handbook TOC nav');
  await nextFrames(page);

  assert.equal(await nav.getAttribute('aria-label'), 'Contents');
  const buttons = nav.locator('button');
  assert.deepEqual(await buttons.allInnerTexts(), ['Purpose', 'How it works', 'Who to ask', 'Related pages']);

  const metrics = await evalBounded(page, () => {
    const el = document.querySelector<HTMLElement>('[data-toc-nav]')!;
    const ol = el.querySelector<HTMLElement>('ol')!;
    const btn = el.querySelector<HTMLElement>('button')!;
    const navStyle = getComputedStyle(el);
    const olStyle = getComputedStyle(ol);
    const btnStyle = getComputedStyle(btn);
    return {
      marginTop: navStyle.marginTop,
      marginBottom: navStyle.marginBottom,
      paddingTop: navStyle.paddingTop,
      borderTopWidth: navStyle.borderTopWidth,
      olListStyle: olStyle.listStyleType,
      olPaddingLeft: olStyle.paddingLeft,
      btnPaddingLeft: btnStyle.paddingLeft,
      btnFontSize: btnStyle.fontSize,
      btnHeight: btn.getBoundingClientRect().height,
    };
  });
  assert.equal(metrics.marginTop, '14px');
  assert.equal(metrics.marginBottom, '14px');
  assert.equal(metrics.paddingTop, '12px');
  assert.equal(metrics.borderTopWidth, '1px');
  assert.equal(metrics.olListStyle, 'none');
  assert.equal(metrics.olPaddingLeft, '0px');
  assert.equal(metrics.btnPaddingLeft, '16px');
  assert.equal(metrics.btnFontSize, '14px');
  assert.ok(metrics.btnHeight >= 31.5, `desktop TOC row should be >=32px: ${metrics.btnHeight}`);

  const beforeJson = await evalBounded(page, () => (window as any).readYDocJson());
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0, 'opening handbook sends zero Yjs writes');

  // Clicking a TOC item scrolls without editing the document or mutating location.hash.
  await buttons.nth(2).click();
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0, 'jumping sends zero Yjs writes');
  assert.equal(await evalBounded(page, () => window.location.hash), '#keep-token');
  assert.deepEqual(await evalBounded(page, () => (window as any).readYDocJson()), beforeJson);

  // Stored read-only copy in dark mode renders the same 4 links and updates on silent fill.
  const ro = await openPage(t, { theme: 'dark', hash: '#ro-token' });
  await evalBounded(ro.page, (content: unknown) => (window as any).mountReadOnly({ content }), HANDBOOK_DOC);
  const roNav = ro.page.locator('[data-table-of-contents][data-id="toc-handbook"] [data-toc-nav]');
  await withTimeout(roNav.locator('button').first().waitFor(), BOUND_MS, 'read-only TOC buttons');
  assert.deepEqual(await roNav.locator('button').allInnerTexts(), ['Purpose', 'How it works', 'Who to ask', 'Related pages']);
  assert.equal(await ro.page.locator('.ProseMirror > *').count(), HANDBOOK_DOC.content.length, 'no trailing block appended');

  await evalBounded(ro.page, () => (window as any).setReadOnlyContent({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-handbook' } },
      { type: 'heading', attrs: { id: 'h-next', level: 1 }, content: [{ type: 'text', text: 'Updated chapter' }] },
    ],
  }));
  await withTimeout(roNav.locator('button', { hasText: 'Updated chapter' }).waitFor(), BOUND_MS, 'silent refill updates TOC');
  assert.deepEqual(await roNav.locator('button').allInnerTexts(), ['Updated chapter']);
  assert.equal(await evalBounded(ro.page, () => window.location.hash), '#ro-token');
  assert.deepEqual(errors, []);
  assert.deepEqual(ro.errors, []);
});

test('insert /toc via keyboard and undo once on desktop, and via touch on phone width', async (t) => {
  const { page, errors } = await openPage(t);
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { id: 'p-start' } },
        { type: 'heading', attrs: { id: 'h-1', level: 1 }, content: [{ type: 'text', text: 'Intro' }] },
        { type: 'heading', attrs: { id: 'h-2', level: 2 }, content: [{ type: 'text', text: 'Next steps' }] },
        { type: 'heading', attrs: { id: 'h-3', level: 3 }, content: [{ type: 'text', text: 'Deep dive' }] },
      ],
    },
    editable: true,
  }));
  await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, 'editor mounted');

  await page.locator('.ProseMirror > p').first().click();
  await page.keyboard.type('/toc');
  const menuItem = page.locator('.deft-menu-surface').getByRole('button', { name: /Table of contents/ });
  await withTimeout(menuItem.waitFor(), BOUND_MS, 'slash menu toc option');
  assert.match(await menuItem.innerText(), /Jump to a heading/);
  await page.keyboard.press('Enter');

  const nav = page.locator('[data-toc-nav]');
  await withTimeout(nav.waitFor(), BOUND_MS, 'inserted TOC nav');
  assert.deepEqual(await nav.locator('button').allInnerTexts(), ['Intro', 'Next steps', 'Deep dive']);
  const indents = await evalBounded(page, () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-toc-nav] button')).map((el) => getComputedStyle(el).paddingLeft),
  );
  assert.deepEqual(indents, ['0px', '16px', '32px']);

  // Single undo removes the inserted table of contents marker.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await withTimeout(nav.waitFor({ state: 'detached' }), BOUND_MS, 'TOC removed on single undo');
  assert.equal(
    await evalBounded(page, () => (window as any).readYDocJson().content.some((n: any) => n.type === 'tableOfContents')),
    false,
  );
  assert.deepEqual(errors, []);

  // Phone 390x844: touch insertion, >=44px rows, clean wrapping under first letter, tap jump centers heading.
  const phone = await openPage(t, { viewport: { width: 390, height: 844 }, hasTouch: true });
  await evalBounded(phone.page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'paragraph', attrs: { id: 'p-start' } },
        {
          type: 'heading',
          attrs: { id: 'h-long', level: 2 },
          content: [{ type: 'text', text: 'A long handbook heading that wraps cleanly under its first letter on phone width' }],
        },
        { type: 'paragraph', attrs: { id: 'p-gap-1' }, content: [{ type: 'text', text: 'Spacer one' }] },
        { type: 'paragraph', attrs: { id: 'p-gap-2' }, content: [{ type: 'text', text: 'Spacer two' }] },
        { type: 'paragraph', attrs: { id: 'p-gap-3' }, content: [{ type: 'text', text: 'Spacer three' }] },
        { type: 'heading', attrs: { id: 'h-ask', level: 2 }, content: [{ type: 'text', text: 'Who to ask' }] },
        { type: 'paragraph', attrs: { id: 'p-gap-4' }, content: [{ type: 'text', text: 'Spacer four' }] },
      ],
    },
    editable: true,
    tallParagraphs: true,
  }));
  await withTimeout(phone.page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, 'phone editor mounted');

  await phone.page.locator('.ProseMirror > p').first().tap();
  await phone.page.keyboard.type('/toc');
  const phoneMenu = phone.page.locator('.deft-menu-surface');
  const phoneItem = phoneMenu.getByRole('button', { name: /Table of contents/ });
  await withTimeout(phoneItem.waitFor(), BOUND_MS, 'phone slash menu');
  const popupBox = await phoneMenu.boundingBox();
  assert.ok(popupBox && popupBox.width >= 279, `popup should be >=280px wide: ${JSON.stringify(popupBox)}`);
  await phoneItem.tap();

  const phoneNav = phone.page.locator('[data-toc-nav]');
  await withTimeout(phoneNav.locator('button').first().waitFor(), BOUND_MS, 'phone TOC nav');

  const phoneLayout = await evalBounded(phone.page, () => {
    const btns = Array.from(document.querySelectorAll<HTMLElement>('[data-toc-nav] button'));
    const longSpan = btns[0]!.querySelector('span')!;
    const range = document.createRange();
    range.selectNodeContents(longSpan.firstChild!);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0);
    return {
      heights: btns.map((b) => b.getBoundingClientRect().height),
      lineCount: rects.length,
      leftSpread: rects.length > 1 ? Math.max(...rects.map((r) => r.left)) - Math.min(...rects.map((r) => r.left)) : 0,
      pageOverflows: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  assert.ok(phoneLayout.heights.every((h: number) => h >= 43.5), `phone rows >=44px: ${JSON.stringify(phoneLayout.heights)}`);
  assert.ok(phoneLayout.lineCount >= 2, 'long title wraps across lines');
  assert.ok(phoneLayout.leftSpread <= 1.5, `wrapped lines align under first letter: ${phoneLayout.leftSpread}`);
  assert.equal(phoneLayout.pageOverflows, false, 'phone layout has zero horizontal overflow');

  await evalBounded(phone.page, () => { (window as any).scrollCalls = []; });
  await phoneNav.getByRole('button', { name: 'Who to ask' }).tap();
  await nextFrames(phone.page);
  const lastScroll = await evalBounded(phone.page, () => (window as any).scrollCalls.at(-1));
  assert.equal(lastScroll?.id, 'h-ask');
  assert.deepEqual(lastScroll?.arg, { behavior: 'auto', block: 'center' });
  assert.deepEqual(phone.errors, []);
});

test('remote rename, reorder, and remove refresh the TOC with zero local write-back', async (t) => {
  const { page, errors } = await openPage(t);
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-remote' } },
        { type: 'heading', attrs: { id: 'h-a', level: 2 }, content: [{ type: 'text', text: 'Alpha' }] },
        { type: 'heading', attrs: { id: 'h-b', level: 2 }, content: [{ type: 'text', text: 'Beta' }] },
        { type: 'heading', attrs: { id: 'h-c', level: 2 }, content: [{ type: 'text', text: 'Gamma' }] },
      ],
    },
    editable: true,
  }));

  const nav = page.locator('[data-toc-nav]');
  await withTimeout(nav.locator('button', { hasText: 'Gamma' }).waitFor(), BOUND_MS, 'initial headings');
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);

  // Remote rename.
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-remote' } },
      { type: 'heading', attrs: { id: 'h-a', level: 2 }, content: [{ type: 'text', text: 'Alpha' }] },
      { type: 'heading', attrs: { id: 'h-b', level: 2 }, content: [{ type: 'text', text: 'Beta renamed' }] },
      { type: 'heading', attrs: { id: 'h-c', level: 2 }, content: [{ type: 'text', text: 'Gamma' }] },
    ],
  }));
  await withTimeout(nav.locator('button', { hasText: 'Beta renamed' }).waitFor(), BOUND_MS, 'renamed heading');
  assert.deepEqual(await nav.locator('button').allInnerTexts(), ['Alpha', 'Beta renamed', 'Gamma']);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);

  // Remote reorder.
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-remote' } },
      { type: 'heading', attrs: { id: 'h-c', level: 2 }, content: [{ type: 'text', text: 'Gamma' }] },
      { type: 'heading', attrs: { id: 'h-a', level: 2 }, content: [{ type: 'text', text: 'Alpha' }] },
      { type: 'heading', attrs: { id: 'h-b', level: 2 }, content: [{ type: 'text', text: 'Beta renamed' }] },
    ],
  }));
  await withTimeout(
    page.waitForFunction(() => document.querySelector('[data-toc-nav] button')?.textContent === 'Gamma'),
    BOUND_MS,
    'reordered headings',
  );
  assert.deepEqual(await nav.locator('button').allInnerTexts(), ['Gamma', 'Alpha', 'Beta renamed']);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);

  // Remote removal of all headings.
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-remote' } },
      { type: 'paragraph', attrs: { id: 'p-only' }, content: [{ type: 'text', text: 'No headings left' }] },
    ],
  }));
  await withTimeout(nav.getByText('Add a heading to start your contents.').waitFor(), BOUND_MS, 'empty TOC after removal');
  assert.equal(await nav.locator('button').count(), 0);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.deepEqual(errors, []);
});

test('two markers in one editor stay in sync while remaining isolated from a second editor', async (t) => {
  const { page, errors } = await openPage(t);
  await evalBounded(page, () => (window as any).mountTwoEditors({
    firstDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-a' } },
        { type: 'heading', attrs: { id: 'h-shared-1', level: 2 }, content: [{ type: 'text', text: 'Shared title' }] },
        { type: 'tableOfContents', attrs: { id: 'toc-b' } },
        { type: 'heading', attrs: { id: 'h-only-1', level: 2 }, content: [{ type: 'text', text: 'Only in first' }] },
      ],
    },
    secondDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-second' } },
        { type: 'heading', attrs: { id: 'h-shared-2', level: 2 }, content: [{ type: 'text', text: 'Shared title' }] },
        { type: 'heading', attrs: { id: 'h-only-2', level: 2 }, content: [{ type: 'text', text: 'Only in second' }] },
      ],
    },
  }));

  const tocA = page.locator('[data-editor-slot="first"] [data-id="toc-a"] [data-toc-nav]');
  const tocB = page.locator('[data-editor-slot="first"] [data-id="toc-b"] [data-toc-nav]');
  const tocSecond = page.locator('[data-editor-slot="second"] [data-id="toc-second"] [data-toc-nav]');
  await withTimeout(tocA.locator('button').first().waitFor(), BOUND_MS, 'first editor toc-a');
  await withTimeout(tocB.locator('button').first().waitFor(), BOUND_MS, 'first editor toc-b');
  await withTimeout(tocSecond.locator('button').first().waitFor(), BOUND_MS, 'second editor toc');

  assert.deepEqual(await tocA.locator('button').allInnerTexts(), ['Shared title', 'Only in first']);
  assert.deepEqual(await tocB.locator('button').allInnerTexts(), ['Shared title', 'Only in first']);
  assert.deepEqual(await tocSecond.locator('button').allInnerTexts(), ['Shared title', 'Only in second']);

  // Clicking Shared title in editor 1 targets only editor 1's heading, never editor 2's.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await tocB.getByRole('button', { name: 'Shared title' }).click();
  assert.deepEqual(await evalBounded(page, () => (window as any).scrollCalls.map((c: any) => [c.slot, c.id])), [['first', 'h-shared-1']]);

  // Clicking Shared title in editor 2 targets only editor 2's heading.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await tocSecond.getByRole('button', { name: 'Shared title' }).click();
  assert.deepEqual(await evalBounded(page, () => (window as any).scrollCalls.map((c: any) => [c.slot, c.id])), [['second', 'h-shared-2']]);

  // Peer update in editor 1 updates both toc-a and toc-b without touching editor 2.
  await evalBounded(page, () => (window as any).applyPeerFirst({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-a' } },
      { type: 'heading', attrs: { id: 'h-shared-1', level: 2 }, content: [{ type: 'text', text: 'Updated first' }] },
      { type: 'tableOfContents', attrs: { id: 'toc-b' } },
    ],
  }));
  await withTimeout(tocA.locator('button', { hasText: 'Updated first' }).waitFor(), BOUND_MS, 'toc-a synced');
  await withTimeout(tocB.locator('button', { hasText: 'Updated first' }).waitFor(), BOUND_MS, 'toc-b synced');
  assert.deepEqual(await tocSecond.locator('button').allInnerTexts(), ['Shared title', 'Only in second']);
  assert.equal(await evalBounded(page, () => (window as any).firstSentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).secondSentUpdates.length), 0);
  assert.deepEqual(errors, []);
});

test('duplicate headings jump by position, keyboard applies temporary tabIndex=-1 focus, and stale snapshot refreshes without jumping', async (t) => {
  const { page, errors } = await openPage(t, { hash: '#dup-token' });
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-dup' } },
        { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'Repeated' }] },
        { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'First section body' }] },
        { type: 'paragraph', attrs: { id: 'p-2' }, content: [{ type: 'text', text: 'More body copy' }] },
        { type: 'heading', attrs: { id: 'h-second', level: 2 }, content: [{ type: 'text', text: 'Repeated' }] },
        { type: 'paragraph', attrs: { id: 'p-3' }, content: [{ type: 'text', text: 'Second section body' }] },
      ],
    },
    editable: true,
    tallParagraphs: true,
  }));

  const nav = page.locator('[data-toc-nav]');
  const buttons = nav.locator('button');
  await withTimeout(buttons.nth(1).waitFor(), BOUND_MS, 'two duplicate TOC buttons');
  assert.deepEqual(await buttons.allInnerTexts(), ['Repeated', 'Repeated']);

  // Mouse click on the second duplicate jumps to h-second by position without adding tabindex.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await buttons.nth(1).click();
  const mouseJump = await evalBounded(page, () => ({
    calls: (window as any).scrollCalls,
    tabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex'),
    hash: window.location.hash,
    sent: (window as any).sentUpdates.length,
  }));
  assert.equal(mouseJump.calls.length, 1);
  assert.equal(mouseJump.calls[0].id, 'h-second');
  assert.deepEqual(mouseJump.calls[0].arg, { behavior: 'auto', block: 'center' });
  assert.equal(mouseJump.tabIndex, null);
  assert.equal(mouseJump.hash, '#dup-token');
  assert.equal(mouseJump.sent, 0);

  // Keyboard activation (Enter) sets temporary tabindex=-1, focuses h-second, and removes tabindex on blur.
  await buttons.nth(1).focus();
  await page.keyboard.press('Enter');
  const afterKey = await evalBounded(page, () => {
    const second = document.querySelector('[data-id="h-second"]');
    const first = document.querySelector('[data-id="h-first"]');
    return {
      activeId: document.activeElement?.getAttribute('data-id'),
      secondTabIndex: second?.getAttribute('tabindex'),
      firstTabIndex: first?.getAttribute('tabindex'),
      sent: (window as any).sentUpdates.length,
    };
  });
  assert.equal(afterKey.activeId, 'h-second');
  assert.equal(afterKey.secondTabIndex, '-1');
  assert.equal(afterKey.firstTabIndex, null);
  assert.equal(afterKey.sent, 0);

  // Blurring removes the temporary tabindex cleanly.
  await buttons.nth(0).focus();
  assert.equal(
    await evalBounded(page, () => document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex')),
    null,
    'temporary tabIndex is removed on blur',
  );

  // Space activation is also suppressed from ProseMirror and focuses h-first without inserting a space.
  await page.keyboard.press('Space');
  assert.equal(await evalBounded(page, () => document.activeElement?.getAttribute('data-id')), 'h-first');
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')), '-1');
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  await buttons.nth(0).focus();
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')), null);

  // Stale snapshot click: doc mutates synchronously before React commits; click refreshes list without jumping.
  const staleResult = await evalBounded(page, () => {
    (window as any).scrollCalls = [];
    const staleButton = document.querySelectorAll<HTMLButtonElement>('[data-toc-nav] button')[1]!;
    (window as any).applyPeerDoc({
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-dup' } },
        { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'Fresh title' }] },
      ],
    });
    const wasConnected = staleButton.isConnected;
    staleButton.click();
    return { wasConnected };
  });
  assert.equal(staleResult.wasConnected, true, 'stale button click fired before React commit');
  await withTimeout(nav.locator('button', { hasText: 'Fresh title' }).waitFor(), BOUND_MS, 'stale click refreshes list');
  assert.deepEqual(await nav.locator('button').allInnerTexts(), ['Fresh title']);
  assert.equal(await evalBounded(page, () => (window as any).scrollCalls.length), 0, 'stale click does not jump');
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.deepEqual(errors, []);
});

test('empty marker shows editor copy while editable and reader copy for read-only and paused readers', async (t) => {
  const emptyDoc = {
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-empty' } },
      { type: 'paragraph', attrs: { id: 'p-only' }, content: [{ type: 'text', text: 'Body without headings' }] },
    ],
  };

  const { page, errors } = await openPage(t);
  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ initialDoc: doc, editable: true }), emptyDoc);
  const nav = page.locator('[data-toc-nav]');
  await withTimeout(nav.getByText('Add a heading to start your contents.').waitFor(), BOUND_MS, 'editable empty copy');
  assert.equal(await nav.locator('button').count(), 0);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);

  // Role downgrade / paused live reader switches to reader copy with zero writes and no slash picker.
  await evalBounded(page, () => (window as any).setEditable(false));
  await withTimeout(nav.getByText('No headings yet.').waitFor(), BOUND_MS, 'paused/read-only empty copy');
  assert.equal(await nav.getByText('Add a heading to start your contents.').count(), 0);
  assert.equal(await page.locator('.ProseMirror').getAttribute('contenteditable'), 'false');
  await page.locator('.ProseMirror > p').first().click();
  await page.keyboard.type('/toc');
  await nextFrames(page);
  assert.equal(await page.locator('.deft-menu-surface').count(), 0, 'paused/read-only reader gets no slash picker');
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);

  // Stored read-only copy shows reader empty state.
  const ro = await openPage(t);
  await evalBounded(ro.page, (content: unknown) => (window as any).mountReadOnly({ content }), emptyDoc);
  await withTimeout(ro.page.locator('[data-toc-nav]').getByText('No headings yet.').waitFor(), BOUND_MS, 'stored read-only empty copy');
  assert.equal(await ro.page.locator('[data-toc-nav] button').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(ro.errors, []);
});
