import '../lib/editor/document-code-block.test';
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

let browser: any;
let css = '';
let colouringChunk = '';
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
        import { CopyByHand } from './src/components/copy-by-hand';
        import { dropCopyByHand } from './src/lib/copy-text';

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

        let setStateExternal = null;
        function Harness({ initial }) {
          const [state, setState] = useState(initial);
          setStateExternal = setState;
          return (
            <div style={{ padding: '0 20px', maxWidth: 600, margin: '0 auto' }}>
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
              {state.withCopyByHand && <CopyByHand />}
            </div>
          );
        }

        window.notices = [];
        window.sentUpdates = [];
        window.dropAccess = dropCopyByHand;

        window.mountLive = ({ initialDoc, lateDoc, editable = true, withCopyByHand = true }) => {
          window.editor = null;
          window.sentUpdates = [];
          const ydoc = new Y.Doc();
          ydoc.clientID = 11;
          if (initialDoc) {
            const seed = prosemirrorJSONToYDoc(getDocumentSchema(), initialDoc, 'default');
            Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed), 'peer');
            seed.destroy();
          }
          ydoc.on('update', (update, origin) => {
            if (origin !== 'peer') window.sentUpdates.push(update.length);
          });
          window.ydoc = ydoc;
          const provider = makeProvider(ydoc);
          root.render(<Harness key={Math.random()} initial={{ mode: 'live', ydoc, provider, editable, withCopyByHand }} />);
          window.deliverLate = () => {
            if (!lateDoc) return;
            const seed = prosemirrorJSONToYDoc(getDocumentSchema(), lateDoc, 'default');
            Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed), 'peer');
            seed.destroy();
          };
        };

        window.mountReadOnly = ({ content, withCopyByHand = true }) => {
          window.editor = null;
          root.render(<Harness key={Math.random()} initial={{ mode: 'read-only', content, withCopyByHand }} />);
        };

        window.setEditable = (editable) => {
          setStateExternal?.((prev) => ({ ...prev, editable }));
        };

        window.unmountEditor = () => {
          setStateExternal?.((prev) => ({ ...prev, mode: 'none' }));
        };

        window.readYDocJson = () => yDocToProsemirrorJSON(window.ydoc, 'default');

        window.applyPeerDoc = (nextDoc) => {
          const peer = new Y.Doc();
          peer.clientID = window.ydoc.clientID + 1;
          Y.applyUpdate(peer, Y.encodeStateAsUpdate(window.ydoc));
          const updates = [];
          peer.on('update', (update) => updates.push(update));
          const schema = getDocumentSchema();
          const fragment = peer.getXmlFragment('default');
          peer.transact(() => {
            updateYFragment(peer, fragment, schema.nodeFromJSON(nextDoc), { mapping: new Map(), isOMark: new Map() });
          });
          for (const update of updates) Y.applyUpdate(window.ydoc, update, 'peer');
          peer.destroy();
        };
      `,
    },
    entryNames: 'entry',
    chunkNames: 'chunk-[name]-[hash]',
    bundle: true,
    write: false,
    metafile: true,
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
    const base = path.basename(file.path);
    files.set(base, file.text);
    const rel = path.relative(web, file.path).replaceAll(path.sep, '/');
    const entryPoint = result.metafile.outputs[rel]?.entryPoint ?? '';
    if (entryPoint.endsWith('lib/editor/blocks/code-colouring.ts')) colouringChunk = base;
  }
  assert.ok(colouringChunk, 'code-colouring is emitted as its own lazy chunk');

  css = await appStyles(['src/components/documents', 'src/lib/editor']);
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(async () => { await browser?.close(); });

type ChunkMode = 'allow' | 'block' | 'hold';

async function openPage(
  t: any,
  opts: {
    chunkMode?: ChunkMode;
    theme?: 'light' | 'dark';
    viewport?: { width: number; height: number };
    clipboard?: 'succeed' | 'refuse';
  } = {},
) {
  const {
    chunkMode = 'allow',
    theme = 'light',
    viewport = { width: 1280, height: 800 },
    clipboard = 'succeed',
  } = opts;
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  t.after(() => context.close());

  await context.addInitScript('globalThis.__name = (value) => value; globalThis.process = { env: { NODE_ENV: "test" } };');
  await context.addInitScript((mode: string) => {
    const w = window as any;
    w.copiedTexts = [];
    w.scheduled2s = [];
    w.cleared2s = [];
    w.scheduled250 = [];
    w.cleared250 = [];
    const origSetTimeout = window.setTimeout.bind(window);
    const origClearTimeout = window.clearTimeout.bind(window);
    (window as any).setTimeout = (fn: TimerHandler, delay?: number, ...args: unknown[]) => {
      const id = origSetTimeout(fn, delay, ...args);
      if (delay === 2000) w.scheduled2s.push(id);
      if (delay === 250) w.scheduled250.push(id);
      return id;
    };
    (window as any).clearTimeout = (id?: number) => {
      if (typeof id === 'number' && w.scheduled2s.includes(id)) w.cleared2s.push(id);
      if (typeof id === 'number' && w.scheduled250.includes(id)) w.cleared250.push(id);
      return origClearTimeout(id);
    };
    if (mode === 'succeed') {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => { w.copiedTexts.push(text); },
        },
      });
    } else {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      document.execCommand = () => false;
    }
  }, clipboard);

  const page = await context.newPage();
  page.setDefaultTimeout(BOUND_MS);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));

  const chunks: string[] = [];
  const chunkListeners = new Set<() => void>();
  let releaseChunk = () => {};
  const chunkGate = new Promise<void>((resolve) => { releaseChunk = resolve; });
  t.after(() => releaseChunk());

  const waitForChunks = (count: number, label: string): Promise<void> => {
    if (chunks.length >= count) return Promise.resolve();
    let onChunk = () => {};
    const ready = new Promise<void>((resolve) => {
      onChunk = () => { if (chunks.length >= count) resolve(); };
      chunkListeners.add(onChunk);
    });
    return withTimeout(ready, BOUND_MS, label).finally(() => {
      chunkListeners.delete(onChunk);
    });
  };

  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/d/doc-1') {
      const html = appHtml({ theme, css }).replace('</body>', '<script type="module" src="/entry.js"></script></body>');
      return route.fulfill({ contentType: 'text/html', body: html });
    }
    const name = path.basename(url.pathname);
    const body = files.get(name);
    if (!body) return route.fulfill({ status: 404, body: '' });
    if (name === colouringChunk) {
      chunks.push(name);
      for (const notify of chunkListeners) notify();
      if (chunkMode === 'block') return route.fulfill({ status: 404, body: '' });
      if (chunkMode === 'hold') await withTimeout(chunkGate, BOUND_MS, 'chunk gate').catch(() => {});
    }
    return route.fulfill({ contentType: 'text/javascript', body }).catch(() => {});
  });

  await withTimeout(page.goto(`${ORIGIN}/d/doc-1`), BOUND_MS, 'goto harness page');
  await withTimeout(page.waitForFunction(() => typeof (window as any).mountLive === 'function'), BOUND_MS, 'harness ready');
  return { page, chunks, errors, releaseChunk, waitForChunks };
}

const nextFrames = (page: any) => evalBounded(
  page,
  () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
);

test('two code blocks: targeted language update, peer sync without write-back, and role downgrade to read-only', async (t) => {
  const { page, errors } = await openPage(t);
  const initialDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'Setup guide' }] },
      { type: 'codeBlock', attrs: { id: 'cb-1', language: 'plaintext' }, content: [{ type: 'text', text: 'const team = "Deft";\nreturn 42;' }] },
      { type: 'codeBlock', attrs: { id: 'cb-2', language: 'rust' }, content: [{ type: 'text', text: 'fn main() {}' }] },
    ],
  };

  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ lateDoc: doc, editable: true }), initialDoc);
  await withTimeout(page.waitForFunction(() => Boolean((window as any).editor)), BOUND_MS, 'editor mounted');
  await evalBounded(page, () => (window as any).deliverLate());

  const block1 = page.locator('[data-code-block][data-id="cb-1"]');
  const block2 = page.locator('[data-code-block][data-id="cb-2"]');
  await block1.waitFor();
  await block2.waitFor();
  await nextFrames(page);

  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0, 'late sync sends no writes');
  assert.equal(await block1.locator('[class^="hljs-"]').count(), 0, 'plaintext stays uncoloured');
  assert.equal(await block2.getByRole('button', { name: 'Code language' }).innerText(), 'Other');
  assert.equal(
    await evalBounded(page, () => (window as any).readYDocJson().content.find((n: any) => n.attrs?.id === 'cb-2')?.attrs?.language),
    'rust',
    'unknown language attribute stays untouched',
  );

  // Change only block 1 to JavaScript.
  await block1.getByRole('button', { name: 'Code language: Plain text' }).click();
  await page.getByRole('menuitemradio', { name: 'JavaScript', exact: true }).click();
  await block1.locator('.hljs-keyword').first().waitFor();

  assert.equal(await block1.locator('code').getAttribute('class'), 'language-javascript');
  assert.equal(await block2.locator('code').getAttribute('class'), 'language-rust');
  const afterLang = await evalBounded(page, () => (window as any).readYDocJson().content);
  assert.equal(afterLang.find((n: any) => n.attrs?.id === 'cb-1')?.attrs?.language, 'javascript');
  assert.equal(afterLang.find((n: any) => n.attrs?.id === 'cb-2')?.attrs?.language, 'rust');

  // Peer update changes block 2 without triggering local write-back, and preserves block 1 decorations.
  const sentBeforePeer = await evalBounded(page, () => (window as any).sentUpdates.length);
  await evalBounded(page, () => {
    const doc = (window as any).readYDocJson();
    const index = doc.content.findIndex((n: any) => n.attrs?.id === 'cb-2');
    doc.content[index] = {
      type: 'codeBlock',
      attrs: { id: 'cb-2', language: 'python' },
      content: [{ type: 'text', text: 'def run():\n    return 1' }],
    };
    (window as any).applyPeerDoc(doc);
  });
  await block2.getByRole('button', { name: 'Code language: Python' }).waitFor();
  await block2.locator('.hljs-keyword', { hasText: 'def' }).waitFor();
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), sentBeforePeer, 'peer update writes nothing back');
  assert.ok(await block1.locator('.hljs-keyword').count() > 0, 'block 1 keeps its decorations');

  // Role downgrade to read-only hides the selector, shows badges, and prevents writes.
  await evalBounded(page, () => (window as any).setEditable(false));
  await block1.getByRole('button', { name: /Code language/ }).waitFor({ state: 'detached' });
  await block2.getByRole('button', { name: /Code language/ }).waitFor({ state: 'detached' });
  assert.equal(await block1.locator('[data-code-language-badge]').innerText(), 'JavaScript');
  assert.equal(await block2.locator('[data-code-language-badge]').innerText(), 'Python');
  assert.equal(await block1.getByRole('button', { name: 'Copy code' }).count(), 1);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), sentBeforePeer);
  assert.deepEqual(errors, []);
});

test('syntax colouring loads lazily only when a code block exists, colours JS tokens, and tolerates blocked chunks', async (t) => {
  // 1. Lazy chunk only fetched once a code block exists.
  const held = await openPage(t, { chunkMode: 'hold' });
  await evalBounded(held.page, () => (window as any).mountLive({
    initialDoc: { type: 'doc', content: [{ type: 'paragraph', attrs: { id: 'p-only' }, content: [{ type: 'text', text: 'Setup guide' }] }] },
    editable: true,
  }));
  await held.page.getByText('Setup guide').waitFor();
  await nextFrames(held.page);
  assert.deepEqual(held.chunks, [], 'paragraphs-only document fetches no colouring chunk');

  await evalBounded(held.page, () => {
    const doc = (window as any).readYDocJson();
    doc.content.push({
      type: 'codeBlock',
      attrs: { id: 'cb-lazy', language: 'js' },
      content: [{ type: 'text', text: 'const team = "Deft";\nreturn 42;' }],
    });
    (window as any).applyPeerDoc(doc);
  });
  const block = held.page.locator('[data-code-block][data-id="cb-lazy"]');
  await block.waitFor();
  await held.waitForChunks(1, 'colouring chunk requested');
  assert.equal(await block.locator('[class^="hljs-"]').count(), 0, 'code renders plain until chunk resolves');
  assert.equal(await block.getByRole('button', { name: 'Code language: JavaScript' }).count(), 1, 'js alias displays as JavaScript');

  held.releaseChunk();
  await block.locator('.hljs-keyword').first().waitFor();
  await block.locator('.hljs-string').first().waitFor();
  await block.locator('.hljs-number').first().waitFor();
  assert.deepEqual(await block.locator('.hljs-keyword').allInnerTexts(), ['const', 'return']);
  assert.equal(await block.locator('.hljs-string').first().innerText(), '"Deft"');
  assert.equal(await block.locator('.hljs-number').first().innerText(), '42');
  assert.equal(await block.locator('code').getAttribute('class'), 'language-js');
  assert.deepEqual(held.errors, []);

  // 2. Read-only stored copy colours tokens, shows badge without menu, and appends zero trailing paragraphs.
  const ro = await openPage(t, { chunkMode: 'allow', theme: 'dark' });
  await evalBounded(ro.page, () => (window as any).mountReadOnly({
    content: {
      type: 'doc',
      content: [
        { type: 'codeBlock', attrs: { id: 'cb-ro', language: 'javascript' }, content: [{ type: 'text', text: 'const team = "Deft";\nreturn 42;' }] },
      ],
    },
  }));
  const roBlock = ro.page.locator('[data-code-block][data-id="cb-ro"]');
  await roBlock.locator('.hljs-keyword').first().waitFor();
  assert.equal(await roBlock.locator('[data-code-language-badge]').innerText(), 'JavaScript');
  assert.equal(await roBlock.getByRole('button', { name: /Code language/ }).count(), 0);
  assert.equal(await ro.page.locator('.ProseMirror > *').count(), 1, 'exact child count in read-only doc');
  assert.equal(await ro.page.locator('.ProseMirror > p').count(), 0, 'no trailing paragraph appended');
  assert.deepEqual(ro.errors, []);

  // 3. Blocked chunk load leaves text plain, stable, and editable with zero page errors.
  const blocked = await openPage(t, { chunkMode: 'block' });
  await evalBounded(blocked.page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [
        { type: 'codeBlock', attrs: { id: 'cb-fail', language: 'javascript' }, content: [{ type: 'text', text: 'const n = 1' }] },
      ],
    },
    editable: true,
  }));
  const failBlock = blocked.page.locator('[data-code-block][data-id="cb-fail"]');
  await failBlock.waitFor();
  await blocked.waitForChunks(2, 'blocked chunk retried once');
  assert.equal(await failBlock.locator('[class^="hljs-"]').count(), 0);
  await failBlock.locator('code').click();
  await blocked.page.keyboard.press('End');
  await blocked.page.keyboard.type(' + 2;');
  await withTimeout(
    blocked.page.waitForFunction(() => (window as any).editor?.getText().includes('const n = 1 + 2;')),
    BOUND_MS,
    'edited text after blocked chunk',
  );
  assert.deepEqual(blocked.errors, []);
});

test('non-string stored language attribute displays Other, preserves raw value, and highlights sibling JS block without errors', async (t) => {
  const { page, errors } = await openPage(t);
  const doc = {
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { id: 'cb-num', language: 42 }, content: [{ type: 'text', text: 'const x = 1;' }] },
      { type: 'codeBlock', attrs: { id: 'cb-js', language: 'javascript' }, content: [{ type: 'text', text: 'const team = "Deft";\nreturn 42;' }] },
    ],
  };

  await evalBounded(page, (initialDoc: unknown) => (window as any).mountLive({ initialDoc, editable: true }), doc);
  const numBlock = page.locator('[data-code-block][data-id="cb-num"]');
  const jsBlock = page.locator('[data-code-block][data-id="cb-js"]');
  await numBlock.waitFor();
  await jsBlock.locator('.hljs-keyword').first().waitFor();
  await nextFrames(page);

  assert.equal(await numBlock.getByRole('button', { name: 'Code language' }).innerText(), 'Other');
  assert.equal(await numBlock.locator('code').getAttribute('class'), null);
  assert.equal(await jsBlock.locator('.hljs-string').first().innerText(), '"Deft"');
  assert.equal(await jsBlock.locator('.hljs-number').first().innerText(), '42');
  assert.equal(
    await evalBounded(page, () => (window as any).readYDocJson().content.find((n: any) => n.attrs?.id === 'cb-num')?.attrs?.language),
    42,
  );
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), 0);
  assert.deepEqual(errors, []);
});

test('copy code preserves exact whitespace, resets 2s timer on re-click/unmount, respects manual copy, and announces failure', async (t) => {
  const snippet = '  const team = "Deft";\n\n\treturn 42;\n';
  const doc = {
    type: 'doc',
    content: [{ type: 'codeBlock', attrs: { id: 'cb-copy', language: 'javascript' }, content: [{ type: 'text', text: snippet }] }],
  };

  // 1. Success ('copied'): exact whitespace, 2s feedback, re-click timer reset, and unmount timer cleanup.
  const ok = await openPage(t, { clipboard: 'succeed' });
  await evalBounded(ok.page, (d: unknown) => (window as any).mountLive({ initialDoc: d, editable: true }), doc);
  const block = ok.page.locator('[data-code-block][data-id="cb-copy"]');
  await block.waitFor();

  await block.getByRole('button', { name: 'Copy code' }).click();
  await block.getByRole('button', { name: 'Copied' }).waitFor();
  assert.equal(await block.locator('[role="status"]').textContent(), 'Copied');
  assert.deepEqual(await evalBounded(ok.page, () => (window as any).copiedTexts), [snippet]);
  assert.equal(await evalBounded(ok.page, () => (window as any).sentUpdates.length), 0, 'copying writes nothing');
  const firstTimer = await evalBounded(ok.page, () => (window as any).scheduled2s[0]);
  assert.equal(typeof firstTimer, 'number');

  // Re-click clears prior 2s timer and starts a fresh one, which later reverts to Copy code.
  await block.getByRole('button', { name: 'Copied' }).click();
  await withTimeout(ok.page.waitForFunction(() => (window as any).scheduled2s.length === 2), BOUND_MS, 'second copy timer');
  assert.ok(await evalBounded(ok.page, (id: number) => (window as any).cleared2s.includes(id), firstTimer));
  await withTimeout(block.getByRole('button', { name: 'Copy code' }).waitFor({ timeout: 5000 }), 6000, 'copied reverts after 2s');

  // Unmount clears an active 2s timer cleanly.
  await block.getByRole('button', { name: 'Copy code' }).click();
  await block.getByRole('button', { name: 'Copied' }).waitFor();
  const activeTimer = await evalBounded(ok.page, () => (window as any).scheduled2s.at(-1));
  await evalBounded(ok.page, () => (window as any).unmountEditor());
  await block.waitFor({ state: 'detached' });
  assert.ok(await evalBounded(ok.page, (id: number) => (window as any).cleared2s.includes(id), activeTimer));
  assert.deepEqual(ok.errors, []);

  // 2. Refused with CopyByHand mounted ('shown'): dialog shows exact code, Copy button does NOT say Copied, revocation dismisses.
  const shown = await openPage(t, { clipboard: 'refuse' });
  await evalBounded(shown.page, (d: unknown) => (window as any).mountLive({ initialDoc: d, editable: true, withCopyByHand: true }), doc);
  const shownBlock = shown.page.locator('[data-code-block][data-id="cb-copy"]');
  await shownBlock.waitFor();
  await shownBlock.getByRole('button', { name: 'Copy code' }).click();
  const dialog = shown.page.getByRole('dialog', { name: 'Couldn’t copy' });
  await dialog.waitFor();
  assert.equal(await dialog.getByLabel('Text to copy').inputValue(), snippet);
  assert.equal(await shownBlock.getByRole('button', { name: 'Copy code' }).count(), 1);
  assert.equal(await shownBlock.getByRole('button', { name: 'Copied' }).count(), 0);
  assert.equal(await shownBlock.locator('[role="status"]').textContent(), '');
  await evalBounded(shown.page, () => (window as any).dropAccess());
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(shown.errors, []);

  // 3. Refused without CopyByHand ('failed'): polite live announcement and no Copied state.
  const failed = await openPage(t, { clipboard: 'refuse' });
  await evalBounded(failed.page, (d: unknown) => (window as any).mountLive({ initialDoc: d, editable: true, withCopyByHand: false }), doc);
  const failedBlock = failed.page.locator('[data-code-block][data-id="cb-copy"]');
  await failedBlock.waitFor();
  await failedBlock.getByRole('button', { name: 'Copy code' }).click();
  const status = failedBlock.locator('[role="status"][aria-live="polite"]');
  await withTimeout(
    failed.page.waitForFunction(() => document.querySelector('[data-code-block] [role="status"]')?.textContent === 'Couldn’t copy code'),
    BOUND_MS,
    'failed copy announcement',
  );
  assert.equal(await status.count(), 1);
  assert.equal(await failedBlock.getByRole('button', { name: 'Copied' }).count(), 0);
  assert.deepEqual(failed.errors, []);
});

test('phone width (390x844): 44px control row, horizontal scroll confined to code, bottom-sheet menu, print-hidden controls', async (t) => {
  const { page, errors } = await openPage(t, { viewport: { width: 390, height: 844 } });
  await evalBounded(page, () => (window as any).mountLive({
    initialDoc: {
      type: 'doc',
      content: [{
        type: 'codeBlock',
        attrs: { id: 'cb-wide', language: 'javascript' },
        content: [{ type: 'text', text: `const veryLongLine = "${'x'.repeat(120)}";` }],
      }],
    },
    editable: true,
  }));

  const block = page.locator('[data-code-block][data-id="cb-wide"]');
  const controls = block.locator('[data-code-block-controls]');
  await block.locator('.hljs-keyword').first().waitFor();

  assert.equal(await controls.getAttribute('contenteditable'), 'false');
  assert.notEqual(await controls.getAttribute('data-print-hide'), null);
  const rowBox = await controls.boundingBox();
  assert.ok(rowBox && rowBox.height >= 43.5, `phone control row should be >=44px tall: ${JSON.stringify(rowBox)}`);

  const scroll = await withTimeout(
    block.evaluate((el: HTMLElement) => {
      const bar = el.querySelector<HTMLElement>('[data-code-block-controls]')!;
      const pre = el.querySelector<HTMLElement>('pre')!;
      return {
        preScrolls: pre.scrollWidth > pre.clientWidth,
        barOverflows: bar.scrollWidth > bar.clientWidth + 1,
        pageOverflows: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    }),
    BOUND_MS,
    'measure scroll widths',
  );
  assert.deepEqual(scroll, { preScrolls: true, barOverflows: false, pageOverflows: false });

  await block.getByRole('button', { name: 'Code language: JavaScript' }).click();
  await page.getByRole('dialog', { name: 'Code language' }).waitFor();
  assert.deepEqual(errors, []);
});

test('peer replacement at the same position closes an open language menu and protects the replacement block', async (t) => {
  const { page, errors } = await openPage(t);
  const initialDoc = {
    type: 'doc',
    content: [
      { type: 'paragraph', attrs: { id: 'p-1' }, content: [{ type: 'text', text: 'Setup guide' }] },
      { type: 'codeBlock', attrs: { id: 'cb-1', language: 'plaintext' }, content: [{ type: 'text', text: 'const team = "Deft";' }] },
    ],
  };

  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ initialDoc: doc, editable: true }), initialDoc);
  const original = page.locator('[data-code-block][data-id="cb-1"]');
  await original.waitFor();

  await original.getByRole('button', { name: 'Code language: Plain text' }).click();
  const jsItem = page.getByRole('menuitemradio', { name: 'JavaScript', exact: true });
  await jsItem.waitFor();

  const sentBefore = await evalBounded(page, () => (window as any).sentUpdates.length);
  await evalBounded(page, () => {
    const doc = (window as any).readYDocJson();
    const index = doc.content.findIndex((n: any) => n.attrs?.id === 'cb-1');
    doc.content[index] = {
      type: 'codeBlock',
      attrs: { id: 'cb-replacement', language: 'python' },
      content: [{ type: 'text', text: 'def greet():\n    return 1' }],
    };
    (window as any).applyPeerDoc(doc);
  });

  await jsItem.waitFor({ state: 'detached' });
  const replacement = page.locator('[data-code-block][data-id="cb-replacement"]');
  await replacement.waitFor();
  await replacement.locator('.hljs-keyword', { hasText: 'def' }).waitFor();
  await nextFrames(page);

  assert.equal(
    await evalBounded(page, () => (window as any).readYDocJson().content.find((n: any) => n.attrs?.id === 'cb-replacement')?.attrs?.language),
    'python',
    'replacement block keeps python language',
  );
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), sentBefore, 'peer replacement sends zero local writes');

  await replacement.getByRole('button', { name: 'Code language: Python' }).click();
  await page.getByRole('menuitemradio', { name: 'TypeScript', exact: true }).click();
  await withTimeout(
    page.waitForFunction(
      () => (window as any).readYDocJson().content.find((n: any) => n.attrs?.id === 'cb-replacement')?.attrs?.language === 'typescript',
    ),
    BOUND_MS,
    'replacement block language updated to typescript',
  );
  assert.equal(await replacement.locator('code').getAttribute('class'), 'language-typescript');
  assert.deepEqual(errors, []);
});

test('deferred highlighting catches up without Yjs writes, respects cap, cleans timer on destroy, and avoids leaked spans', async (t) => {
  const { page, errors } = await openPage(t);
  const makeLines = (count: number) => Array.from({ length: count }, (_, i) => `const v${i} = ${i}; // line ${i}`).join('\n');
  const initialDoc = {
    type: 'doc',
    content: [
      { type: 'codeBlock', attrs: { id: 'cb-sib', language: 'javascript' }, content: [{ type: 'text', text: 'const keep = "ok";' }] },
      { type: 'codeBlock', attrs: { id: 'cb-tier2', language: 'javascript' }, content: [{ type: 'text', text: makeLines(300) }] },
      { type: 'codeBlock', attrs: { id: 'cb-tier3', language: 'javascript' }, content: [{ type: 'text', text: makeLines(2100) }] },
    ],
  };

  await evalBounded(page, (doc: unknown) => (window as any).mountLive({ initialDoc: doc, editable: true }), initialDoc);
  const sibBlock = page.locator('[data-code-block][data-id="cb-sib"]');
  const tier2Block = page.locator('[data-code-block][data-id="cb-tier2"]');
  const tier3Block = page.locator('[data-code-block][data-id="cb-tier3"]');
  await sibBlock.locator('.hljs-keyword').first().waitFor();
  await tier2Block.locator('.hljs-keyword').first().waitFor();
  await tier3Block.waitFor();
  await nextFrames(page);

  assert.equal(await tier3Block.locator('[class*="hljs-"]').count(), 0, 'tier 3 block stays uncoloured');

  // Typing inside Tier 2 defers colouring, keeps sibling coloured, catches up after rest without extra Yjs writes.
  await evalBounded(page, () => {
    const ed = (window as any).editor;
    const tier2Pos = ed.state.doc.child(0).nodeSize + 1;
    ed.commands.insertContentAt(tier2Pos, 'let deferredEdit = 1;\n');
  });
  await withTimeout(page.waitForFunction(() => (window as any).scheduled250.length >= 1), BOUND_MS, 'debounce scheduled');
  assert.ok(await sibBlock.locator('.hljs-keyword').count() > 0, 'sibling block keeps highlights while editing tier 2');
  const sentAfterType = await evalBounded(page, () => (window as any).sentUpdates.length);

  await tier2Block.locator('.hljs-keyword', { hasText: 'let' }).first().waitFor();
  await nextFrames(page);
  assert.equal(await evalBounded(page, () => (window as any).sentUpdates.length), sentAfterType, 'catch-up flush sends zero Yjs writes');

  // Immediate language change on Tier 2 updates decorations without waiting for debounce.
  const scheduledBeforeLang = await evalBounded(page, () => (window as any).scheduled250.length);
  await tier2Block.getByRole('button', { name: 'Code language: JavaScript' }).click();
  await page.getByRole('menuitemradio', { name: 'Plain text', exact: true }).click();
  await withTimeout(
    page.waitForFunction(() => document.querySelectorAll('[data-code-block][data-id="cb-tier2"] [class*="hljs-"]').length === 0),
    BOUND_MS,
    'tier 2 cleared immediately on plaintext switch',
  );
  assert.equal(await evalBounded(page, () => (window as any).scheduled250.length), scheduledBeforeLang);

  await tier2Block.getByRole('button', { name: 'Code language: Plain text' }).click();
  await page.getByRole('menuitemradio', { name: 'JavaScript', exact: true }).click();
  await tier2Block.locator('.hljs-keyword', { hasText: 'let' }).first().waitFor();
  assert.equal(await evalBounded(page, () => (window as any).scheduled250.length), scheduledBeforeLang);

  // Replacing a code block's content with identical text preserves rendered hljs spans.
  await evalBounded(page, () => {
    const ed = (window as any).editor;
    const firstBlock = ed.state.doc.child(0);
    const sameText = firstBlock.textContent;
    const tr = ed.state.tr.replaceWith(1, firstBlock.nodeSize - 1, ed.state.schema.text(sameText));
    ed.view.dispatch(tr);
  });
  await sibBlock.locator('.hljs-keyword', { hasText: 'const' }).first().waitFor();
  await sibBlock.locator('.hljs-string', { hasText: '"ok"' }).first().waitFor();

  // Converting sibling code block to paragraph leaks zero hljs-* spans in DOM.
  await evalBounded(page, () => {
    const ed = (window as any).editor;
    ed.chain().focus().setTextSelection(2).toggleCodeBlock().run();
  });
  await sibBlock.waitFor({ state: 'detached' });
  const leakedInParagraph = await evalBounded(page, () => {
    const firstParagraph = document.querySelector('.ProseMirror > p');
    return firstParagraph ? firstParagraph.querySelectorAll('[class*="hljs-"]').length : -1;
  });
  assert.equal(leakedInParagraph, 0, 'converted paragraph has zero leaked hljs spans');

  // Editor unmount clears any pending deferred highlight timer cleanly with zero page errors.
  await evalBounded(page, () => {
    const ed = (window as any).editor;
    const tier2Pos = ed.state.doc.child(0).nodeSize + 1;
    ed.commands.insertContentAt(tier2Pos, 'const pendingTearDown = 2;\n');
  });
  await withTimeout(
    page.waitForFunction((prev: number) => (window as any).scheduled250.length > prev, scheduledBeforeLang),
    BOUND_MS,
    'pending timer scheduled before unmount',
  );
  const pendingTimer = await evalBounded(page, () => (window as any).scheduled250.at(-1));
  await evalBounded(page, () => (window as any).unmountEditor());
  await tier2Block.waitFor({ state: 'detached' });
  assert.ok(await evalBounded(page, (id: number) => (window as any).cleared250.includes(id), pendingTimer));
  assert.deepEqual(errors, []);
});
