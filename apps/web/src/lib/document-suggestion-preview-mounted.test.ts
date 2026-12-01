import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as Y from 'yjs';
import { jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// A suggested edit shown in place in the real, mounted live editor (DOCS-UI
// U5, plan review P2; U6 adds the page cases). Chromium runs the editor
// through document-lazy.tsx with a real createDocumentProvider session bound
// to a Hocuspocus server the test plays (as document-agent-highlights-mounted
// does): Collaboration, the Yjs binding, the live UniqueID filter, the undo
// manager and the suggestion preview plugin.
//
// The preview is decorations only. After every preview action (open, toggle,
// switch, close) the test checks `same()`:
// (1) the editor sent no update with content;
// (2) the server's document is what it was before the action;
// (3) the editor's JSON equals the server's;
// (4) the top-level block ids are unchanged;
// (5) no widget text ("+", "Suggested change", "New", a proposal) is in either.
// It also types (in a plain block and a decorated one), takes a remote edit,
// undoes and redoes (the preview never enters the undo history), and unmounts
// with a preview open.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useParams = () => ({ documentId: "doc1" }); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams(window.location.search);',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/dynamic': "import { createElement, lazy, Suspense } from 'react'; export default function dynamic(load, options = {}) { const Lazy = lazy(() => load().then((m) => ({ default: m && m.default ? m.default : m }))); return function Dynamic(props) { return createElement(Suspense, { fallback: options.loading ? createElement(options.loading) : null }, createElement(Lazy, props)); }; }",
};

const token = (claims: Record<string, string>) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

/**
 * The editor harness (U5): LazyDocumentEditor over a real createDocumentProvider session for doc1, mounted once the
 * session is live (as the document page does), with a fixed names map.
 * - window.__deftPreview(model | null) re-renders with that `suggestionPreview` (`selected` given as an array);
 * - window.__deftEditorJson() is editor.getJSON(), through `onEditor`;
 * - window.__deftUnmount() unmounts the editor.
 */
const EDITOR_HARNESS = (lazy: string, provider: string) => `import { createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyDocumentEditor } from ${JSON.stringify(lazy)};
import { createDocumentProvider } from ${JSON.stringify(provider)};
let status = 'connecting';
const listeners = new Set();
const session = createDocumentProvider({ documentId: 'doc1', onStatus: (next) => { status = next; listeners.forEach((l) => l(next)); } });
const names = new Map([['viewer', 'Viewer'], ['u-sam', 'Sam Lee']]);
const user = { id: 'viewer', color: '#2563eb' };
let editor = null;
window.__deftEditorJson = () => (editor ? editor.getJSON() : null);function Harness() {
  const [live, setLive] = useState(status === 'live');
  const [model, setModel] = useState(null);
  const [mounted, setMounted] = useState(true);
  useEffect(() => {
    const listener = (next) => { if (next === 'live') setLive(true); };
    listeners.add(listener);
    window.__deftPreview = (next) => setModel(next ? { ...next, selected: new Set(next.selected) } : null);
    window.__deftUnmount = () => setMounted(false);
    return () => { listeners.delete(listener); };
  }, []);
  if (!live || !mounted) return null;
  return createElement(LazyDocumentEditor, {
    documentId: 'doc1', provider: session.provider, ydoc: session.ydoc, user, names, editable: true, onNotice: () => {},
    suggestionPreview: model, onEditor: (e) => { editor = e; },
  });
}
createRoot(document.getElementById('root')).render(createElement(Harness));`;

const bundled = new Map<string, string>();
async function bundle(contents: string): Promise<string> {
  const hit = bundled.get(contents);
  if (hit) return hit;
  const result = await build({
    stdin: { contents, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    define: {
      'process.env.NODE_ENV': '"test"',
      'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN),
      'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const text = result.outputFiles[0].text as string;
  bundled.set(contents, text);
  return text;
}

// --- Hocuspocus frames (lib0 encoding), for playing the /collab server (as document-agent-highlights-mounted.test.ts) ---

function varUint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return out;
}
const concat = (...parts: Array<number[] | Uint8Array>) => Buffer.concat(parts.map((part) => Buffer.from(part)));
const varBytes = (bytes: Uint8Array) => concat(varUint(bytes.length), bytes);
const varString = (s: string) => varBytes(new TextEncoder().encode(s));
function readVarUint(bytes: Uint8Array, at: { pos: number }): number {
  let value = 0;
  let shift = 0;
  for (;;) {
    const byte = bytes[at.pos++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return value;
    shift += 7;
  }
}
function readVarString(bytes: Uint8Array, at: { pos: number }): string {
  const length = readVarUint(bytes, at);
  const text = new TextDecoder().decode(bytes.subarray(at.pos, at.pos + length));
  at.pos += length;
  return text;
}
const frames = {
  authenticated: (name: string) => concat(varString(name), [2], [2], varString('read-write')),
  syncStep2: (name: string, update: Uint8Array) => concat(varString(name), [0], [1], varBytes(update)),
  update: (name: string, update: Uint8Array) => concat(varString(name), [0], [2], varBytes(update)),
};

/** Whether a Yjs update changes anything (new items or deletions). */
function hasContent(update: Uint8Array): boolean {
  const decoded = Y.decodeUpdate(update);
  return decoded.structs.length > 0 || decoded.ds.clients.size > 0;
}

/**
 * Plays /collab with read-write scope: sends the document on the client's first sync step and every later
 * server-side change. Every update the client sends with any content is recorded, then applied as the server would.
 */
async function playCollab(tab: any, doc: Y.Doc, outbound: Uint8Array[]) {
  await tab.routeWebSocket(/\/collab$/, (ws: any) => {
    const name = 'doc:doc1';
    const onUpdate = (update: Uint8Array, origin: unknown) => { if (origin !== ws) ws.send(frames.update(name, update)); };
    doc.on('update', onUpdate);
    ws.onClose(() => doc.off('update', onUpdate));
    ws.onMessage((message: string | Buffer) => {
      if (typeof message === 'string') return;
      const bytes = new Uint8Array(message);
      const at = { pos: 0 };
      readVarString(bytes, at);
      const type = readVarUint(bytes, at);
      if (type === 2) ws.send(frames.authenticated(name));
      if (type !== 0) return;
      const step = readVarUint(bytes, at);
      if (step === 0) {
        ws.send(frames.syncStep2(name, Y.encodeStateAsUpdate(doc)));
        return;
      }
      const length = readVarUint(bytes, at);
      const update = bytes.slice(at.pos, at.pos + length);
      if (hasContent(update)) outbound.push(update);
      Y.applyUpdate(doc, update, ws);
    });
  });
}

/** The browser clock's start (Playwright fakes Date and timers; time flows); any fixed time works. */
const CLOCK_START = new Date('2026-12-01T10:00:00Z');

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string };
const paragraph = (id: string, text: string): Json => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const TEXT: Record<string, string> = { a: 'Alpha line', b: 'Bravo line', c: 'Charlie line', d: 'Delta line', e: 'Echo line', f: 'Foxtrot line' };

/** The server's copy: six paragraphs, a to f, each with its id, and the document's deft_meta map. */
function serverDoc(): Y.Doc {
  const doc = jsonToYDoc({ type: 'doc', content: Object.entries(TEXT).map(([id, text]) => paragraph(id, text)) } as never);
  doc.getMap('deft_meta').set('agent_highlights', []);
  return doc;
}

const MODEL_A = {
  blocks: [
    { block_id: 'b', before: paragraph('b', TEXT.b!), after: paragraph('b', 'Bravo proposed'), conflict: false, previous_block_id: 'a' },
    { block_id: 'd', before: paragraph('d', TEXT.d!), after: null, conflict: false, previous_block_id: null },
    { block_id: 'n1', before: null, after: paragraph('n1', 'November proposed'), conflict: false, previous_block_id: 'e' },
  ],
  selected: ['b', 'd', 'n1'],
  activeIndex: null,
};
const MODEL_C = {
  blocks: [{ block_id: 'f', before: paragraph('f', TEXT.f!), after: paragraph('f', 'Foxtrot proposed'), conflict: true, previous_block_id: 'e' }],
  selected: ['f'],
  activeIndex: 1,
};

/** Text that only the preview's widgets draw: none of it may ever reach the document. */
const WIDGET_TEXT = /Suggested change|proposed|Changed since|Removed|\bNew\b|\+/;

const topIds = (json: Json) => (json.content ?? []).map((block) => block.attrs?.id);

test('mounted: a suggested edit is drawn in place, and never changes the document, its Yjs state or the undo history', async () => {
  const css = await appStyles(['src/components/documents', 'src/lib/editor', 'src/app/(app)/d']);
  const harness = await bundle(EDITOR_HARNESS(path.join(web, 'src/components/documents/document-lazy.tsx'), path.join(web, 'src/lib/collab-provider.ts')));
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const doc = serverDoc();
    const outbound: Uint8Array[] = [];
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.clock.install({ time: CLOCK_START });
    const tab = await context.newPage();
    tab.setDefaultTimeout(8000);
    const errors: string[] = [];
    tab.on('pageerror', (error: Error) => errors.push(error.message));
    await tab.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      if (url.origin === ORIGIN && url.pathname === '/editor') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
      return route.abort();
    });
    await playCollab(tab, doc, outbound);
    await tab.goto(`${ORIGIN}/editor`);
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    await tab.addScriptTag({ content: harness });
    await tab.getByText(TEXT.f!).waitFor();
    await tab.waitForFunction(() => (window as any).__deftEditorJson?.() !== null && typeof (window as any).__deftPreview === 'function');

    const editorJson = async (): Promise<Json> => tab.evaluate(() => (window as any).__deftEditorJson());
    const preview = async (model: unknown) => { await tab.evaluate((m: unknown) => (window as any).__deftPreview(m), model); };
    // Let anything the editor would send arrive before reading what it sent.
    const settle = () => tab.waitForTimeout(400);
    /** What is drawn at the top level of the document, in order: blocks by id, widgets by kind and number. */
    const drawn = async (): Promise<string[]> => tab.locator('.ProseMirror').evaluate((root: Element) => Array.from(root.children)
      .map((el) => {
        const index = el.getAttribute('data-suggestion-index');
        if (el.classList.contains('deft-sg-marker')) return `marker${index}`;
        if (el.classList.contains('deft-sg-new')) return `new${index}`;
        return el.getAttribute('data-id') ?? '';
      }).filter(Boolean));
    const classOf = async (selector: string) => tab.locator(selector).evaluate((el: Element) => el.className);

    /** The P2 invariant, after a preview action: see the header. */
    async function same(step: string, since: number, server: Json) {
      await settle();
      assert.equal(outbound.length, since, `${step}: the editor sent ${outbound.length - since} update(s) with content`);
      const now = yDocToJson(doc) as Json;
      assert.deepEqual(now, server, `${step}: the server's document is unchanged`);
      const shown = await editorJson();
      assert.deepEqual(shown, now, `${step}: the editor holds the server's document`);
      assert.deepEqual(topIds(shown), topIds(server), `${step}: the block ids are unchanged`);
      assert.doesNotMatch(JSON.stringify(now), WIDGET_TEXT, `${step}: no widget text in the server's document`);
      assert.doesNotMatch(JSON.stringify(shown), WIDGET_TEXT, `${step}: no widget text in the editor's document`);
    }

    const initial = yDocToJson(doc) as Json;
    assert.deepEqual(topIds(initial), ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.deepEqual(await editorJson(), initial);
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0, 'no review: nothing drawn');

    // (a) Open: changed b, removed d, new n1 after e: 3 markers, 2 proposals, 1 removed block, in document order.
    await preview(MODEL_A);
    await tab.locator('.deft-sg-marker').nth(2).waitFor();
    assert.equal(await tab.locator('.deft-sg-marker').count(), 3);
    assert.equal(await tab.locator('.deft-sg-new').count(), 2);
    assert.equal(await tab.locator('.deft-sg-removed').count(), 1);
    assert.deepEqual(await drawn(), ['a', 'marker1', 'b', 'new1', 'c', 'marker2', 'd', 'e', 'marker3', 'new3', 'f']);
    assert.match(await classOf('.ProseMirror > [data-id="b"]'), /\bdeft-sg-old\b/);
    const shownText = (el: Element) => Array.from(el.childNodes)
      .filter((node) => !(node instanceof Element && node.classList.contains('sr-only'))).map((node) => node.textContent).join('');
    assert.equal(await tab.locator('.deft-sg-marker[data-suggestion-index="2"]').evaluate(shownText), '2Removed');
    assert.equal(await tab.locator('.deft-sg-marker[data-suggestion-index="1"]').evaluate(shownText), '1', 'a plain change: the number only');
    assert.equal(await tab.locator('.deft-sg-marker[data-suggestion-index="1"] .sr-only').textContent(), 'Suggested change 1 of 3');
    assert.equal(await tab.locator('.deft-sg-new[data-suggestion-index="3"]').textContent(), 'November proposed');
    for (const widget of await tab.locator('.deft-sg-marker, .deft-sg-new').all()) {
      assert.equal(await widget.getAttribute('contenteditable'), 'false');
      assert.equal(await widget.evaluate((el: Element) => getComputedStyle(el).pointerEvents), 'none');
    }
    await same('open', 0, initial);

    // (b) Toggle: untick b, then tick it again.
    await preview({ ...MODEL_A, selected: ['d', 'n1'] });
    await tab.locator('.deft-sg-new--off[data-suggestion-index="1"]').waitFor();
    assert.match(await classOf('.ProseMirror > [data-id="b"]'), /\bdeft-sg-old--keep\b/);
    await same('untick', 0, initial);
    await preview(MODEL_A);
    await tab.locator('.deft-sg-new--off').waitFor({ state: 'detached' });
    assert.doesNotMatch(await classOf('.ProseMirror > [data-id="b"]'), /deft-sg-old--keep/);
    await same('tick', 0, initial);

    // (c) Switch to another review touching only f (changed since): only f's decorations remain.
    await preview(MODEL_C);
    await tab.locator('.deft-sg-removed').waitFor({ state: 'detached' });
    assert.deepEqual(await drawn(), ['a', 'b', 'c', 'd', 'e', 'marker1', 'f', 'new1']);
    assert.equal(await tab.locator('.deft-sg-old').count(), 1);
    assert.match(await classOf('.ProseMirror > [data-id="f"]'), /\bdeft-sg-conflict\b/);
    assert.match(await tab.locator('.deft-sg-marker').innerText(), /Changed since the suggestion/);
    assert.match(await classOf('.deft-sg-marker'), /\bdeft-sg-marker--pulse\b/);
    await same('switch', 0, initial);

    // (d) Close: nothing drawn.
    await preview(null);
    await tab.locator('.deft-sg-marker').waitFor({ state: 'detached' });
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0);
    await same('close', 0, initial);

    // (e) Local typing while the preview shows: only the typed "Q" goes out.
    await preview(MODEL_A);
    await tab.locator('.deft-sg-marker').nth(2).waitFor();
    await same('reopen', 0, initial);
    const beforeTyping = Y.encodeStateAsUpdate(doc);
    await tab.locator('.ProseMirror > [data-id="a"]').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type('Q');
    await tab.getByText(`${TEXT.a}Q`).waitFor();
    await settle();
    const withQ = structuredClone(initial);
    withQ.content![0]!.content![0]!.text = `${TEXT.a}Q`;
    assert.ok(outbound.length > 0, 'the typing went out');
    assert.deepEqual(yDocToJson(doc), withQ, 'the server has exactly the typed "Q"');
    const replay = new Y.Doc();
    Y.applyUpdate(replay, beforeTyping);
    for (const update of outbound) Y.applyUpdate(replay, update);
    assert.deepEqual(yDocToJson(replay), withQ, 'the updates sent carry exactly the "Q"');
    assert.deepEqual(await editorJson(), withQ);
    assert.equal(await tab.locator('.deft-sg-marker').count(), 3, 'the preview is still drawn');
    // Separate undo steps for Q and R (the undo manager joins changes within 500 ms).
    await tab.waitForTimeout(800);

    // (f) Typing inside a decorated block: "R" in b goes to the server; b keeps its decorations; no widget text goes in.
    let sent = outbound.length;
    await tab.locator('.ProseMirror > [data-id="b"]').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type('R');
    await tab.getByText(`${TEXT.b}R`).waitFor();
    await settle();
    assert.ok(outbound.length > sent, 'the typing went out');
    const withQR = structuredClone(withQ);
    withQR.content![1]!.content![0]!.text = `${TEXT.b}R`;
    assert.deepEqual(yDocToJson(doc), withQR);
    assert.deepEqual(await editorJson(), withQR);
    assert.match(await classOf('.ProseMirror > [data-id="b"]'), /\bdeft-sg-old\b/);
    assert.equal(await tab.locator('.ProseMirror > [data-id="b"]').evaluate((el: Element) => el.previousElementSibling?.getAttribute('data-suggestion-index')), '1');
    assert.doesNotMatch(JSON.stringify(yDocToJson(doc)), WIDGET_TEXT);

    // (g) A remote edit while the preview shows: z goes in before b, c's text changes.
    sent = outbound.length;
    const edited = structuredClone(withQR);
    edited.content!.splice(1, 0, paragraph('z', 'Zulu line'));
    edited.content![3]!.content![0]!.text = 'Charlie line, edited elsewhere';
    // In canonical form (every attribute present), as yDocToJson and getJSON give it.
    const remote = yDocToJson(jsonToYDoc(edited as never)) as Json;
    // As another person's editor makes it: a new paragraph's items, and text typed at the end of c. (Replacing the
    // document with applyJsonToYDoc would reconcile b in place, taking the typed "R" with it, so there'd be nothing
    // left for (h) to undo.)
    const fragment = doc.getXmlFragment('default');
    doc.transact(() => {
      const z = new Y.XmlElement('paragraph');
      z.setAttribute('id', 'z');
      const zText = new Y.XmlText();
      zText.insert(0, 'Zulu line');
      z.insert(0, [zText]);
      fragment.insert(1, [z]);
      const cText = (fragment.get(3) as Y.XmlElement).get(0) as Y.XmlText;
      cText.insert(cText.length, ', edited elsewhere');
    });
    await tab.getByText('Charlie line, edited elsewhere').waitFor();
    await tab.getByText('Zulu line').waitFor();
    await settle();
    assert.equal(outbound.length, sent, 'a remote edit sends nothing back');
    assert.deepEqual(yDocToJson(doc), remote);
    assert.deepEqual(await editorJson(), remote);
    assert.deepEqual(await drawn(), ['a', 'z', 'marker1', 'b', 'new1', 'c', 'marker2', 'd', 'e', 'marker3', 'new3', 'f']);

    // (h) Undo and redo: R, then Q, then nothing (the preview actions aren't in the history); redo brings Q back.
    const remoteWithQ = structuredClone(remote);
    remoteWithQ.content![2]!.content![0]!.text = TEXT.b!;
    const remoteOnly = structuredClone(remoteWithQ);
    remoteOnly.content![0]!.content![0]!.text = TEXT.a!;
    await tab.keyboard.press('Control+z');
    await tab.getByText(`${TEXT.b}R`).waitFor({ state: 'detached' });
    await settle();
    assert.deepEqual(yDocToJson(doc), remoteWithQ, 'undo takes back the R');
    await tab.keyboard.press('Control+z');
    await tab.getByText(`${TEXT.a}Q`).waitFor({ state: 'detached' });
    await settle();
    assert.deepEqual(yDocToJson(doc), remoteOnly, 'undo takes back the Q, and keeps the remote edit');
    assert.deepEqual(await editorJson(), remoteOnly);
    sent = outbound.length;
    await tab.keyboard.press('Control+z');
    await same('undo with nothing left', sent, remoteOnly);
    assert.equal(await tab.locator('.deft-sg-marker').count(), 3, 'the preview is still drawn');
    await tab.keyboard.press('Control+Shift+z');
    await tab.getByText(`${TEXT.a}Q`).waitFor();
    await settle();
    assert.deepEqual(yDocToJson(doc), remoteWithQ, 'redo brings the Q back');
    assert.deepEqual(await editorJson(), remoteWithQ);

    // Refusal cleanup: the review can't be read any more (a 403 or 404, or applying it was refused), so the page drops
    // it (U6 wires the page): nothing stays drawn, and dropping it changes nothing. Then it opens again for (i).
    sent = outbound.length;
    await preview(null);
    await tab.locator('.deft-sg-marker').first().waitFor({ state: 'detached' });
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0);
    await same('refusal cleanup', sent, remoteWithQ);
    await preview(MODEL_A);
    await tab.locator('.deft-sg-marker').nth(2).waitFor();
    await same('open again', sent, remoteWithQ);

    // (i) Unmounting the editor with the preview open sends nothing.
    sent = outbound.length;
    const beforeUnmount = yDocToJson(doc);
    await tab.evaluate(() => (window as any).__deftUnmount());
    await tab.locator('.ProseMirror').waitFor({ state: 'detached' });
    await settle();
    assert.equal(outbound.length, sent, 'unmounting sends no update with content');
    assert.deepEqual(yDocToJson(doc), beforeUnmount);

    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});
