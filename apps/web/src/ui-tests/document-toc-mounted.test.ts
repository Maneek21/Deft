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
const SETUP_MS = 45_000;
const BOUND_MS = 10_000;
const CLEANUP_MS = 5_000;
const UNDO_KEY = process.platform === 'darwin' ? 'Meta+z' : 'Control+z';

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

const waitFor = (locator: any, opts?: any, label = 'locator.waitFor') =>
  withTimeout(opts ? locator.waitFor(opts) : locator.waitFor(), BOUND_MS, label);
const allTexts = (locator: any, label = 'locator.allInnerTexts') =>
  withTimeout<string[]>(locator.allInnerTexts(), BOUND_MS, label);
const innerText = (locator: any, label = 'locator.innerText') =>
  withTimeout<string>(locator.innerText(), BOUND_MS, label);
const click = (locator: any, label = 'locator.click') =>
  withTimeout(locator.click(), BOUND_MS, label);
const tap = (locator: any, label = 'locator.tap') =>
  withTimeout(locator.tap(), BOUND_MS, label);
const focusEl = (locator: any, label = 'locator.focus') =>
  withTimeout(locator.focus(), BOUND_MS, label);
const countOf = (locator: any, label = 'locator.count') =>
  withTimeout<number>(locator.count(), BOUND_MS, label);
const attrOf = (locator: any, name: string, label = 'locator.getAttribute') =>
  withTimeout<string | null>(locator.getAttribute(name), BOUND_MS, label);
const boxOf = (locator: any, label = 'locator.boundingBox') =>
  withTimeout<{ x: number; y: number; width: number; height: number } | null>(locator.boundingBox(), BOUND_MS, label);
const typeText = (page: any, text: string) =>
  withTimeout(page.keyboard.type(text), BOUND_MS, 'keyboard.type');
const pressKey = (page: any, key: string) =>
  withTimeout(page.keyboard.press(key), BOUND_MS, `keyboard.press(${key})`);

let browser: any;
let css = '';
const files = new Map<string, string>();

before(async () => {
  const result = await withTimeout(build({
    stdin: {
      resolveDir: web,
      sourcefile: 'entry.tsx',
      loader: 'tsx',
      contents: `
        import { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import * as Y from 'yjs';
        import { Plugin, PluginKey } from '@tiptap/pm/state';
        import { Decoration, DecorationSet } from '@tiptap/pm/view';
        import { prosemirrorJSONToYDoc, updateYFragment, yDocToProsemirrorJSON, yUndoPluginKey } from '@tiptap/y-tiptap';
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
          window.readOnlyEditor = null;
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

        window.unmountEditor = () => {
          setStateExternal?.((prev) => ({ ...prev, mode: 'none' }));
        };

        window.undoStackLength = () => {
          if (!window.editor || window.editor.isDestroyed) return 0;
          return yUndoPluginKey.getState(window.editor.state)?.undoManager?.undoStack?.length ?? 0;
        };
        window.stopUndoCapture = () => {
          if (!window.editor || window.editor.isDestroyed) return;
          yUndoPluginKey.getState(window.editor.state)?.undoManager?.stopCapturing();
        };
        window.registerHeadingTabIndexPlugin = (blockId, tabIndex = '0') => {
          if (!window.editor || window.editor.isDestroyed) return;
          const key = new PluginKey('testHeadingTabIndex:' + blockId);
          window.editor.registerPlugin(new Plugin({
            key,
            props: {
              decorations(state) {
                const decos = [];
                state.doc.descendants((node, pos) => {
                  if (node.type.name === 'heading' && node.attrs.id === blockId) {
                    decos.push(Decoration.node(pos, pos + node.nodeSize, { tabindex: tabIndex }));
                    return false;
                  }
                  return !node.isTextblock;
                });
                return DecorationSet.create(state.doc, decos);
              },
            },
          }));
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
        b.onResolve({ filter: /(?:^@\/lib\/|[/\\]lib[/\\])document-read-only-fill(?:\.ts)?$/ }, (args: any) => {
          const realPath = path.join(web, 'src/lib/document-read-only-fill.ts');
          return { path: realPath, namespace: args.namespace === 'ro-capture' ? 'file' : 'ro-capture' };
        });
        b.onLoad({ filter: /.*/, namespace: 'ro-capture' }, () => ({
          contents: `
            import { fillReadOnlyLater as realFillReadOnlyLater } from ${JSON.stringify(path.join(web, 'src/lib/document-read-only-fill.ts'))};
            export function fillReadOnlyLater(editor, ...rest) {
              window.readOnlyEditor = editor;
              return realFillReadOnlyLater(editor, ...rest);
            }
          `,
          loader: 'js',
          resolveDir: web,
        }));
      },
    }],
  }), SETUP_MS, 'esbuild bundle');

  for (const file of (result as any).outputFiles) {
    files.set(path.basename(file.path), file.text);
  }

  css = await withTimeout(appStyles(['src/components/documents', 'src/components/editor', 'src/lib/editor']), SETUP_MS, 'build appStyles');
  browser = await withTimeout(chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  }), SETUP_MS, 'launch chromium');
});

after(async () => {
  if (browser) {
    await browser.close();
  }
});

async function openPage(
  t: any,
  opts: {
    theme?: 'light' | 'dark';
    viewport?: { width: number; height: number };
    hasTouch?: boolean;
    hash?: string;
    allowTaskViewApi?: boolean;
  } = {},
) {
  const {
    theme = 'light',
    viewport = { width: 1280, height: 800 },
    hasTouch = false,
    hash = '',
    allowTaskViewApi = false,
  } = opts;
  const context = await withTimeout<any>(browser.newContext({ viewport, hasTouch, reducedMotion: 'reduce' }), SETUP_MS, 'newContext');
  t.after(() => withTimeout(context.close(), CLEANUP_MS, 'close context').catch(() => {}));

  await withTimeout(
    context.addInitScript('globalThis.__name = (value) => value; globalThis.process = { env: { NODE_ENV: "test" } };'),
    SETUP_MS,
    'init __name script',
  );
  await withTimeout(context.addInitScript(() => {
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
  }), SETUP_MS, 'init scrollIntoView spy');

  const page = await withTimeout<any>(context.newPage(), SETUP_MS, 'newPage');
  t.after(() => withTimeout(page.close(), CLEANUP_MS, 'close page').catch(() => {}));
  page.setDefaultTimeout(BOUND_MS);
  const errors: string[] = [];
  const outgoingRequests: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));

  await withTimeout(page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) {
      outgoingRequests.push(route.request().url());
      return withTimeout(route.abort(), CLEANUP_MS, 'route.abort').catch(() => {});
    }
    if (url.pathname === '/d/doc-1') {
      const html = appHtml({ theme, css }).replace('</body>', '<script type="module" src="/entry.js"></script></body>');
      return withTimeout(route.fulfill({ contentType: 'text/html', body: html }), CLEANUP_MS, 'route.fulfill html').catch(() => {});
    }
    if (allowTaskViewApi && url.pathname === '/api/task-views/rows') {
      return withTimeout(
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rows: [] }) }),
        CLEANUP_MS,
        'route.fulfill task-view rows',
      ).catch(() => {});
    }
    if (allowTaskViewApi && url.pathname === '/api/members') {
      return withTimeout(
        route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
        CLEANUP_MS,
        'route.fulfill members',
      ).catch(() => {});
    }
    const body = files.get(path.basename(url.pathname));
    if (!body) {
      outgoingRequests.push(url.pathname);
      return withTimeout(route.fulfill({ status: 404, body: '' }), CLEANUP_MS, 'route.fulfill 404').catch(() => {});
    }
    return withTimeout(route.fulfill({ contentType: 'text/javascript', body }), CLEANUP_MS, 'route.fulfill script').catch(() => {});
  }), SETUP_MS, 'install route handler');

  await withTimeout(page.goto(`${ORIGIN}/d/doc-1${hash}`), BOUND_MS, 'goto harness page');
  await withTimeout(page.waitForFunction(() => typeof (window as any).mountLive === 'function'), BOUND_MS, 'harness ready');
  return { page, errors, outgoingRequests };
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

test('handbook marker renders 4 H2 links across desktop/728/767 and dark read-only with zero writes, history, network, or hash changes', async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t, { hash: '#keep-token' });
  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ lateDoc: doc, editable: true }), HANDBOOK_DOC);
  await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, 'editor mounted');
  await evalBounded(page, () => (window as any).deliverLate());

  const nav = page.locator('[data-table-of-contents][data-id="toc-handbook"] [data-toc-nav]');
  await waitFor(nav, undefined, 'handbook TOC nav');
  await nextFrames(page);

  assert.equal(await attrOf(nav, 'aria-label'), 'Contents');
  const buttons = nav.locator('button');
  assert.deepEqual(await allTexts(buttons), ['Purpose', 'How it works', 'Who to ask', 'Related pages']);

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
      borderTopColor: navStyle.borderTopColor,
      borderRadius: navStyle.borderRadius,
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
  assert.equal(metrics.borderTopColor, 'rgb(230, 224, 214)');
  assert.equal(metrics.borderRadius, '8px');
  assert.equal(metrics.olListStyle, 'none');
  assert.equal(metrics.olPaddingLeft, '0px');
  assert.equal(metrics.btnPaddingLeft, '16px');
  assert.equal(metrics.btnFontSize, '14px');
  assert.ok(metrics.btnHeight >= 31.5 && metrics.btnHeight <= 36, `desktop TOC row should be ~32px: ${metrics.btnHeight}`);

  const beforeJson = await evalBounded(page, () => (window as any).readYDocJson());
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0, 'opening handbook sends zero Yjs writes');
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0, 'opening handbook writes zero undo entries');

  // Clicking a TOC item scrolls without editing the document, adding history, or mutating location.hash.
  await click(buttons.nth(2), 'click Who to ask');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0, 'jumping sends zero Yjs writes');
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0, 'jumping writes zero undo entries');
  assert.equal(await evalBounded(page, () => window.location.hash), '#keep-token');
  assert.deepEqual(await evalBounded(page, () => (window as any).readYDocJson()), beforeJson);
  assert.deepEqual(outgoingRequests, []);

  // Breakpoint boundary checks at 728px and 767px stay at desktop row height with zero overflow.
  for (const width of [728, 767]) {
    const bp = await openPage(t, { viewport: { width, height: 800 } });
    await evalBounded(bp.page, (doc: unknown) => (window as any).mountLive({ initialDoc: doc, editable: true }), HANDBOOK_DOC);
    await waitFor(bp.page.locator('[data-toc-nav] button').first(), undefined, `${width}px TOC button`);
    const bpMetrics = await evalBounded(bp.page, () => {
      const btn = document.querySelector<HTMLElement>('[data-toc-nav] button')!;
      return {
        height: btn.getBoundingClientRect().height,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    assert.ok(bpMetrics.height >= 31.5 && bpMetrics.height <= 36, `${width}px row stays desktop height: ${bpMetrics.height}`);
    assert.equal(bpMetrics.overflow, false, `${width}px has zero horizontal overflow`);
    assert.deepEqual(bp.errors, []);
  }

  // Stored read-only copy in dark mode uses dark --ghost-border, renders 4 links, and updates on silent fill.
  const ro = await openPage(t, { theme: 'dark', hash: '#ro-token' });
  await evalBounded(ro.page, (content: unknown) => (window as any).mountReadOnly({ content }), HANDBOOK_DOC);
  const roNav = ro.page.locator('[data-table-of-contents][data-id="toc-handbook"] [data-toc-nav]');
  await waitFor(roNav.locator('button').first(), undefined, 'read-only TOC buttons');
  assert.deepEqual(await allTexts(roNav.locator('button')), ['Purpose', 'How it works', 'Who to ask', 'Related pages']);
  assert.equal(await countOf(ro.page.locator('.ProseMirror > *')), HANDBOOK_DOC.content.length, 'no trailing block appended');
  assert.equal(
    await evalBounded(ro.page, () => getComputedStyle(document.querySelector('[data-toc-nav]')!).borderTopColor),
    'rgb(42, 39, 35)',
  );

  await evalBounded(ro.page, () => (window as any).setReadOnlyContent({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-handbook' } },
      { type: 'heading', attrs: { id: 'h-next', level: 1 }, content: [{ type: 'text', text: 'Updated chapter' }] },
    ],
  }));
  await waitFor(roNav.locator('button', { hasText: 'Updated chapter' }), undefined, 'silent refill updates TOC');
  assert.deepEqual(await allTexts(roNav.locator('button')), ['Updated chapter']);
  assert.equal(await evalBounded(ro.page, () => window.location.hash), '#ro-token');
  assert.deepEqual(ro.outgoingRequests, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(ro.errors, []);
});

test('insert /toc via keyboard and undo once, select and delete TOC via Contents title, and touch insert on phone width', async (t) => {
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

  await click(page.locator('.ProseMirror > p').first(), 'focus first paragraph');
  await typeText(page, '/toc');
  const menuItem = page.locator('.deft-menu-surface').getByRole('button', { name: /Table of contents/ });
  await waitFor(menuItem, undefined, 'slash menu toc option');
  assert.match(await innerText(menuItem), /Jump to a heading/);
  await pressKey(page, 'Enter');

  const nav = page.locator('[data-toc-nav]');
  await waitFor(nav, undefined, 'inserted TOC nav');
  assert.deepEqual(await allTexts(nav.locator('button')), ['Intro', 'Next steps', 'Deep dive']);
  const indents = await evalBounded(page, () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-toc-nav] button')).map((el) => getComputedStyle(el).paddingLeft),
  );
  assert.deepEqual(indents, ['0px', '16px', '32px']);

  // Single undo removes the inserted table of contents marker.
  await pressKey(page, UNDO_KEY);
  await waitFor(nav, { state: 'detached' }, 'TOC removed on single undo');
  assert.equal(
    await evalBounded(page, () => (window as any).readYDocJson().content.some((n: any) => n.type === 'tableOfContents')),
    false,
  );

  // Re-insert TOC, end capture group so delete is its own undo entry, select via "Contents" title, delete, and undo once.
  await evalBounded(page, () => {
    const ed = (window as any).editor;
    ed.commands.focus('start');
    ed.commands.insertContentAt(0, { type: 'tableOfContents' });
    (window as any).stopUndoCapture();
  });
  await waitFor(nav, undefined, 're-inserted TOC nav');
  await click(nav.getByText('Contents', { exact: true }), 'click Contents title to select block');
  assert.equal(
    await evalBounded(page, () => (window as any).editor.state.selection.node?.type.name ?? null),
    'tableOfContents',
    'clicking Contents title selects the TOC atom block',
  );
  await pressKey(page, 'Backspace');
  await waitFor(nav, { state: 'detached' }, 'TOC deleted via Backspace');
  assert.equal(
    await evalBounded(page, () => (window as any).readYDocJson().content.some((n: any) => n.type === 'tableOfContents')),
    false,
  );
  await pressKey(page, UNDO_KEY);
  await waitFor(nav, undefined, 'TOC restored on single undo after delete');
  assert.deepEqual(await allTexts(nav.locator('button')), ['Intro', 'Next steps', 'Deep dive']);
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

  await tap(phone.page.locator('.ProseMirror > p').first(), 'tap first paragraph');
  await typeText(phone.page, '/toc');
  const phoneMenu = phone.page.locator('.deft-menu-surface');
  const phoneItem = phoneMenu.getByRole('button', { name: /Table of contents/ });
  await waitFor(phoneItem, undefined, 'phone slash menu');
  const popupBox = await boxOf(phoneMenu, 'phone popup box');
  assert.ok(popupBox && popupBox.width >= 279, `popup should be >=280px wide: ${JSON.stringify(popupBox)}`);
  await tap(phoneItem, 'tap slash menu toc item');

  const phoneNav = phone.page.locator('[data-toc-nav]');
  await waitFor(phoneNav.locator('button').first(), undefined, 'phone TOC nav');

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
  await tap(phoneNav.getByRole('button', { name: 'Who to ask' }), 'tap Who to ask');
  await nextFrames(phone.page);
  const lastScroll = await evalBounded(phone.page, () => (window as any).scrollCalls.at(-1));
  assert.equal(lastScroll?.id, 'h-ask');
  assert.deepEqual(lastScroll?.arg, { behavior: 'auto', block: 'center' });
  assert.deepEqual(phone.errors, []);
});

test('remote rename, reorder, and remove refresh the TOC with zero local write-back, history, or network calls', async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t);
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
  await waitFor(nav.locator('button', { hasText: 'Gamma' }), undefined, 'initial headings');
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
  await waitFor(nav.locator('button', { hasText: 'Beta renamed' }), undefined, 'renamed heading');
  assert.deepEqual(await allTexts(nav.locator('button')), ['Alpha', 'Beta renamed', 'Gamma']);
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
  assert.deepEqual(await allTexts(nav.locator('button')), ['Gamma', 'Alpha', 'Beta renamed']);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);

  // Remote removal of all headings.
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-remote' } },
      { type: 'paragraph', attrs: { id: 'p-only' }, content: [{ type: 'text', text: 'No headings left' }] },
    ],
  }));
  await waitFor(nav.getByText('Add a heading to start your contents.'), undefined, 'empty TOC after removal');
  assert.equal(await countOf(nav.locator('button')), 0);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0);
  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
});

test('two markers in one editor stay in sync and coordinate keyboard focus while remaining isolated from a second editor', async (t) => {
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
  await waitFor(tocA.locator('button').first(), undefined, 'first editor toc-a');
  await waitFor(tocB.locator('button').first(), undefined, 'first editor toc-b');
  await waitFor(tocSecond.locator('button').first(), undefined, 'second editor toc');

  assert.deepEqual(await allTexts(tocA.locator('button')), ['Shared title', 'Only in first']);
  assert.deepEqual(await allTexts(tocB.locator('button')), ['Shared title', 'Only in first']);
  assert.deepEqual(await allTexts(tocSecond.locator('button')), ['Shared title', 'Only in second']);

  // Clicking Shared title in editor 1 targets only editor 1's heading, never editor 2's.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await click(tocB.getByRole('button', { name: 'Shared title' }), 'click toc-b Shared title');
  assert.deepEqual(await evalBounded(page, () => (window as any).scrollCalls.map((c: any) => [c.slot, c.id])), [['first', 'h-shared-1']]);

  // Clicking Shared title in editor 2 targets only editor 2's heading.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await click(tocSecond.getByRole('button', { name: 'Shared title' }), 'click toc-second Shared title');
  assert.deepEqual(await evalBounded(page, () => (window as any).scrollCalls.map((c: any) => [c.slot, c.id])), [['second', 'h-shared-2']]);

  // Keyboard jumps across toc-a and toc-b clean up prior temporary tabindex cleanly without touching editor 2.
  await focusEl(tocA.getByRole('button', { name: 'Shared title' }), 'focus toc-a button');
  await pressKey(page, 'Enter');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => document.activeElement?.getAttribute('data-id')), 'h-shared-1');
  await focusEl(tocB.getByRole('button', { name: 'Only in first' }), 'focus toc-b button');
  await pressKey(page, 'Enter');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => document.activeElement?.getAttribute('data-id')), 'h-only-1');
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-shared-1"]')?.getAttribute('tabindex')), null);
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-shared-2"]')?.getAttribute('tabindex')), null);

  // Peer update in editor 1 updates both toc-a and toc-b without touching editor 2.
  await evalBounded(page, () => (window as any).applyPeerFirst({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-a' } },
      { type: 'heading', attrs: { id: 'h-shared-1', level: 2 }, content: [{ type: 'text', text: 'Updated first' }] },
      { type: 'tableOfContents', attrs: { id: 'toc-b' } },
    ],
  }));
  await waitFor(tocA.locator('button', { hasText: 'Updated first' }), undefined, 'toc-a synced');
  await waitFor(tocB.locator('button', { hasText: 'Updated first' }), undefined, 'toc-b synced');
  assert.deepEqual(await allTexts(tocSecond.locator('button')), ['Shared title', 'Only in second']);
  assert.equal(await evalBounded(page, () => (window as any).firstSentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).secondSentUpdates.length), 0);
  assert.deepEqual(errors, []);
});

test('duplicate headings jump by position, ProseMirror-safe keyboard focus persists across 2 frames and restores pre-existing tabindex, and stale clicks do not jump', async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t, { hash: '#dup-token' });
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
  await waitFor(buttons.nth(1), undefined, 'two duplicate TOC buttons');
  assert.deepEqual(await allTexts(buttons), ['Repeated', 'Repeated']);

  // Mouse click on the second duplicate jumps to h-second by position without adding tabindex or history.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await click(buttons.nth(1), 'click second Repeated');
  const mouseJump = await evalBounded(page, () => ({
    calls: (window as any).scrollCalls,
    tabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex'),
    hash: window.location.hash,
    sent: (window as any).sentUpdates.length,
    undoLen: (window as any).undoStackLength(),
  }));
  assert.equal(mouseJump.calls.length, 1);
  assert.equal(mouseJump.calls[0].id, 'h-second');
  assert.deepEqual(mouseJump.calls[0].arg, { behavior: 'auto', block: 'center' });
  assert.equal(mouseJump.tabIndex, null);
  assert.equal(mouseJump.hash, '#dup-token');
  assert.equal(mouseJump.sent, 0);
  assert.equal(mouseJump.undoLen, 0);

  // Keyboard activation (Enter) in editable editor persists focus + tabindex=-1 across 2 animation frames.
  await focusEl(buttons.nth(1), 'focus second button');
  await pressKey(page, 'Enter');
  await nextFrames(page);
  const afterKey = await evalBounded(page, () => ({
    activeId: document.activeElement?.getAttribute('data-id'),
    secondTabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex'),
    firstTabIndex: document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex'),
    sent: (window as any).sentUpdates.length,
    undoLen: (window as any).undoStackLength(),
  }));
  assert.equal(afterKey.activeId, 'h-second');
  assert.equal(afterKey.secondTabIndex, '-1');
  assert.equal(afterKey.firstTabIndex, null);
  assert.equal(afterKey.sent, 0);
  assert.equal(afterKey.undoLen, 0);

  // Repeated keyboard jump to the same heading keeps focus + tabindex=-1 across 2 frames.
  await focusEl(buttons.nth(1), 'refocus second button');
  assert.equal(
    await evalBounded(page, () => document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex')),
    null,
    'temporary tabIndex is removed on blur when absent beforehand',
  );
  await pressKey(page, 'Enter');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => document.activeElement?.getAttribute('data-id')), 'h-second');
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex')), '-1');

  // Repeated keyboard jump to a different heading (Space) cleans up h-second and focuses h-first across 2 frames.
  await focusEl(buttons.nth(0), 'focus first button');
  await pressKey(page, 'Space');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => document.activeElement?.getAttribute('data-id')), 'h-first');
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')), '-1');
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex')), null);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0);

  // Blurring removes temporary tabindex when absent beforehand.
  await focusEl(buttons.nth(0), 'blur h-first');
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')), null);

  // Held Enter (including repeat keydown) does not scroll, focus, or decorate the heading until keyup.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await focusEl(buttons.nth(1), 'focus second button for held Enter');
  await withTimeout(page.keyboard.down('Enter'), BOUND_MS, 'keyboard.down(Enter)');
  await evalBounded(page, () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }),
    );
  });
  await nextFrames(page);
  const whileEnterHeld = await evalBounded(page, () => ({
    scrollCount: (window as any).scrollCalls.length,
    activeId: document.activeElement?.getAttribute('data-id') ?? null,
    secondTabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex'),
  }));
  assert.equal(whileEnterHeld.scrollCount, 0, 'held Enter does not scroll before keyup');
  assert.notEqual(whileEnterHeld.activeId, 'h-second', 'held Enter does not focus heading before keyup');
  assert.equal(whileEnterHeld.secondTabIndex, null, 'held Enter does not set tabindex before keyup');
  await withTimeout(page.keyboard.up('Enter'), BOUND_MS, 'keyboard.up(Enter)');
  await nextFrames(page);
  const afterEnterRelease = await evalBounded(page, () => ({
    scrollCount: (window as any).scrollCalls.length,
    activeId: document.activeElement?.getAttribute('data-id') ?? null,
    secondTabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex'),
  }));
  assert.equal(afterEnterRelease.scrollCount, 1);
  assert.equal(afterEnterRelease.activeId, 'h-second');
  assert.equal(afterEnterRelease.secondTabIndex, '-1');

  // Blurring the TOC button while Enter is held cancels the jump on keyup.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await focusEl(buttons.nth(1), 'focus second button for cancelled Enter');
  await withTimeout(page.keyboard.down('Enter'), BOUND_MS, 'keyboard.down(Enter) before blur');
  await focusEl(buttons.nth(0), 'move focus to first button before Enter keyup');
  await withTimeout(page.keyboard.up('Enter'), BOUND_MS, 'keyboard.up(Enter) after blur');
  await nextFrames(page);
  const afterCancelledEnter = await evalBounded(page, () => ({
    scrollCount: (window as any).scrollCalls.length,
    activeId: document.activeElement?.getAttribute('data-id') ?? null,
    firstTabIndex: document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex'),
    secondTabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex'),
  }));
  assert.equal(afterCancelledEnter.scrollCount, 0);
  assert.notEqual(afterCancelledEnter.activeId, 'h-second');
  assert.notEqual(afterCancelledEnter.activeId, 'h-first');
  assert.equal(afterCancelledEnter.firstTabIndex, null);
  assert.equal(afterCancelledEnter.secondTabIndex, null);

  // Adding a modifier before Enter keyup cancels the pending jump.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await focusEl(buttons.nth(1), 'focus second button for modified Enter release');
  await withTimeout(page.keyboard.down('Enter'), BOUND_MS, 'keyboard.down(Enter) before Shift');
  await withTimeout(page.keyboard.down('Shift'), BOUND_MS, 'keyboard.down(Shift)');
  await withTimeout(page.keyboard.up('Enter'), BOUND_MS, 'keyboard.up(Enter) with Shift');
  await withTimeout(page.keyboard.up('Shift'), BOUND_MS, 'keyboard.up(Shift)');
  await nextFrames(page);
  const afterModifiedRelease = await evalBounded(page, () => ({
    scrollCount: (window as any).scrollCalls.length,
    activeId: document.activeElement?.getAttribute('data-id') ?? null,
    secondTabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex'),
  }));
  assert.equal(afterModifiedRelease.scrollCount, 0);
  assert.notEqual(afterModifiedRelease.activeId, 'h-second');
  assert.equal(afterModifiedRelease.secondTabIndex, null);

  // Modified Enter (Shift+Enter) does not trigger a synthetic click or jump.
  await evalBounded(page, () => { (window as any).scrollCalls = []; });
  await focusEl(buttons.nth(1), 'focus second button for Shift+Enter');
  await pressKey(page, 'Shift+Enter');
  await nextFrames(page);
  const afterShiftEnter = await evalBounded(page, () => ({
    scrollCount: (window as any).scrollCalls.length,
    activeId: document.activeElement?.getAttribute('data-id') ?? null,
    secondTabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex'),
  }));
  assert.equal(afterShiftEnter.scrollCount, 0);
  assert.notEqual(afterShiftEnter.activeId, 'h-second');
  assert.equal(afterShiftEnter.secondTabIndex, null);

  // Independent ProseMirror decoration plugin sets tabindex="0"; TOC leaves it intact before, during focus, after blur, and after TOC unmount.
  await evalBounded(page, () => { (window as any).registerHeadingTabIndexPlugin('h-first', '0'); });
  await nextFrames(page);
  assert.equal(
    await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')),
    '0',
    'independent tabindex="0" decoration survives 2 frames before activation',
  );
  await focusEl(buttons.nth(0), 'focus first button for pre-existing tabindex');
  await pressKey(page, 'Enter');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => document.activeElement?.getAttribute('data-id')), 'h-first');
  assert.equal(
    await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')),
    '0',
    'pre-existing tabindex="0" stays "0" during keyboard focus across 2 frames',
  );
  await focusEl(buttons.nth(1), 'blur h-first with pre-existing tabindex');
  await nextFrames(page);
  assert.equal(
    await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')),
    '0',
    'pre-existing tabindex="0" remains "0" after blur',
  );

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
  await waitFor(nav.locator('button', { hasText: 'Fresh title' }), undefined, 'stale click refreshes list');
  assert.deepEqual(await allTexts(nav.locator('button')), ['Fresh title']);
  assert.equal(await evalBounded(page, () => (window as any).scrollCalls.length), 0, 'stale click does not jump');

  // Pre-existing tabindex="0" from the independent decoration also stays intact when the owning TOC unmounts.
  await focusEl(nav.locator('button').first(), 'focus Fresh title button');
  await pressKey(page, 'Enter');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => document.activeElement?.getAttribute('data-id')), 'h-first');
  assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')), '0');
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'Fresh title' }] },
    ],
  }));
  await waitFor(nav, { state: 'detached' }, 'owning TOC unmounted');
  await nextFrames(page);
  assert.equal(
    await evalBounded(page, () => document.querySelector('[data-id="h-first"]')?.getAttribute('tabindex')),
    '0',
    'pre-existing tabindex="0" remains "0" after owning TOC unmount',
  );
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0);
  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
});

test('stored read-only and paused readers update TOC on local toggle fold/reopen with zero writes and block stale hidden jumps', async (t) => {
  const toggleDoc = {
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-toggles' } },
      { type: 'heading', attrs: { id: 'h-top', level: 2 }, content: [{ type: 'text', text: 'Top' }] },
      {
        type: 'details',
        attrs: { id: 't-open', open: true },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Open summary' }] },
          {
            type: 'detailsContent',
            content: [{ type: 'heading', attrs: { id: 'h-open', level: 2 }, content: [{ type: 'text', text: 'Inside open toggle' }] }],
          },
        ],
      },
      {
        type: 'details',
        attrs: { id: 't-closed', open: false },
        content: [
          { type: 'detailsSummary', content: [{ type: 'text', text: 'Closed summary' }] },
          {
            type: 'detailsContent',
            content: [{ type: 'heading', attrs: { id: 'h-closed', level: 2 }, content: [{ type: 'text', text: 'Inside closed toggle' }] }],
          },
        ],
      },
    ],
  };

  for (const mode of ['stored', 'paused'] as const) {
    const { page, errors, outgoingRequests } = await openPage(t);
    if (mode === 'stored') {
      await evalBounded(page, (content: unknown) => (window as any).mountReadOnly({ content }), toggleDoc);
    } else {
      await evalBounded(page, (initialDoc: unknown) => (window as any).mountLive({ initialDoc, editable: false }), toggleDoc);
    }

    const nav = page.locator('[data-toc-nav]');
    const openBtn = page.locator('.deft-toggle > button').nth(0);
    const closedBtn = page.locator('.deft-toggle > button').nth(1);
    await waitFor(nav.locator('button', { hasText: 'Inside open toggle' }), undefined, `${mode}: initial open toggle heading`);
    await withTimeout(
      page.waitForFunction((isStored: boolean) => Boolean(isStored ? (window as any).readOnlyEditor : (window as any).editor), mode === 'stored'),
      BOUND_MS,
      `${mode}: editor captured`,
    );
    assert.deepEqual(await allTexts(nav.locator('button')), ['Top', 'Inside open toggle']);

    const beforeStoredDocJson = await evalBounded<string>(page, (isStored: boolean) => {
      const w = window as any;
      const ed = isStored ? w.readOnlyEditor : w.editor;
      if (!ed) throw new Error('missing editor instance');
      w.docChangedCount = 0;
      const onTx = ({ transaction }: { transaction: { docChanged: boolean } }) => {
        if (transaction.docChanged) w.docChangedCount += 1;
      };
      ed.on('transaction', onTx);
      w.detachDocChangeWatch = () => {
        ed.off('transaction', onTx);
        w.detachDocChangeWatch = null;
      };
      return JSON.stringify(ed.getJSON());
    }, mode === 'stored');
    assert.equal(
      JSON.parse(beforeStoredDocJson).content.find((n: any) => n.attrs?.id === 't-closed')?.attrs?.open,
      false,
      `${mode}: initial snapshot captures persisted-closed toggle`,
    );

    try {
      // Fold persisted-open toggle locally -> heading hides from TOC.
      await click(openBtn, `${mode}: fold persisted-open toggle`);
      await waitFor(nav.locator('button', { hasText: 'Inside open toggle' }), { state: 'detached' }, `${mode}: open toggle hidden`);
      assert.deepEqual(await allTexts(nav.locator('button')), ['Top']);

      // Reopen persisted-open toggle locally -> heading reappears in TOC.
      await click(openBtn, `${mode}: reopen persisted-open toggle`);
      await waitFor(nav.locator('button', { hasText: 'Inside open toggle' }), undefined, `${mode}: open toggle restored`);
      assert.deepEqual(await allTexts(nav.locator('button')), ['Top', 'Inside open toggle']);

      // Open persisted-closed toggle locally -> heading appears in TOC.
      await click(closedBtn, `${mode}: open persisted-closed toggle`);
      await waitFor(nav.locator('button', { hasText: 'Inside closed toggle' }), undefined, `${mode}: closed toggle opened`);
      assert.deepEqual(await allTexts(nav.locator('button')), ['Top', 'Inside open toggle', 'Inside closed toggle']);

      // Keyboard jumps (Enter and Space) to a heading inside a locally reopened toggle preserve disclosure state across focus & blur.
      const readClosedToggle = () => evalBounded(page, () => {
        const toggle = document.querySelectorAll<HTMLElement>('.deft-toggle')[1]!;
        const btn = toggle.querySelector<HTMLButtonElement>(':scope > button')!;
        const content = toggle.querySelector<HTMLElement>('.deft-toggle-content, [data-type="detailsContent"]')!;
        const heading = document.querySelector<HTMLElement>('[data-id="h-closed"]')!;
        return {
          openClass: toggle.classList.contains('deft-toggle-open'),
          contentHidden: content.hidden || content.hasAttribute('hidden'),
          ariaExpanded: btn.getAttribute('aria-expanded'),
          activeId: document.activeElement?.getAttribute('data-id') ?? null,
          headingTabIndex: heading.getAttribute('tabindex'),
        };
      });
      for (const key of ['Enter', 'Space'] as const) {
        await focusEl(nav.getByRole('button', { name: 'Inside closed toggle' }), `${mode}: focus reopened heading row (${key})`);
        await pressKey(page, key);
        await nextFrames(page);
        const focused = await readClosedToggle();
        assert.equal(focused.openClass, true, `${mode} (${key}): toggle keeps .deft-toggle-open`);
        assert.equal(focused.contentHidden, false, `${mode} (${key}): toggle content stays unhidden`);
        assert.equal(focused.ariaExpanded, 'true', `${mode} (${key}): toggle keeps aria-expanded="true"`);
        assert.equal(focused.activeId, 'h-closed', `${mode} (${key}): focus lands on reopened heading across 2 frames`);
        assert.equal(focused.headingTabIndex, '-1', `${mode} (${key}): heading carries temporary tabindex="-1"`);

        await focusEl(nav.getByRole('button', { name: 'Top' }), `${mode}: blur reopened heading (${key})`);
        await nextFrames(page);
        const blurred = await readClosedToggle();
        assert.equal(blurred.headingTabIndex, null, `${mode} (${key}): blur removes temporary tabindex="-1"`);
        assert.equal(blurred.openClass, true, `${mode} (${key}): toggle stays open after blur`);
        assert.equal(blurred.contentHidden, false, `${mode} (${key}): content stays unhidden after blur`);
        assert.equal(blurred.ariaExpanded, 'true', `${mode} (${key}): aria-expanded stays "true" after blur`);
      }

      // Fold persisted-closed toggle back -> heading hides again.
      await click(closedBtn, `${mode}: re-fold persisted-closed toggle`);
      await waitFor(nav.locator('button', { hasText: 'Inside closed toggle' }), { state: 'detached' }, `${mode}: closed toggle re-hidden`);
      assert.deepEqual(await allTexts(nav.locator('button')), ['Top', 'Inside open toggle']);

      const afterJumps = await evalBounded<{ docChangedCount: number; docJson: string }>(page, (isStored: boolean) => {
        const w = window as any;
        const ed = isStored ? w.readOnlyEditor : w.editor;
        return { docChangedCount: w.docChangedCount, docJson: JSON.stringify(ed.getJSON()) };
      }, mode === 'stored');
      assert.equal(afterJumps.docChangedCount, 0, `${mode}: zero docChanged transactions across reopen, Enter/Space jumps, blur, and re-fold`);
      assert.equal(afterJumps.docJson, beforeStoredDocJson, `${mode}: editor JSON unchanged across reopen, Enter/Space jumps, blur, and re-fold`);
      if (mode === 'paused') {
        assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0, 'reopened toggle keyboard jumps send zero Yjs writes');
        assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0, 'reopened toggle keyboard jumps add zero undo entries');
        assert.equal(
          await evalBounded(page, () => (window as any).readYDocJson().content.find((n: any) => n.attrs?.id === 't-closed')?.attrs?.open),
          false,
          'persisted closed toggle attr remains false in Yjs doc',
        );
      }

      // Stale click on a newly folded toggle heading refreshes list without scrolling, focusing, or leaking tabindex.
      const staleHidden = await evalBounded(page, () => {
        (window as any).scrollCalls = [];
        const btn = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-toc-nav] button'))
          .find((el) => el.textContent === 'Inside open toggle')!;
        document.querySelectorAll<HTMLButtonElement>('.deft-toggle > button')[0]!.click();
        const wasConnected = btn.isConnected;
        btn.click();
        const heading = document.querySelector<HTMLElement>('[data-id="h-open"]');
        return {
          wasConnected,
          activeId: document.activeElement?.getAttribute('data-id') ?? null,
          headingTabIndex: heading?.getAttribute('tabindex') ?? null,
        };
      });
      assert.equal(staleHidden.wasConnected, true);
      assert.notEqual(staleHidden.activeId, 'h-open');
      assert.equal(staleHidden.headingTabIndex, null);
      await waitFor(nav.locator('button', { hasText: 'Inside open toggle' }), { state: 'detached' }, `${mode}: stale hidden refreshed`);
      assert.equal(await evalBounded(page, () => (window as any).scrollCalls.length), 0, `${mode}: stale hidden click did not scroll`);
      assert.equal(await evalBounded(page, () => document.querySelector('[data-id="h-open"]')?.getAttribute('tabindex') ?? null), null);

      const finalDoc = await evalBounded<{ docChangedCount: number; docJson: string }>(page, (isStored: boolean) => {
        const w = window as any;
        const ed = isStored ? w.readOnlyEditor : w.editor;
        return { docChangedCount: w.docChangedCount, docJson: JSON.stringify(ed.getJSON()) };
      }, mode === 'stored');
      assert.equal(finalDoc.docChangedCount, 0, `${mode}: zero docChanged transactions through end of toggle test`);
      assert.equal(finalDoc.docJson, beforeStoredDocJson, `${mode}: editor JSON unchanged through end of toggle test`);
      if (mode === 'paused') {
        assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0, 'paused local toggles send zero Yjs writes');
        assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0, 'paused local toggles add zero undo entries');
      }
      assert.deepEqual(outgoingRequests, []);
      assert.deepEqual(errors, []);
    } finally {
      await evalBounded(page, () => { (window as any).detachDocChangeWatch?.(); }).catch(() => {});
    }
  }
});

test('initially-paused live editor, re-enabling editing, restore, and read-only empty marker copy perform zero writes or network requests', async (t) => {
  const emptyDoc = {
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-empty' } },
      { type: 'paragraph', attrs: { id: 'p-only' }, content: [{ type: 'text', text: 'Body without headings' }] },
    ],
  };

  // Start initially paused (editable: false).
  const { page, errors, outgoingRequests } = await openPage(t);
  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ initialDoc: doc, editable: false }), emptyDoc);
  const nav = page.locator('[data-toc-nav]');
  await waitFor(nav.getByText('No headings yet.'), undefined, 'initially-paused empty copy');
  assert.equal(await countOf(nav.getByText('Add a heading to start your contents.')), 0);
  assert.equal(await countOf(nav.locator('button')), 0);
  assert.equal(await attrOf(page.locator('.ProseMirror'), 'contenteditable'), 'false');
  await click(page.locator('.ProseMirror > p').first(), 'click paused paragraph');
  await typeText(page, '/toc');
  await nextFrames(page);
  assert.equal(await countOf(page.locator('.deft-menu-surface')), 0, 'initially-paused reader gets no slash picker');
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0);

  // Re-enable editing -> switches to editor empty copy with zero writes or history.
  await evalBounded(page, () => (window as any).setEditable(true));
  await waitFor(nav.getByText('Add a heading to start your contents.'), undefined, 're-enabled editable empty copy');
  assert.equal(await countOf(nav.getByText('No headings yet.')), 0);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0);

  // Restore document content remotely -> TOC updates to restored headings with zero local writes or history.
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-empty' } },
      { type: 'heading', attrs: { id: 'h-r1', level: 1 }, content: [{ type: 'text', text: 'Restored one' }] },
      { type: 'heading', attrs: { id: 'h-r2', level: 2 }, content: [{ type: 'text', text: 'Restored two' }] },
    ],
  }));
  await waitFor(nav.locator('button', { hasText: 'Restored two' }), undefined, 'restored headings rendered');
  assert.deepEqual(await allTexts(nav.locator('button')), ['Restored one', 'Restored two']);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0);
  assert.deepEqual(outgoingRequests, []);

  // Stored read-only copy shows reader empty state.
  const ro = await openPage(t);
  await evalBounded(ro.page, (content: unknown) => (window as any).mountReadOnly({ content }), emptyDoc);
  await waitFor(ro.page.locator('[data-toc-nav]').getByText('No headings yet.'), undefined, 'stored read-only empty copy');
  assert.equal(await countOf(ro.page.locator('[data-toc-nav] button')), 0);
  assert.deepEqual(ro.outgoingRequests, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(ro.errors, []);
});

const waitFramesMs = (page: any, ms: number) => evalBounded(
  page,
  (duration: number) => new Promise<void>((resolve) => {
    const start = performance.now();
    const tick = () => {
      if (performance.now() - start >= duration) {
        resolve();
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }),
  ms,
);

test('peer edits above a focused TOC item keep keyboard focus on the exact button and Enter jumps to the shifted heading', async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t);
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-focus' } },
        { type: 'paragraph', attrs: { id: 'p-above' }, content: [{ type: 'text', text: 'Intro' }] },
        { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'First section' }] },
        { type: 'paragraph', attrs: { id: 'p-mid' }, content: [{ type: 'text', text: 'Middle body' }] },
        { type: 'heading', attrs: { id: 'h-second', level: 2 }, content: [{ type: 'text', text: 'Second section' }] },
        { type: 'paragraph', attrs: { id: 'p-end' }, content: [{ type: 'text', text: 'Trailing body' }] },
      ],
    },
    editable: true,
    tallParagraphs: true,
  }));

  const nav = page.locator('[data-toc-nav]');
  const buttons = nav.locator('button');
  await waitFor(buttons.nth(1), undefined, 'initial two TOC buttons');

  await evalBounded(page, () => {
    const btn = document.querySelectorAll<HTMLButtonElement>('[data-toc-nav] button')[1]!;
    (window as any).__focusedTocBtn = btn;
    btn.focus();
  });

  // Peer types in paragraph above the focused heading.
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-focus' } },
      { type: 'paragraph', attrs: { id: 'p-above' }, content: [{ type: 'text', text: 'Intro expanded by peer typing above the heading' }] },
      { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'First section' }] },
      { type: 'paragraph', attrs: { id: 'p-mid' }, content: [{ type: 'text', text: 'Middle body' }] },
      { type: 'heading', attrs: { id: 'h-second', level: 2 }, content: [{ type: 'text', text: 'Second section' }] },
      { type: 'paragraph', attrs: { id: 'p-end' }, content: [{ type: 'text', text: 'Trailing body' }] },
    ],
  }));
  await waitFramesMs(page, 220);
  const afterParaPeer = await evalBounded(page, () => ({
    sameButton: document.activeElement === (window as any).__focusedTocBtn,
    activeTag: document.activeElement?.tagName ?? null,
    activeText: document.activeElement?.textContent ?? null,
  }));
  assert.equal(afterParaPeer.sameButton, true, 'focus stays on exact button after peer paragraph edit');
  assert.equal(afterParaPeer.activeTag, 'BUTTON');
  assert.equal(afterParaPeer.activeText, 'Second section');

  // Peer also renames the heading above and inserts a paragraph, forcing a TOC re-render.
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-focus' } },
      { type: 'paragraph', attrs: { id: 'p-above' }, content: [{ type: 'text', text: 'Intro expanded by peer typing above the heading' }] },
      { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'First section renamed much longer' }] },
      { type: 'paragraph', attrs: { id: 'p-inserted' }, content: [{ type: 'text', text: 'Extra peer paragraph' }] },
      { type: 'paragraph', attrs: { id: 'p-mid' }, content: [{ type: 'text', text: 'Middle body' }] },
      { type: 'heading', attrs: { id: 'h-second', level: 2 }, content: [{ type: 'text', text: 'Second section' }] },
      { type: 'paragraph', attrs: { id: 'p-end' }, content: [{ type: 'text', text: 'Trailing body' }] },
    ],
  }));
  await waitFor(nav.locator('button', { hasText: 'First section renamed much longer' }), undefined, 'peer heading rename reflected');
  const afterHeadingPeer = await evalBounded(page, () => ({
    sameButton: document.activeElement === (window as any).__focusedTocBtn,
    activeText: document.activeElement?.textContent ?? null,
  }));
  assert.equal(afterHeadingPeer.sameButton, true, 'focus stays on exact button across debounced TOC re-render');
  assert.equal(afterHeadingPeer.activeText, 'Second section');

  // Pressing Enter jumps to the shifted heading position and focuses it.
  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await pressKey(page, 'Enter');
  await nextFrames(page);
  const afterEnter = await evalBounded(page, () => ({
    lastScrollId: (window as any).scrollCalls.at(-1)?.id ?? null,
    activeId: document.activeElement?.getAttribute('data-id') ?? null,
    tabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex') ?? null,
  }));
  assert.equal(afterEnter.lastScrollId, 'h-second');
  assert.equal(afterEnter.activeId, 'h-second');
  assert.equal(afterEnter.tabIndex, '-1');

  // Held Enter across a peer edit above the heading still jumps on keyup.
  await focusEl(buttons.nth(1), 'refocus second TOC button for held Enter');
  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await withTimeout(page.keyboard.down('Enter'), BOUND_MS, 'keyboard.down(Enter) before peer edit');
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-focus' } },
      { type: 'paragraph', attrs: { id: 'p-above' }, content: [{ type: 'text', text: 'Intro expanded again while Enter is held down' }] },
      { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'First section renamed much longer' }] },
      { type: 'paragraph', attrs: { id: 'p-inserted' }, content: [{ type: 'text', text: 'Extra peer paragraph' }] },
      { type: 'paragraph', attrs: { id: 'p-inserted-2' }, content: [{ type: 'text', text: 'Second extra peer paragraph' }] },
      { type: 'paragraph', attrs: { id: 'p-mid' }, content: [{ type: 'text', text: 'Middle body' }] },
      { type: 'heading', attrs: { id: 'h-second', level: 2 }, content: [{ type: 'text', text: 'Second section' }] },
      { type: 'paragraph', attrs: { id: 'p-end' }, content: [{ type: 'text', text: 'Trailing body' }] },
    ],
  }));
  await withTimeout(page.keyboard.up('Enter'), BOUND_MS, 'keyboard.up(Enter) after peer edit');
  await nextFrames(page);
  const afterHeldEnter = await evalBounded(page, () => ({
    lastScrollId: (window as any).scrollCalls.at(-1)?.id ?? null,
    activeId: document.activeElement?.getAttribute('data-id') ?? null,
    tabIndex: document.querySelector('[data-id="h-second"]')?.getAttribute('tabindex') ?? null,
  }));
  assert.equal(afterHeldEnter.lastScrollId, 'h-second');
  assert.equal(afterHeldEnter.activeId, 'h-second');
  assert.equal(afterHeldEnter.tabIndex, '-1');
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0);
  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
});

test('clicking a TOC entry immediately after paragraph typing or during the 150ms heading debounce jumps to the live shifted position', async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t);
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-live' } },
        { type: 'paragraph', attrs: { id: 'p-above' }, content: [{ type: 'text', text: 'Start' }] },
        { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'First section' }] },
        { type: 'paragraph', attrs: { id: 'p-mid' }, content: [{ type: 'text', text: 'Middle body' }] },
        { type: 'heading', attrs: { id: 'h-second', level: 2 }, content: [{ type: 'text', text: 'Second section' }] },
        { type: 'paragraph', attrs: { id: 'p-gap' }, content: [{ type: 'text', text: 'Gap body' }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Unkeyed section' }] },
        { type: 'paragraph', attrs: { id: 'p-tail' }, content: [{ type: 'text', text: 'Tail body' }] },
      ],
    },
    editable: true,
    tallParagraphs: true,
  }));

  const nav = page.locator('[data-toc-nav]');
  const buttons = nav.locator('button');
  await waitFor(buttons.nth(2), undefined, 'initial three TOC buttons');
  await nextFrames(page);

  // Observe [data-toc-nav] for any DOM mutations during ordinary paragraph typing.
  await evalBounded(page, () => {
    const navEl = document.querySelector<HTMLElement>('[data-toc-nav]')!;
    const w = window as any;
    w.__tocMutations = 0;
    w.__tocButtonsBefore = Array.from(navEl.querySelectorAll('button'));
    w.__tocObserver = new MutationObserver((records) => {
      w.__tocMutations += records.length;
    });
    w.__tocObserver.observe(navEl, { subtree: true, childList: true, attributes: true, characterData: true });
  });

  await click(page.locator('.ProseMirror [data-id="p-above"]'), 'focus paragraph above headings');
  await typeText(page, ' typing text that shifts every heading below');
  await nextFrames(page);

  const afterTyping = await evalBounded(page, () => {
    const w = window as any;
    w.__tocObserver.disconnect();
    const currentButtons = Array.from(document.querySelectorAll('[data-toc-nav] button'));
    const sameNodes = currentButtons.length === w.__tocButtonsBefore.length
      && currentButtons.every((el, idx) => el === w.__tocButtonsBefore[idx]);
    return { mutations: w.__tocMutations, sameNodes };
  });
  assert.equal(afterTyping.mutations, 0, 'ordinary paragraph typing produces zero TOC DOM mutations');
  assert.equal(afterTyping.sameNodes, true, 'TOC buttons stay identical without re-rendering');

  // Immediate click after fast-skipped paragraph typing jumps to the live shifted keyed heading.
  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await click(buttons.nth(1), 'click Second section immediately after typing');
  const afterKeyedClick = await evalBounded(page, () => (window as any).scrollCalls.at(-1));
  assert.equal(afterKeyedClick?.id, 'h-second');

  // Immediate click on an id-less heading after typing resolves by live PmNode identity.
  await click(page.locator('.ProseMirror [data-id="p-above"]'), 'refocus paragraph above headings');
  await typeText(page, ' more');
  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await click(buttons.nth(2), 'click Unkeyed section immediately after typing');
  const afterUnkeyedClick = await evalBounded(page, () => (window as any).scrollCalls.at(-1));
  assert.equal(afterUnkeyedClick?.text, 'Unkeyed section');

  // Clicking during the 150ms heading debounce window still jumps to the live shifted heading.
  const duringDebounce = await evalBounded(page, () => {
    const w = window as any;
    w.scrollCalls = [];
    w.applyPeerDoc({
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-live' } },
        { type: 'paragraph', attrs: { id: 'p-above' }, content: [{ type: 'text', text: 'Start updated during debounce' }] },
        { type: 'heading', attrs: { id: 'h-first', level: 2 }, content: [{ type: 'text', text: 'Renamed during debounce' }] },
        { type: 'paragraph', attrs: { id: 'p-extra' }, content: [{ type: 'text', text: 'Inserted above target during debounce' }] },
        { type: 'paragraph', attrs: { id: 'p-mid' }, content: [{ type: 'text', text: 'Middle body' }] },
        { type: 'heading', attrs: { id: 'h-second', level: 2 }, content: [{ type: 'text', text: 'Second section' }] },
        { type: 'paragraph', attrs: { id: 'p-gap' }, content: [{ type: 'text', text: 'Gap body' }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Unkeyed section' }] },
      ],
    });
    const firstLabelBeforeFlush = document.querySelectorAll('[data-toc-nav] button')[0]?.textContent ?? null;
    const secondBtn = document.querySelectorAll<HTMLButtonElement>('[data-toc-nav] button')[1]!;
    secondBtn.click();
    return {
      firstLabelBeforeFlush,
      lastScrollId: w.scrollCalls.at(-1)?.id ?? null,
    };
  });
  assert.equal(duringDebounce.firstLabelBeforeFlush, 'First section', 'click ran before 150ms debounce flushed');
  assert.equal(duringDebounce.lastScrollId, 'h-second', 'live lookup jumped to shifted heading during debounce');

  await waitFor(nav.locator('button', { hasText: 'Renamed during debounce' }), undefined, 'debounced heading rename flushes');
  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
});

test('stale click and stale Enter after heading deletion or replacement at the same position do not jump', async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t);
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-stale' } },
        { type: 'heading', attrs: { id: 'h-keep', level: 2 }, content: [{ type: 'text', text: 'Keep' }] },
        { type: 'heading', attrs: { id: 'h-gone', level: 2 }, content: [{ type: 'text', text: 'Going away' }] },
      ],
    },
    editable: true,
  }));

  const nav = page.locator('[data-toc-nav]');
  const buttons = nav.locator('button');
  await waitFor(buttons.nth(1), undefined, 'two keyed buttons mounted');

  // Stale Enter: peer deletes keyed heading between keydown and keyup before debounce flushes.
  await focusEl(buttons.nth(1), 'focus Going away button');
  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await withTimeout(page.keyboard.down('Enter'), BOUND_MS, 'keyboard.down(Enter) before delete');
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-stale' } },
      { type: 'heading', attrs: { id: 'h-keep', level: 2 }, content: [{ type: 'text', text: 'Keep' }] },
    ],
  }));
  await withTimeout(page.keyboard.up('Enter'), BOUND_MS, 'keyboard.up(Enter) after delete');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => (window as any).scrollCalls.length), 0, 'stale Enter after deletion does not scroll');
  await waitFor(nav.locator('button', { hasText: 'Going away' }), { state: 'detached' }, 'deleted heading removed from TOC');
  assert.deepEqual(await allTexts(buttons), ['Keep']);

  // Stale Enter and stale click on an id-less heading replaced at the exact same position.
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-unkeyed' } },
        { type: 'heading', attrs: { id: 'h-keep', level: 2 }, content: [{ type: 'text', text: 'Keep' }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Original slot' }] },
      ],
    },
    editable: true,
  }));
  await waitFor(nav.locator('button', { hasText: 'Original slot' }), undefined, 'unkeyed heading mounted');

  await focusEl(nav.locator('button', { hasText: 'Original slot' }), 'focus Original slot button');
  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await withTimeout(page.keyboard.down('Enter'), BOUND_MS, 'keyboard.down(Enter) on unkeyed heading');
  await evalBounded(page, () => (window as any).applyPeerDoc({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-unkeyed' } },
      { type: 'heading', attrs: { id: 'h-keep', level: 2 }, content: [{ type: 'text', text: 'Keep' }] },
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Replaced slot' }] },
    ],
  }));
  await withTimeout(page.keyboard.up('Enter'), BOUND_MS, 'keyboard.up(Enter) after same-position replacement');
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => (window as any).scrollCalls.length), 0, 'stale Enter after same-position replacement does not scroll');
  await waitFor(nav.locator('button', { hasText: 'Replaced slot' }), undefined, 'TOC refreshed after stale Enter');

  const staleClickRes = await evalBounded(page, () => {
    const w = window as any;
    w.scrollCalls = [];
    const staleBtn = document.querySelectorAll<HTMLButtonElement>('[data-toc-nav] button')[1]!;
    w.applyPeerDoc({
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-unkeyed' } },
        { type: 'heading', attrs: { id: 'h-keep', level: 2 }, content: [{ type: 'text', text: 'Keep' }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Third slot' }] },
      ],
    });
    staleBtn.click();
    return { scrollCount: w.scrollCalls.length };
  });
  assert.equal(staleClickRes.scrollCount, 0, 'stale click after same-position replacement does not scroll');
  await waitFor(nav.locator('button', { hasText: 'Third slot' }), undefined, 'TOC refreshed after stale click');
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.equal(await evalBounded(page, () => (window as any).undoStackLength()), 0);
  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
});

test('pending 150ms heading debounce timer tears down cleanly on TOC unmount and editor destroy', async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t);
  const consoleErrors: string[] = [];
  page.on('console', (msg: { type: () => string; text: () => string }) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  const baseDoc = {
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-teardown' } },
      { type: 'heading', attrs: { id: 'h-1', level: 2 }, content: [{ type: 'text', text: 'Initial heading' }] },
    ],
  };

  // Trigger a 150ms heading debounce and immediately unmount the editor.
  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ initialDoc: doc, editable: true }), baseDoc);
  const nav = page.locator('[data-toc-nav]');
  await waitFor(nav.locator('button', { hasText: 'Initial heading' }), undefined, 'teardown TOC mounted');
  await evalBounded(page, () => {
    (window as any).applyPeerDoc({
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-teardown' } },
        { type: 'heading', attrs: { id: 'h-1', level: 2 }, content: [{ type: 'text', text: 'Pending rename before unmount' }] },
      ],
    });
    (window as any).unmountEditor();
  });
  await waitFor(nav, { state: 'detached' }, 'TOC unmounted immediately');
  await waitFramesMs(page, 250);
  assert.deepEqual(errors, []);
  assert.deepEqual(consoleErrors, []);

  // Trigger a 150ms heading debounce and immediately destroy the editor instance.
  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ initialDoc: doc, editable: true }), baseDoc);
  await waitFor(nav.locator('button', { hasText: 'Initial heading' }), undefined, 'second teardown TOC mounted');
  await evalBounded(page, () => {
    (window as any).applyPeerDoc({
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-teardown' } },
        { type: 'heading', attrs: { id: 'h-1', level: 2 }, content: [{ type: 'text', text: 'Pending rename before destroy' }] },
      ],
    });
    (window as any).editor.destroy();
  });
  await waitFramesMs(page, 250);
  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(consoleErrors, []);
});

test('stale out-of-range row position falls back safely to PmNode lookup, hidden duplicate IDs do not block visible jumps, and appended heading edits refresh TOC', async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t);

  // (a) P2-1: deleting large preceding paragraph text leaves an ID-less heading's cached row.pos > currentDoc.content.size.
  const longText = 'A'.repeat(260);
  await evalBounded(page, (body: string) => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-shrink' } },
        { type: 'paragraph', attrs: { id: 'p-long' }, content: [{ type: 'text', text: body }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Unkeyed after long body' }] },
        { type: 'paragraph', attrs: { id: 'p-end' }, content: [{ type: 'text', text: 'End' }] },
      ],
    },
    editable: true,
    tallParagraphs: true,
  }), longText);

  const nav = page.locator('[data-toc-nav]');
  const unkeyedBtn = nav.locator('button', { hasText: 'Unkeyed after long body' });
  await waitFor(unkeyedBtn, undefined, 'unkeyed heading after long paragraph mounted');
  await nextFrames(page);

  const shrinkCheck = await evalBounded(page, () => {
    const w = window as any;
    const ed = w.editor;
    const navEl = document.querySelector<HTMLElement>('[data-toc-nav]')!;
    w.__shrinkMutations = 0;
    const obs = new MutationObserver((records) => {
      w.__shrinkMutations += records.length;
    });
    obs.observe(navEl, { subtree: true, childList: true, attributes: true, characterData: true });

    let paraPos = -1;
    let paraTextLen = 0;
    let initialHeadingPos = -1;
    ed.state.doc.descendants((node: any, pos: number) => {
      if (node.type.name === 'paragraph' && node.attrs.id === 'p-long') {
        paraPos = pos;
        paraTextLen = node.textContent.length;
      }
      if (node.type.name === 'heading') {
        initialHeadingPos = pos;
      }
      return true;
    });

    // Inline delete inside p-long so transactionCouldAffectHeadings fast-skips and cached row.pos stays > new doc size.
    ed.view.dispatch(ed.state.tr.delete(paraPos + 2, paraPos + 1 + paraTextLen));
    obs.disconnect();
    return {
      initialHeadingPos,
      docSizeAfter: ed.state.doc.content.size,
      mutations: w.__shrinkMutations,
    };
  });
  assert.ok(
    shrinkCheck.initialHeadingPos > shrinkCheck.docSizeAfter,
    `cached pos ${shrinkCheck.initialHeadingPos} exceeds shrunk doc size ${shrinkCheck.docSizeAfter}`,
  );
  assert.equal(shrinkCheck.mutations, 0, 'inline paragraph deletion fast-skipped TOC re-render');

  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await click(unkeyedBtn, 'click ID-less heading whose cached pos exceeds doc size');
  const afterShrinkClick = await evalBounded(page, () => (window as any).scrollCalls.at(-1));
  assert.equal(afterShrinkClick?.text, 'Unkeyed after long body');

  await focusEl(unkeyedBtn, 'focus ID-less heading button for Enter jump');
  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await pressKey(page, 'Enter');
  await nextFrames(page);
  const afterShrinkEnter = await evalBounded(page, () => ({
    lastScrollText: (window as any).scrollCalls.at(-1)?.text ?? null,
    activeText: document.activeElement?.textContent ?? null,
    tabIndex: document.activeElement?.getAttribute('tabindex') ?? null,
  }));
  assert.equal(afterShrinkEnter.lastScrollText, 'Unkeyed after long body');
  assert.equal(afterShrinkEnter.activeText, 'Unkeyed after long body');
  assert.equal(afterShrinkEnter.tabIndex, '-1');
  assert.deepEqual(errors, []);

  // (b) P2-2: a visible heading sharing an attrs.id with a heading inside a collapsed toggle stays clickable and jumpable.
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'tableOfContents', attrs: { id: 'toc-hidden-dup' } },
        { type: 'paragraph', attrs: { id: 'p-top' }, content: [{ type: 'text', text: 'Top copy' }] },
        { type: 'heading', attrs: { id: 'shared-id', level: 2 }, content: [{ type: 'text', text: 'Visible duplicate id' }] },
        {
          type: 'details',
          attrs: { id: 't-collapsed', open: false },
          content: [
            { type: 'detailsSummary', content: [{ type: 'text', text: 'Folded details' }] },
            {
              type: 'detailsContent',
              content: [
                { type: 'heading', attrs: { id: 'shared-id', level: 2 }, content: [{ type: 'text', text: 'Hidden duplicate id' }] },
              ],
            },
          ],
        },
      ],
    },
    editable: true,
    tallParagraphs: true,
  }));

  const dupBtn = nav.locator('button', { hasText: 'Visible duplicate id' });
  await waitFor(dupBtn, undefined, 'visible heading with hidden duplicate id mounted');
  assert.deepEqual(await allTexts(nav.locator('button')), ['Visible duplicate id']);

  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await click(dupBtn, 'click visible heading sharing id with collapsed-toggle heading');
  const afterDupClick = await evalBounded(page, () => (window as any).scrollCalls.at(-1));
  assert.equal(afterDupClick?.id, 'shared-id');
  assert.equal(afterDupClick?.text, 'Visible duplicate id');

  await focusEl(dupBtn, 'focus visible heading sharing id with collapsed-toggle heading');
  await evalBounded(page, () => {
    (window as any).scrollCalls = [];
  });
  await pressKey(page, 'Enter');
  await nextFrames(page);
  const afterDupEnter = await evalBounded(page, () => ({
    lastScrollText: (window as any).scrollCalls.at(-1)?.text ?? null,
    activeText: document.activeElement?.textContent ?? null,
    tabIndex: document.activeElement?.getAttribute('tabindex') ?? null,
  }));
  assert.equal(afterDupEnter.lastScrollText, 'Visible duplicate id');
  assert.equal(afterDupEnter.activeText, 'Visible duplicate id');
  assert.equal(afterDupEnter.tabIndex, '-1');

  // (c) P3-1: appended heading transaction attached to a paragraph-only root edit still refreshes TOC.
  await evalBounded(page, () => {
    const ed = (window as any).editor;
    let applied = false;
    // Reuse ProseMirror Plugin via editor's existing plugin constructor to avoid extra imports in harness.
    const BasePlugin = ed.state.plugins[0].constructor;
    ed.registerPlugin(new BasePlugin({
      appendTransaction(transactions: any[], _oldState: any, newState: any) {
        if (applied || !transactions.some((tr: any) => tr.docChanged)) {
          return null;
        }
        let targetPos = -1;
        newState.doc.descendants((node: any, pos: number) => {
          if (node.type.name === 'heading' && node.textContent === 'Visible duplicate id') {
            targetPos = pos;
            return false;
          }
          return true;
        });
        if (targetPos < 0) {
          return null;
        }
        applied = true;
        return newState.tr.insertText(' (synced)', targetPos + 1 + 'Visible duplicate id'.length);
      },
    }));
    let topPos = -1;
    ed.state.doc.descendants((node: any, pos: number) => {
      if (node.type.name === 'paragraph' && node.attrs.id === 'p-top') {
        topPos = pos;
        return false;
      }
      return true;
    });
    ed.view.dispatch(ed.state.tr.insertText('!', topPos + 2));
  });
  await waitFor(
    nav.locator('button', { hasText: 'Visible duplicate id (synced)' }),
    undefined,
    'TOC refreshed from appended heading transaction',
  );
  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
});

for (const slashSpec of [
  {
    id: 'toc',
    query: '/toc',
    nodeType: 'tableOfContents',
    menuPattern: /Table of contents/,
    blockSelector: '[data-toc-nav]',
    allowTaskViewApi: false,
  },
  {
    id: 'tasks',
    query: '/tasks',
    nodeType: 'taskView',
    menuPattern: /^Tasks\b/,
    blockSelector: '[data-task-view]',
    allowTaskViewApi: true,
  },
] as const) {
  test(`mounted /${slashSpec.id} places cursor in text line below across doc end, before paragraph, and toggle contexts with single undo`, async (t) => {
    const { page, errors, outgoingRequests } = await openPage(t, {
      allowTaskViewApi: slashSpec.allowTaskViewApi,
    });

    const nodeText = (node: { content?: Array<{ text?: string }> } | undefined): string =>
      (node?.content ?? []).map((child) => child.text ?? '').join('');

    // 1. At the end of the document: creates empty paragraph below, typing "abc" keeps block intact.
    await evalBounded(page, () => {
      (window as any).mountLive({
        initialDoc: {
          type: 'doc',
          content: [{ type: 'paragraph', attrs: { id: 'p-end' } }],
        },
        editable: true,
      });
    });
    await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, `${slashSpec.id} end-of-doc mounted`);

    await click(page.locator('.ProseMirror > p').first(), `${slashSpec.id} focus end-of-doc paragraph`);
    await typeText(page, slashSpec.query);
    const endMenuItem = page.locator('.deft-menu-surface').getByRole('button', { name: slashSpec.menuPattern });
    await waitFor(endMenuItem, undefined, `${slashSpec.id} end-of-doc menu`);
    await pressKey(page, 'Enter');

    const blockEl = page.locator(slashSpec.blockSelector);
    await waitFor(blockEl, undefined, `${slashSpec.id} block inserted at end of doc`);
    const endSelection = await evalBounded(page, () => {
      const sel = (window as any).editor.state.selection;
      return {
        isNodeSelection: Boolean(sel.node),
        parentType: sel.$from.parent.type.name,
      };
    });
    assert.equal(endSelection.isNodeSelection, false, `${slashSpec.id} does not leave NodeSelection`);
    assert.equal(endSelection.parentType, 'paragraph', `${slashSpec.id} cursor sits in created paragraph`);

    await typeText(page, 'abc');
    await withTimeout(
      page.waitForFunction(
        (expectedType: string) => {
          const content = (window as any).readYDocJson().content ?? [];
          const secondText = (content[1]?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('');
          return content.length === 2 && content[0]?.type === expectedType && secondText === 'abc';
        },
        slashSpec.nodeType,
      ),
      BOUND_MS,
      `${slashSpec.id} typing abc below end-of-doc block`,
    );
    assert.equal(await countOf(blockEl), 1, `${slashSpec.id} block stays intact after typing abc`);

    // 2. Single undo step at end of document removes both inserted block and created trailing paragraph cleanly.
    await evalBounded(page, () => {
      (window as any).mountLive({
        initialDoc: {
          type: 'doc',
          content: [{ type: 'paragraph', attrs: { id: 'p-undo' } }],
        },
        editable: true,
      });
    });
    await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, `${slashSpec.id} undo doc mounted`);

    await click(page.locator('.ProseMirror > p').first(), `${slashSpec.id} focus undo paragraph`);
    await typeText(page, slashSpec.query);
    await waitFor(endMenuItem, undefined, `${slashSpec.id} undo menu`);
    await evalBounded(page, () => {
      (window as any).stopUndoCapture();
    });
    await pressKey(page, 'Enter');
    await waitFor(blockEl, undefined, `${slashSpec.id} undo block inserted`);
    const beforeUndoJson = await evalBounded(page, () => (window as any).readYDocJson());
    assert.equal(beforeUndoJson.content.length, 2);
    assert.equal(beforeUndoJson.content[0].type, slashSpec.nodeType);
    assert.equal(beforeUndoJson.content[1].type, 'paragraph');

    await pressKey(page, UNDO_KEY);
    await waitFor(blockEl, { state: 'detached' }, `${slashSpec.id} removed on single undo`);
    const afterUndoJson = await evalBounded(page, () => (window as any).readYDocJson());
    assert.equal(afterUndoJson.content.length, 1, `${slashSpec.id} single undo leaves no trailing empty paragraph`);
    assert.equal(afterUndoJson.content[0].type, 'paragraph');
    assert.equal(nodeText(afterUndoJson.content[0]), slashSpec.query);

    // 3. Before an existing paragraph: cursor moves into it without adding a blank line, typing works, single undo works.
    await evalBounded(page, () => {
      (window as any).mountLive({
        initialDoc: {
          type: 'doc',
          content: [
            { type: 'paragraph', attrs: { id: 'p-before' } },
            { type: 'paragraph', attrs: { id: 'p-after' }, content: [{ type: 'text', text: 'Existing' }] },
          ],
        },
        editable: true,
      });
    });
    await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, `${slashSpec.id} before-para mounted`);

    await click(page.locator('.ProseMirror > p').first(), `${slashSpec.id} focus first paragraph`);
    await typeText(page, slashSpec.query);
    await waitFor(endMenuItem, undefined, `${slashSpec.id} before-para menu`);
    await evalBounded(page, () => {
      (window as any).stopUndoCapture();
    });
    await pressKey(page, 'Enter');
    await waitFor(blockEl, undefined, `${slashSpec.id} block inserted before paragraph`);

    const beforeParaJson = await evalBounded(page, () => (window as any).readYDocJson());
    assert.equal(beforeParaJson.content.length, 2, `${slashSpec.id} inserts no extra blank line before existing paragraph`);
    assert.equal(beforeParaJson.content[0].type, slashSpec.nodeType);
    assert.equal(beforeParaJson.content[1].type, 'paragraph');
    assert.equal(nodeText(beforeParaJson.content[1]), 'Existing');

    await pressKey(page, UNDO_KEY);
    await waitFor(blockEl, { state: 'detached' }, `${slashSpec.id} before-para removed on single undo`);
    const afterBeforeParaUndo = await evalBounded(page, () => (window as any).readYDocJson());
    assert.equal(afterBeforeParaUndo.content.length, 2);
    assert.equal(nodeText(afterBeforeParaUndo.content[0]), slashSpec.query);
    assert.equal(nodeText(afterBeforeParaUndo.content[1]), 'Existing');

    // Re-insert before existing paragraph and type "abc" immediately.
    await evalBounded(page, () => {
      (window as any).mountLive({
        initialDoc: {
          type: 'doc',
          content: [
            { type: 'paragraph', attrs: { id: 'p-before-type' } },
            { type: 'paragraph', attrs: { id: 'p-after-type' }, content: [{ type: 'text', text: 'Existing' }] },
          ],
        },
        editable: true,
      });
    });
    await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, `${slashSpec.id} before-para type mounted`);
    await click(page.locator('.ProseMirror > p').first(), `${slashSpec.id} focus first paragraph for typing`);
    await typeText(page, slashSpec.query);
    await waitFor(endMenuItem, undefined, `${slashSpec.id} before-para type menu`);
    await pressKey(page, 'Enter');
    await waitFor(blockEl, undefined, `${slashSpec.id} before-para type block`);
    await typeText(page, 'abc');
    await withTimeout(
      page.waitForFunction(
        (expectedType: string) => {
          const content = (window as any).readYDocJson().content ?? [];
          const secondText = (content[1]?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('');
          return content.length === 2 && content[0]?.type === expectedType && secondText === 'abcExisting';
        },
        slashSpec.nodeType,
      ),
      BOUND_MS,
      `${slashSpec.id} typing abc into existing paragraph below`,
    );

    // 4. Inside an open toggle (detailsContent) at the end of the toggle.
    await evalBounded(page, () => {
      (window as any).mountLive({
        initialDoc: {
          type: 'doc',
          content: [
            {
              type: 'details',
              attrs: { id: 'toggle-end', open: true },
              content: [
                { type: 'detailsSummary', content: [{ type: 'text', text: 'Section' }] },
                {
                  type: 'detailsContent',
                  content: [{ type: 'paragraph', attrs: { id: 'p-toggle-end' } }],
                },
              ],
            },
          ],
        },
        editable: true,
      });
    });
    await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, `${slashSpec.id} toggle-end mounted`);
    const toggleEndPara = page.locator('[data-type="detailsContent"] p').first();
    await waitFor(toggleEndPara, undefined, `${slashSpec.id} toggle-end paragraph visible`);
    await click(toggleEndPara, `${slashSpec.id} focus toggle-end paragraph`);
    await typeText(page, slashSpec.query);
    await waitFor(endMenuItem, undefined, `${slashSpec.id} toggle-end menu`);
    await evalBounded(page, () => {
      (window as any).stopUndoCapture();
    });
    await pressKey(page, 'Enter');

    const toggleBlock = page.locator(`[data-type="detailsContent"] ${slashSpec.blockSelector}`);
    await waitFor(toggleBlock, undefined, `${slashSpec.id} block inserted at end of toggle`);
    const toggleEndBeforeUndo = await evalBounded(page, () => (window as any).readYDocJson().content[0].content[1]);
    assert.equal(toggleEndBeforeUndo.type, 'detailsContent');
    assert.equal(toggleEndBeforeUndo.content.length, 2);
    assert.equal(toggleEndBeforeUndo.content[0].type, slashSpec.nodeType);
    assert.equal(toggleEndBeforeUndo.content[1].type, 'paragraph');

    await pressKey(page, UNDO_KEY);
    await waitFor(toggleBlock, { state: 'detached' }, `${slashSpec.id} toggle-end removed on single undo`);
    const toggleEndAfterUndo = await evalBounded(page, () => (window as any).readYDocJson().content[0].content[1]);
    assert.equal(toggleEndAfterUndo.content.length, 1);
    assert.equal(nodeText(toggleEndAfterUndo.content[0]), slashSpec.query);

    // Re-run at end of toggle and type "abc" into the created paragraph inside detailsContent.
    await evalBounded(page, () => {
      (window as any).mountLive({
        initialDoc: {
          type: 'doc',
          content: [
            {
              type: 'details',
              attrs: { id: 'toggle-end-type', open: true },
              content: [
                { type: 'detailsSummary', content: [{ type: 'text', text: 'Section' }] },
                {
                  type: 'detailsContent',
                  content: [{ type: 'paragraph', attrs: { id: 'p-toggle-end-type' } }],
                },
              ],
            },
          ],
        },
        editable: true,
      });
    });
    await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, `${slashSpec.id} toggle-end type mounted`);
    await waitFor(toggleEndPara, undefined, `${slashSpec.id} toggle-end type paragraph visible`);
    await click(toggleEndPara, `${slashSpec.id} focus toggle-end type paragraph`);
    await typeText(page, slashSpec.query);
    await waitFor(endMenuItem, undefined, `${slashSpec.id} toggle-end type menu`);
    await pressKey(page, 'Enter');
    await waitFor(toggleBlock, undefined, `${slashSpec.id} toggle-end type block`);
    await typeText(page, 'abc');
    await withTimeout(
      page.waitForFunction(
        (expectedType: string) => {
          const detailsContent = (window as any).readYDocJson().content?.[0]?.content?.[1];
          const items = detailsContent?.content ?? [];
          const secondText = (items[1]?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('');
          return items.length === 2 && items[0]?.type === expectedType && secondText === 'abc';
        },
        slashSpec.nodeType,
      ),
      BOUND_MS,
      `${slashSpec.id} typing abc at end of toggle`,
    );

    // 5. Inside an open toggle (detailsContent) before a following paragraph.
    await evalBounded(page, () => {
      (window as any).mountLive({
        initialDoc: {
          type: 'doc',
          content: [
            {
              type: 'details',
              attrs: { id: 'toggle-before', open: true },
              content: [
                { type: 'detailsSummary', content: [{ type: 'text', text: 'Section' }] },
                {
                  type: 'detailsContent',
                  content: [
                    { type: 'paragraph', attrs: { id: 'p-toggle-1' } },
                    { type: 'paragraph', attrs: { id: 'p-toggle-2' }, content: [{ type: 'text', text: 'Inside' }] },
                  ],
                },
              ],
            },
          ],
        },
        editable: true,
      });
    });
    await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, `${slashSpec.id} toggle-before mounted`);
    await waitFor(toggleEndPara, undefined, `${slashSpec.id} toggle-before paragraph visible`);
    await click(toggleEndPara, `${slashSpec.id} focus toggle-before paragraph`);
    await typeText(page, slashSpec.query);
    await waitFor(endMenuItem, undefined, `${slashSpec.id} toggle-before menu`);
    await evalBounded(page, () => {
      (window as any).stopUndoCapture();
    });
    await pressKey(page, 'Enter');
    await waitFor(toggleBlock, undefined, `${slashSpec.id} toggle-before block`);

    const toggleBeforeJson = await evalBounded(page, () => (window as any).readYDocJson().content[0].content[1]);
    assert.equal(toggleBeforeJson.content.length, 2, `${slashSpec.id} inserts no extra blank line inside toggle`);
    assert.equal(toggleBeforeJson.content[0].type, slashSpec.nodeType);
    assert.equal(nodeText(toggleBeforeJson.content[1]), 'Inside');

    await pressKey(page, UNDO_KEY);
    await waitFor(toggleBlock, { state: 'detached' }, `${slashSpec.id} toggle-before removed on single undo`);
    const toggleBeforeAfterUndo = await evalBounded(page, () => (window as any).readYDocJson().content[0].content[1]);
    assert.equal(toggleBeforeAfterUndo.content.length, 2);
    assert.equal(nodeText(toggleBeforeAfterUndo.content[0]), slashSpec.query);
    assert.equal(nodeText(toggleBeforeAfterUndo.content[1]), 'Inside');

    // Re-insert before paragraph inside toggle and type "abc".
    await evalBounded(page, () => {
      (window as any).mountLive({
        initialDoc: {
          type: 'doc',
          content: [
            {
              type: 'details',
              attrs: { id: 'toggle-before-type', open: true },
              content: [
                { type: 'detailsSummary', content: [{ type: 'text', text: 'Section' }] },
                {
                  type: 'detailsContent',
                  content: [
                    { type: 'paragraph', attrs: { id: 'p-toggle-t1' } },
                    { type: 'paragraph', attrs: { id: 'p-toggle-t2' }, content: [{ type: 'text', text: 'Inside' }] },
                  ],
                },
              ],
            },
          ],
        },
        editable: true,
      });
    });
    await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, `${slashSpec.id} toggle-before type mounted`);
    await waitFor(toggleEndPara, undefined, `${slashSpec.id} toggle-before type paragraph visible`);
    await click(toggleEndPara, `${slashSpec.id} focus toggle-before type paragraph`);
    await typeText(page, slashSpec.query);
    await waitFor(endMenuItem, undefined, `${slashSpec.id} toggle-before type menu`);
    await pressKey(page, 'Enter');
    await waitFor(toggleBlock, undefined, `${slashSpec.id} toggle-before type block`);
    await typeText(page, 'abc');
    await withTimeout(
      page.waitForFunction(
        (expectedType: string) => {
          const detailsContent = (window as any).readYDocJson().content?.[0]?.content?.[1];
          const items = detailsContent?.content ?? [];
          const secondText = (items[1]?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('');
          return items.length === 2 && items[0]?.type === expectedType && secondText === 'abcInside';
        },
        slashSpec.nodeType,
      ),
      BOUND_MS,
      `${slashSpec.id} typing abc into existing paragraph inside toggle`,
    );

    assert.deepEqual(outgoingRequests, []);
    assert.deepEqual(errors, []);
  });
}

test('mounted: deleting the focused heading moves keyboard focus to next, then previous, then list, without stealing editor focus', { timeout: 60_000 }, async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t);
  const nav = page.locator('[data-toc-nav]');
  const makeDoc = (headings: Array<[string, string]>) => ({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-focus-keep' } },
      { type: 'paragraph', attrs: { id: 'p-edit' }, content: [{ type: 'text', text: 'Body copy' }] },
      ...headings.map(([id, text]) => ({
        type: 'heading',
        attrs: { id, level: 2 },
        content: [{ type: 'text', text }],
      })),
    ],
  });

  await evalBounded(page, (initialDoc: any) => (window as any).mountLive({ initialDoc, editable: true }), makeDoc([
    ['h-a', 'Alpha'],
    ['h-b', 'Beta'],
    ['h-c', 'Gamma'],
  ]));
  await waitFor(nav.locator('button', { hasText: 'Gamma' }), undefined, 'initial three headings mounted');

  // 1. Focus middle entry (Beta); peer deletes Beta -> focus moves to next entry (Gamma).
  await focusEl(nav.locator('button', { hasText: 'Beta' }), 'focus middle entry Beta');
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc([
    ['h-a', 'Alpha'],
    ['h-c', 'Gamma'],
  ]));
  await page.waitForFunction(() => document.querySelectorAll('[data-toc-nav] button').length === 2);
  await nextFrames(page);
  const afterMiddle = await evalBounded(page, () => ({
    tag: document.activeElement?.tagName ?? null,
    text: document.activeElement?.textContent ?? null,
    inNav: Boolean(document.querySelector('[data-toc-nav]')?.contains(document.activeElement)),
  }));
  assert.deepEqual(afterMiddle, { tag: 'BUTTON', text: 'Gamma', inNav: true });

  // 2. Focus is on last entry (Gamma); peer deletes Gamma -> focus moves to previous entry (Alpha).
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc([
    ['h-a', 'Alpha'],
  ]));
  await page.waitForFunction(() => document.querySelectorAll('[data-toc-nav] button').length === 1);
  await nextFrames(page);
  const afterLast = await evalBounded(page, () => ({
    tag: document.activeElement?.tagName ?? null,
    text: document.activeElement?.textContent ?? null,
    inNav: Boolean(document.querySelector('[data-toc-nav]')?.contains(document.activeElement)),
  }));
  assert.deepEqual(afterLast, { tag: 'BUTTON', text: 'Alpha', inNav: true });

  // 3. Focus is on the only entry (Alpha); peer deletes Alpha -> focus moves to the list (<nav>).
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc([]));
  await page.waitForFunction(() => document.querySelectorAll('[data-toc-nav] button').length === 0);
  await nextFrames(page);
  const afterOnly = await evalBounded(page, () => ({
    isNav: document.activeElement === document.querySelector('[data-toc-nav]'),
  }));
  assert.equal(afterOnly.isNav, true, 'focus lands on the contents nav when no headings remain');
  await evalBounded(page, () => { (window as any).editor.commands.focus('start'); });
  await nextFrames(page);
  assert.equal(await nav.getAttribute('tabindex'), null, 'the list takes no focus from a click afterwards');

  // Several headings go at once, the focused one and one above it: the focus moves to the next entry that stays.
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc([
    ['h-f', 'Zeta'], ['h-g', 'Eta'], ['h-h', 'Theta'], ['h-i', 'Iota'],
  ]));
  await waitFor(nav.locator('button', { hasText: 'Iota' }), undefined, 'four headings');
  await focusEl(nav.locator('button').nth(1), 'focus the second entry');
  assert.equal(await evalBounded(page, () => document.activeElement?.textContent ?? null), 'Eta');
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc([
    ['h-h', 'Theta'], ['h-i', 'Iota'],
  ]));
  await page.waitForFunction(() => document.querySelectorAll('[data-toc-nav] button').length === 2);
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => document.activeElement?.textContent ?? null), 'Theta');

  // 4. Focus in the editor body: peer deletes a heading -> editor keeps focus.
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc([
    ['h-d', 'Delta'],
    ['h-e', 'Epsilon'],
  ]));
  await waitFor(nav.locator('button', { hasText: 'Epsilon' }), undefined, 're-added headings');
  await evalBounded(page, () => { (window as any).editor.commands.focus('start'); });
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => Boolean(document.querySelector('.ProseMirror')?.contains(document.activeElement)
    && !document.querySelector('[data-toc-nav]')?.contains(document.activeElement))), true, 'the editor has the focus before the change');
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc([
    ['h-e', 'Epsilon'],
  ]));
  await page.waitForFunction(() => document.querySelectorAll('[data-toc-nav] button').length === 1);
  await nextFrames(page);
  const inEditor = await evalBounded(page, () => ({
    inEditor: Boolean(document.querySelector('.ProseMirror')?.contains(document.activeElement)),
    inNav: Boolean(document.querySelector('[data-toc-nav]')?.contains(document.activeElement)),
  }));
  assert.deepEqual(inEditor, { inEditor: true, inNav: false });

  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
});

test('mounted: keyboard focus stays with its heading when entries move, and goes by the last of two quick changes', { timeout: 60_000 }, async (t) => {
  const { page, errors, outgoingRequests } = await openPage(t);
  const nav = page.locator('[data-toc-nav]');
  const makeDoc = (headings: Array<[string | null, string]>, above = 1) => ({
    type: 'doc',
    content: [
      { type: 'tableOfContents', attrs: { id: 'toc-focus-move' } },
      ...Array.from({ length: above }, (_, n) => ({ type: 'paragraph', attrs: { id: `p-${n}` }, content: [{ type: 'text', text: 'Body copy' }] })),
      { type: 'details', attrs: { id: 'fold', open: true }, content: [
        { type: 'detailsSummary', content: [{ type: 'text', text: 'Fold' }] },
        { type: 'detailsContent', content: [{ type: 'paragraph', attrs: { id: 'p-fold' }, content: [{ type: 'text', text: 'Inside' }] }] },
      ] },
      ...headings.map(([id, text]) => ({ type: 'heading', attrs: { id, level: 2 }, content: [{ type: 'text', text }] })),
    ],
  });
  const focused = () => evalBounded(page, () => {
    const inNav = document.querySelector('[data-toc-nav]')?.contains(document.activeElement);
    return inNav ? document.activeElement!.textContent : `outside: ${document.activeElement?.tagName}`;
  });
  // Both changes are read by the list before it is drawn again: a fold that changes its class is read at once.
  const applyBothBeforeOneRender = (first: any, second: any) => evalBounded(page, async ([one, two]: any) => {
    const nav = document.querySelector('[data-toc-nav]')!;
    const texts = () => [...nav.querySelectorAll('button')].map((el) => el.textContent).join();
    const before = texts();
    for (const [doc, mark] of [[one, 'mark-one'], [two, 'mark-two']]) {
      (window as any).applyPeerDoc(doc);
      document.querySelector('.deft-toggle')!.classList.add(mark);
      for (let n = 0; n < 5; n += 1) await Promise.resolve();
    }
    return texts() === before;
  }, [first, second]);

  const all: Array<[string, string]> = [['h-a', 'Alpha'], ['h-b', 'Beta'], ['h-c', 'Gamma'], ['h-d', 'Delta']];
  await evalBounded(page, (initialDoc: any) => (window as any).mountLive({ initialDoc, editable: true }), makeDoc(all));
  await waitFor(nav.locator('button', { hasText: 'Delta' }), undefined, 'four headings');

  // 1. The focused heading goes and comes back before the list is drawn: the focus never leaves it.
  await focusEl(nav.locator('button').nth(1), 'focus Beta');
  assert.equal(await applyBothBeforeOneRender(makeDoc(all.filter(([, text]) => text !== 'Beta')), makeDoc(all)), true, 'no render between the changes');
  await waitFramesMs(page, 220);
  const cameBack = await focused();

  // 2. The focused heading goes, then the one after it: the focus goes to the next one that is still there.
  await focusEl(nav.locator('button').nth(1), 'focus Beta again');
  assert.equal(await applyBothBeforeOneRender(makeDoc(all.filter(([, text]) => text !== 'Beta')), makeDoc([all[0]!, all[3]!])), true, 'no render between the changes');
  await waitFramesMs(page, 220);
  assert.deepEqual(await allTexts(nav.locator('button')), ['Alpha', 'Delta']);
  const bothWent = await focused();

  // 3. Headings that share an id are told apart by place: with more text above, the focus stays with the same heading.
  const twins: Array<[string, string]> = [['h-twin', 'First twin'], ['h-twin', 'Second twin'], ['h-z', 'Last']];
  await evalBounded(page, (initialDoc: any) => (window as any).mountLive({ initialDoc, editable: false }), makeDoc(twins));
  await waitFor(nav.locator('button', { hasText: 'Second twin' }), undefined, 'two headings with one id');
  await focusEl(nav.locator('button').nth(1), 'focus the second twin');
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc(twins, 2));
  await waitFramesMs(page, 220);
  const moved = await focused();

  // 4. Another heading takes the place of the focused one: the focus goes to the next one of the old entries.
  await focusEl(nav.locator('button').nth(0), 'focus the first twin');
  await evalBounded(page, (nextDoc: any) => (window as any).applyPeerDoc(nextDoc), makeDoc([[null, 'Newcomer'], ...twins.slice(1)], 2));
  await waitFramesMs(page, 220);
  assert.deepEqual(await allTexts(nav.locator('button')), ['Newcomer', 'Second twin', 'Last']);
  assert.deepEqual({ cameBack, bothWent, moved, replaced: await focused() }, { cameBack: 'Beta', bothWent: 'Delta', moved: 'Second twin', replaced: 'Second twin' });

  assert.deepEqual(outgoingRequests, []);
  assert.deepEqual(errors, []);
});
