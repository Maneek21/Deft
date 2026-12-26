// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as Y from 'yjs';
import { jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { tapSize } from '../../test/mounted/tap-area';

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
//
// U6 adds the page harness: the real /d/[documentId] route, its review and
// the editor sharing one selection. At 1280 px: (a) open from the banner's
// "Review changes", (j) toggle, (k) activate a row (scroll and a 1.2 s pulse),
// (l) switch to ?review=s2, (m) close (the right panel is back), (n) a refusal
// that drops everything, cache included, (o) typing during review, and (p)
// accepting two of three. At 390 px with touch: (e) the bar and its list.
// `same()` holds after every preview action.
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
    // Polish3 r1: subscribe first, then read the status again. A sync between the first render's read and this
    // effect would otherwise be missed, and the harness would render nothing.
    if (status === 'live') setLive(true);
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

/**
 * The page harness (U6): the real /d/[documentId] route inside the real AuthProvider, with the navigable
 * next/navigation stub (test/mounted/next-navigation.tsx; route params through window.__deftTestParams, the URL
 * changed through window.__deftRouter).
 */
const PAGE_HARNESS = (page: string, auth: string) => `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import DocumentRoute from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
window.__deftTestParams = { documentId: 'doc1' };
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(DocumentRoute)));`;

const bundled = new Map<string, string>();
async function bundle(contents: string, navigable = false): Promise<string> {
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
        // The page harness reads and changes the URL: the navigable stub, not the one-line one.
        if (navigable) b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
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

/** The server's copy: six paragraphs, a to f, each with its id, and the document's deft_meta map (no highlights unless given). */
function serverDoc(highlights: unknown[] = []): Y.Doc {
  const doc = jsonToYDoc({ type: 'doc', content: Object.entries(TEXT).map(([id, text]) => paragraph(id, text)) } as never);
  doc.getMap('deft_meta').set('agent_highlights', highlights);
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
    // Fix round 1: an agent edited b and f a moment ago (their highlights last 30 minutes), so both carry the
    // agent-edit highlight and a suggestion at once.
    const until = new Date(CLOCK_START.getTime() + 30 * 60_000).toISOString();
    const doc = serverDoc([{ blockIds: ['b', 'f'], agentUserId: 'u-defty', askerUserId: 'u-sam', until }]);
    const outbound: Uint8Array[] = [];
    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 900 } });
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

    /** A token's computed value, through a probe element given `declaration`. */
    const computed = (declaration: string, property: 'backgroundColor' | 'boxShadow') => tab.evaluate(([value, name]: [string, string]) => {
      const probe = document.createElement('div');
      probe.style.cssText = value;
      document.body.append(probe);
      const out = (getComputedStyle(probe) as unknown as Record<string, string>)[name];
      probe.remove();
      return out;
    }, [declaration, property]);
    /** A block's tint and its box-shadow (since 170 no edge bar; a conflict's 1px line all round), once any transition (the highlight's 0.6 s) has ended. */
    const look = async (id: string) => {
      await tab.waitForTimeout(800);
      return tab.locator(`.ProseMirror > [data-id="${id}"]`).evaluate((el: Element) => {
        const style = getComputedStyle(el);
        return { background: style.backgroundColor, bar: style.boxShadow };
      });
    };
    /** The highlight's, a suggestion's and a conflict's look in the theme on the page now: a tint, and (170) no edge bar;
     *  a conflict is a 1px line all round. */
    const tokens = async () => {
      const AGENT = { background: await computed('background-color: var(--agent-edit-bg)', 'backgroundColor'), bar: 'none' };
      const OLD = { background: await computed('background-color: var(--diff-del-bg)', 'backgroundColor'), bar: 'none' };
      const CONFLICT_BAR = await computed('box-shadow: inset 0 0 0 1px var(--conflict-fg)', 'boxShadow');
      assert.notEqual(AGENT.background, OLD.background);
      assert.notEqual(AGENT.bar, CONFLICT_BAR);
      return { AGENT, OLD, CONFLICT_BAR };
    };
    /** Fix round 2: each overlap check runs in the dark theme and the light one (as appHtml sets them), then dark again. */
    const inBothThemes = async (check: (t: Awaited<ReturnType<typeof tokens>>, theme: string) => Promise<void>) => {
      for (const theme of ['dark', 'light']) {
        await tab.evaluate((name: string) => { document.documentElement.className = name; }, theme);
        await check(await tokens(), theme);
      }
      await tab.evaluate(() => { document.documentElement.className = 'dark'; });
    };

    const initial = yDocToJson(doc) as Json;
    assert.deepEqual(topIds(initial), ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.deepEqual(await editorJson(), initial);
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0, 'no review: nothing drawn');
    // Fix round 1: b and f carry the agent-edit highlight before any review opens.
    await tab.locator('.ProseMirror > [data-id="f"][data-agent-highlight]').waitFor();
    await inBothThemes(async ({ AGENT }, theme) => {
      assert.deepEqual(await look('b'), AGENT, `${theme}: b has the agent-edit tint and bar`);
    });

    // (a) Open: changed b, removed d, new n1 after e: 3 markers, 2 proposals, 1 removed block, in document order.
    await preview(MODEL_A);
    await tab.locator('.deft-sg-marker').nth(2).waitFor();
    assert.equal(await tab.locator('.deft-sg-marker').count(), 3);
    assert.equal(await tab.locator('.deft-sg-new').count(), 2);
    assert.equal(await tab.locator('.deft-sg-removed').count(), 1);
    assert.deepEqual(await drawn(), ['a', 'marker1', 'b', 'new1', 'c', 'marker2', 'd', 'e', 'marker3', 'new3', 'f']);
    assert.match(await classOf('.ProseMirror > [data-id="b"]'), /\bdeft-sg-old\b/);
    // Fix round 1: b keeps its highlight, and the suggestion draws over it.
    assert.match(await classOf('.ProseMirror > [data-id="b"]'), /\bdeft-agent-edit\b/);
    await inBothThemes(async ({ OLD }, theme) => {
      assert.deepEqual(await look('b'), OLD, `${theme}: b has the suggestion's tint and bar, over the highlight`);
    });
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
    // Fix round 1: f is highlighted and changed since the suggestion: the conflict bar shows, not the highlight's.
    assert.match(await classOf('.ProseMirror > [data-id="f"]'), /\bdeft-agent-edit\b/);
    await inBothThemes(async ({ AGENT, OLD, CONFLICT_BAR }, theme) => {
      assert.deepEqual(await look('f'), { background: OLD.background, bar: CONFLICT_BAR }, `${theme}: f has the conflict bar, over the highlight`);
      assert.deepEqual(await look('b'), AGENT, `${theme}: b, out of this review, has the highlight again`);
    });
    assert.match(await tab.locator('.deft-sg-marker').innerText(), /Changed since the suggestion/);
    assert.match(await classOf('.deft-sg-marker'), /\bdeft-sg-marker--pulse\b/);
    await same('switch', 0, initial);

    // (d) Close: nothing drawn.
    await preview(null);
    await tab.locator('.deft-sg-marker').waitFor({ state: 'detached' });
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0);
    await inBothThemes(async ({ AGENT }, theme) => {
      assert.deepEqual(await look('f'), AGENT, `${theme}: f, the review closed, has the highlight again`);
    });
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
    // b's marker comes just before it (its agent-edit label, drawn by the other plugin, may sit between them).
    assert.equal(await tab.locator('.ProseMirror > [data-id="b"]').evaluate((el: Element) => {
      let previous = el.previousElementSibling;
      while (previous?.hasAttribute('data-agent-highlight-label')) previous = previous.previousElementSibling;
      return previous?.getAttribute('data-suggestion-index');
    }), '1');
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

// --- The page harness (U6) ---

type Reply = { status: number; body?: unknown };

const PAGE_DOCUMENT = {
  id: 'doc1', title: 'Retry policy', icon: null, drive: { id: 'd1', name: 'Engineering', kind: 'open' }, folder_id: null,
  parent_document_id: null,
  breadcrumb: [{ type: 'drive', id: 'd1', title: 'Engineering' }, { type: 'document', id: 'doc1', title: 'Retry policy' }],
  role: 'edit', last_edited_by: null, last_edited_at: null, is_template: false, live: true,
};
const SUMMARY: Record<string, string> = { s1: 'Tighten the retry section', s2: 'Reword the last line', s3: 'Out of order' };
/**
 * Polish2 P1: a review whose order isn't the document's. Review order f, n1, b; drawn top to bottom n1 (after a), b, f.
 */
const MODEL_P1 = {
  blocks: [
    { block_id: 'f', before: paragraph('f', TEXT.f!), after: paragraph('f', 'Foxtrot proposed'), conflict: false, previous_block_id: 'e' },
    { block_id: 'n1', before: null, after: paragraph('n1', 'November proposed'), conflict: false, previous_block_id: 'a' },
    { block_id: 'b', before: paragraph('b', TEXT.b!), after: paragraph('b', 'Bravo proposed'), conflict: false, previous_block_id: 'n1' },
  ],
};
/** What GET …/suggestions/:sid answers the asker: s1 is MODEL_A's changes, s2 MODEL_C's, s3 MODEL_P1's. */
const reviewOf = (id: 's1' | 's2' | 's3') => ({
  suggestion: {
    id, status: 'pending', asker: { id: 'viewer', name: 'Viewer' }, revision: 4, summary: SUMMARY[id],
    created_at: '2026-12-01T09:55:00.000Z', expires_at: '2026-12-15T10:00:00.000Z',
    blocks: (id === 's1' ? MODEL_A : id === 's3' ? MODEL_P1 : MODEL_C).blocks,
  },
});
const MINE_S1 = { id: 's1', status: 'pending', summary: SUMMARY.s1, created_at: '2026-12-01T09:55:00.000Z', expires_at: '2026-12-15T10:00:00.000Z',
  block_count: 3, agent_user_id: 'u-defty' };

type PageServer = {
  /** The viewer's own pending suggestions (GET …/suggestions `mine`). */
  mine: unknown[];
  /** GET …/suggestions/:sid; may wait. */
  review: (id: string) => Reply | Promise<Reply>;
  /** POST …/s1/apply: what the server does, then answers. */
  apply: (body: any) => Reply;
  reviewGets: Record<string, number>;
  applies: any[];
  rejects: number;
};

async function openPage(browser: any, css: string, js: string, url: string, viewport: { width: number; height: number }, mobile = false,
  /** GET …/suggestions, in place of the server's `mine`; may wait. */
  list?: () => Promise<Reply>) {
  const doc = serverDoc();
  const outbound: Uint8Array[] = [];
  const server: PageServer = {
    mine: [MINE_S1], review: (id) => (id === 's1' || id === 's2' || id === 's3' ? { status: 200, body: reviewOf(id) } : { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } }),
    apply: () => ({ status: 500, body: { error: 'Not expected', code: 'INTERNAL_ERROR' } }),
    reviewGets: {}, applies: [], rejects: 0,
  };
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport, ...(mobile ? { hasTouch: true, isMobile: true } : {}) });
  await context.clock.install({ time: CLOCK_START });
  const tab = await context.newPage();
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const target = new URL(request.url());
    const method = request.method();
    const send = (r: Reply) => route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body ?? {}) });
    if (target.origin !== ORIGIN) return route.abort();
    if (target.pathname === '/d/doc1') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    if (target.pathname === '/api/auth/me') {
      return send({ status: 200, body: { user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'member' },
        org: { id: 'org', name: 'Org', slug: 'org', defty_user_id: 'u-defty' } } });
    }
    if (target.pathname === '/api/documents/doc1' && method === 'GET') return send({ status: 200, body: { document: PAGE_DOCUMENT } });
    if (target.pathname === '/api/members' && method === 'GET') {
      return send({ status: 200, body: [{ id: 'viewer', name: 'Viewer', kind: 'human' }, { id: 'u-defty', name: 'Defty', kind: 'agent' }] });
    }
    if (target.pathname === '/api/documents/doc1/suggestions' && method === 'GET') return send(list ? await list() : { status: 200, body: { mine: server.mine, others: [] } });
    const one = /^\/api\/documents\/doc1\/suggestions\/([^/]+)$/.exec(target.pathname);
    if (one && method === 'GET') {
      server.reviewGets[one[1]!] = (server.reviewGets[one[1]!] ?? 0) + 1;
      return send(await server.review(one[1]!));
    }
    if (target.pathname === '/api/documents/doc1/suggestions/s1/apply' && method === 'POST') {
      const body = JSON.parse(request.postData() ?? '{}');
      server.applies.push(body);
      return send(server.apply(body));
    }
    if (/^\/api\/documents\/doc1\/suggestions\/[^/]+\/reject$/.test(target.pathname) && method === 'POST') {
      server.rejects += 1;
      return send({ status: 200, body: { status: 'rejected' } });
    }
    if (target.pathname === '/api/document-settings' && method === 'GET') return send({ status: 200, body: { agent_edit_mode: 'suggest_when_open' } });
    if (target.pathname === '/api/documents/doc1/versions' && method === 'GET') return send({ status: 200, body: { versions: [], next_before: null } });
    if (target.pathname === '/api/spaces' && method === 'GET') return send({ status: 200, body: [] });
    return route.abort();
  });
  await playCollab(tab, doc, outbound);
  await tab.goto(`${ORIGIN}${url}`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  await tab.addScriptTag({ content: js });
  await tab.locator('.ProseMirror').getByText(TEXT.f!).waitFor();
  return { context, tab, errors, doc, outbound, server };
}

/** The editor's JSON on the page, read from TipTap's editor on its view's DOM. */
const pageEditorJson = (tab: any): Promise<Json> => tab.evaluate(() => (document.querySelector('.ProseMirror') as any).editor.getJSON());

/** The P2 invariant on the page (as `same()` above): nothing sent, the server's document unchanged, the editor equal to it. */
function invariants(tab: any, doc: Y.Doc, outbound: Uint8Array[]) {
  return async function same(step: string, since: number, server: Json) {
    await tab.waitForTimeout(400);
    assert.equal(outbound.length, since, `${step}: the editor sent ${outbound.length - since} update(s) with content`);
    const now = yDocToJson(doc) as Json;
    assert.deepEqual(now, server, `${step}: the server's document is unchanged`);
    const shown = await pageEditorJson(tab);
    assert.deepEqual(shown, now, `${step}: the editor holds the server's document`);
    assert.deepEqual(topIds(shown), topIds(server), `${step}: the block ids are unchanged`);
    assert.doesNotMatch(JSON.stringify(now), WIDGET_TEXT, `${step}: no widget text in the server's document`);
    assert.doesNotMatch(JSON.stringify(shown), WIDGET_TEXT, `${step}: no widget text in the editor's document`);
  };
}

/** What is drawn at the top level of the document, in order (as `drawn()` above). */
const pageDrawn = (tab: any): Promise<string[]> => tab.locator('.ProseMirror').evaluate((root: Element) => Array.from(root.children)
  .map((el) => {
    const index = el.getAttribute('data-suggestion-index');
    if (el.classList.contains('deft-sg-marker')) return `marker${index}`;
    if (el.classList.contains('deft-sg-new')) return `new${index}`;
    return el.getAttribute('data-id') ?? '';
  }).filter(Boolean));

/** Ticks or unticks change n (1..m) through its Checkbox's label, inside `scope`. */
const toggleChange = (scope: any, n: number) => scope.getByRole('checkbox', { name: `Include change ${n}` }).locator('..').click();

const launchBrowser = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
const pageBundle = () => bundle(PAGE_HARNESS(path.join(web, 'src/app/(app)/d/[documentId]/page.tsx'), path.join(web, 'src/lib/auth-context.tsx')), true);
const pageStyles = () => appStyles(['src/components/documents', 'src/lib/editor', 'src/app/(app)/d']);

test('mounted page (U6): the review beside the document shares its selection with the in-place preview, and never changes the document', async () => {
  const css = await pageStyles();
  const js = await pageBundle();
  const browser = await launchBrowser();
  try {
    const { context, tab, errors, doc, outbound, server } = await openPage(browser, css, js, '/d/doc1', { width: 1280, height: 800 });
    const same = invariants(tab, doc, outbound);
    const review = tab.locator('aside[aria-label="Suggested changes"]');
    const initial = yDocToJson(doc) as Json;
    assert.deepEqual(await pageEditorJson(tab), initial);
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0, 'no review: nothing drawn');

    // The right panel open on History before the review, to see it come back (m).
    await tab.getByRole('button', { name: 'History' }).click();
    await tab.locator('aside[aria-label="Document panel"]').waitFor();

    // (a) Open from the banner: the review is a column on the right, in the right panel's place, and the editor
    // shows one marker per changed, removed or new block.
    await tab.getByText('Defty has 3 suggested changes for you').waitFor();
    await tab.getByRole('button', { name: 'Review changes' }).click();
    await review.waitFor();
    await tab.locator('.deft-sg-marker').nth(2).waitFor();
    assert.equal(await tab.locator('aside[aria-label="Document panel"]').count(), 0, 'the review takes the right panel\'s place');
    const asideBox = await review.boundingBox();
    const mainBox = await tab.locator('main').boundingBox();
    assert.ok(asideBox && mainBox && asideBox.x - mainBox.x > 600, `the review sits right of the document (${asideBox?.x} vs ${mainBox?.x})`);
    assert.equal(Math.round(asideBox!.width), 380);
    assert.equal(await tab.locator('.deft-sg-marker').count(), 3);
    assert.deepEqual(await pageDrawn(tab), ['a', 'marker1', 'b', 'new1', 'c', 'marker2', 'd', 'e', 'marker3', 'new3', 'f']);
    const reviewText = await review.innerText();
    assert.match(reviewText, /Suggested changes/);
    assert.match(reviewText, /Tighten the retry section/);
    assert.match(reviewText, /From Defty · \d+m ago/);
    assert.match(reviewText, /Agent edits land for you as “Suggest when someone else is in the document”\./);
    assert.equal(await review.getByRole('button', { name: 'Accept all' }).count(), 1);
    assert.equal(await tab.getByText('Defty has 3 suggested changes for you').count(), 0, 'the banner gives way to the review');
    await same('open', 0, initial);

    // (j) Toggle: unticking change 3 dims its proposal in the document; the primary counts it.
    await toggleChange(review, 3);
    await tab.locator('.deft-sg-new.deft-sg-new--off[data-suggestion-index="3"]').waitFor();
    await review.getByRole('button', { name: 'Accept 2 of 3' }).waitFor();
    await same('toggle', 0, initial);
    await toggleChange(review, 3);
    await tab.locator('.deft-sg-new--off').waitFor({ state: 'detached' });
    await same('toggle back', 0, initial);

    // (k) Activate a row: its block scrolls into view, and its marker pulses for 1.2 s on the page's clock.
    await tab.evaluate(() => {
      const calls: Array<{ index: string | null; options: unknown }> = [];
      (window as any).__scrolled = calls;
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (this: Element, options?: any) {
        calls.push({ index: this.getAttribute('data-suggestion-index'), options });
        return original.call(this, options);
      };
    });
    for (let lead = 250; ; lead *= 2) {
      const now = await tab.evaluate(() => Date.now());
      try {
        await tab.clock.pauseAt(now + lead);
        break;
      } catch (error) {
        if (!/past/i.test(String(error)) || lead >= 32_000) throw error;
      }
    }
    // The change is a named button (final review M3), beside its checkbox.
    await review.getByRole('button', { name: 'Show change 2 in the document', exact: true }).click();
    const pulse = tab.locator('.deft-sg-marker.deft-sg-marker--pulse[data-suggestion-index="2"]');
    await pulse.waitFor();
    const scrolled = await tab.evaluate(() => (window as any).__scrolled);
    assert.deepEqual(scrolled.map((call: any) => call.index), ['2'], 'change 2\'s block was scrolled to');
    assert.equal(scrolled[0].options.block, 'center');
    await tab.clock.runFor(1100);
    assert.equal(await pulse.count(), 1, 'still pulsing at 1.1 s');
    await tab.clock.runFor(200);
    await pulse.waitFor({ state: 'detached' });
    await tab.clock.resume();
    await same('activate', 0, initial);

    // (k2, final review M3) Ticking a change never shows it: no scroll, no pulse. Space on the change's button does.
    await tab.evaluate(() => { (window as any).__scrolled.length = 0; });
    await toggleChange(review, 3);
    await tab.locator('.deft-sg-new--off').waitFor();
    await toggleChange(review, 3);
    await tab.locator('.deft-sg-new--off').waitFor({ state: 'detached' });
    assert.deepEqual(await tab.evaluate(() => (window as any).__scrolled), [], 'ticking a change scrolls nothing');
    assert.equal(await tab.locator('.deft-sg-marker--pulse').count(), 0, 'ticking a change pulses nothing');
    const third = review.getByRole('button', { name: 'Show change 3 in the document', exact: true });
    await third.focus();
    await tab.keyboard.press('Space');
    await tab.waitForFunction(() => (window as any).__scrolled.some((call: any) => call.index === '3'));
    assert.equal(await review.getByRole('list', { name: 'Suggested changes' }).getByRole('listitem').count(), 3, 'each change is still a list item');
    await same('activate by Space', 0, initial);

    // (l) Switch to another suggestion by its link: only s2's markers, every change ticked again.
    await toggleChange(review, 1);
    await tab.locator('.deft-sg-new--off[data-suggestion-index="1"]').waitFor();
    await tab.evaluate(() => (window as any).__deftRouter.push('/d/doc1?review=s2'));
    await tab.locator('.deft-sg-removed').waitFor({ state: 'detached' });
    await review.getByText(SUMMARY.s2!).waitFor();
    await tab.locator('.ProseMirror > [data-id="f"].deft-sg-conflict').waitFor();
    assert.deepEqual(await pageDrawn(tab), ['a', 'b', 'c', 'd', 'e', 'marker1', 'f', 'new1']);
    assert.equal(await tab.locator('.deft-sg-new--off').count(), 0);
    const boxes = review.getByRole('checkbox');
    assert.equal(await boxes.count(), 1);
    for (const box of await boxes.all()) assert.equal(await box.isChecked(), true);
    assert.equal(await review.getByRole('button', { name: 'Accept all' }).count(), 1);
    await same('switch', 0, initial);

    // (m) Close: nothing drawn, the link left behind, and the right panel back as it was (History).
    await review.getByRole('button', { name: 'Close review' }).click();
    await review.waitFor({ state: 'detached' });
    await tab.locator('[class*="deft-sg-"]').first().waitFor({ state: 'detached' });
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0);
    await tab.locator('aside[aria-label="Document panel"]').waitFor();
    assert.equal(await tab.getByRole('tab', { name: 'History' }).getAttribute('aria-selected'), 'true');
    await tab.waitForFunction(() => window.location.search === '');
    await same('close', 0, initial);

    // Fix round 1: following a review link opens it; going Back to /d/doc1 (the same page component) closes it: the
    // decorations go, and the right panel is back as it was. (CI fix: by s2's link, not s1's. SWR dedupes a key read in
    // the last 2 s, so reading s1 here made (n)'s reopen use the cache without asking again, and its 403 never came.)
    await tab.evaluate(() => (window as any).__deftRouter.push('/d/doc1?review=s2'));
    await review.waitFor();
    await tab.locator('.ProseMirror > [data-id="f"].deft-sg-conflict').waitFor();
    assert.equal(await tab.locator('.deft-sg-marker').count(), 1);
    assert.equal(await tab.locator('aside[aria-label="Document panel"]').count(), 0);
    await same('open by link', 0, initial);
    await tab.evaluate(() => window.history.back());
    await tab.waitForFunction(() => window.location.pathname === '/d/doc1' && window.location.search === '');
    await review.waitFor({ state: 'detached' });
    await tab.locator('[class*="deft-sg-"]').first().waitFor({ state: 'detached' });
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0, 'Back: nothing drawn');
    await tab.locator('aside[aria-label="Document panel"]').waitFor();
    assert.equal(await tab.getByRole('tab', { name: 'History' }).getAttribute('aria-selected'), 'true', 'Back: the right panel as it was');
    await tab.getByRole('button', { name: 'Review changes' }).waitFor();
    await same('back', 0, initial);

    // (n) Refusal (I1): reopen s1 (drawn from the cache at first); the next read of it answers 403. The refusal shows,
    // nothing of the review stays on screen or drawn, and its cache entry is gone. s1 was last read in (a), well over
    // SWR's 2 s dedupe window ago, so mounting the review reads it again.
    server.review = (id) => (id === 's1' ? { status: 403, body: { error: 'Only the asker', code: 'NOT_REQUESTER' } } : { status: 200, body: reviewOf('s2') });
    const getsBefore = server.reviewGets.s1 ?? 0;
    await tab.getByRole('button', { name: 'Review changes' }).click();
    await review.getByText('Only the person who asked for this edit can review it.').waitFor();
    assert.equal(server.reviewGets.s1, getsBefore + 1);
    await tab.locator('[class*="deft-sg-"]').first().waitFor({ state: 'detached' });
    const refusedText = await tab.evaluate(() => document.body.innerText);
    for (const hidden of [SUMMARY.s1!, 'Bravo proposed', 'November proposed', 'From Defty']) assert.ok(!refusedText.includes(hidden), `refused: no ${hidden}`);
    assert.equal(await review.getByRole('checkbox').count(), 0);
    await same('refusal', 0, initial);
    // Re-mounting the review asks again (a fresh GET), and shows nothing until it answers: nothing was cached.
    await review.getByRole('button', { name: 'Close review' }).click();
    await review.waitFor({ state: 'detached' });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    server.review = async (id) => { await held; return { status: 200, body: reviewOf(id === 's2' ? 's2' : 's1') }; };
    await tab.getByRole('button', { name: 'Review changes' }).click();
    await review.waitFor();
    for (let waited = 0; server.reviewGets.s1 === getsBefore + 1 && waited < 5000; waited += 50) await tab.waitForTimeout(50);
    assert.equal(server.reviewGets.s1, getsBefore + 2, 'a fresh GET');
    assert.match(await review.innerText(), /Loading…/);
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0, 'nothing cached to draw');
    assert.ok(!(await tab.evaluate(() => document.body.innerText)).includes(SUMMARY.s1!));
    release();
    await tab.locator('.deft-sg-marker').nth(2).waitFor();
    await same('reopen', 0, initial);

    // (o) Typing during review: "Q" in the undecorated block a; only that goes out, and the markers stay.
    const beforeTyping = Y.encodeStateAsUpdate(doc);
    await tab.locator('.ProseMirror > [data-id="a"]').click();
    await tab.keyboard.press('End');
    await tab.keyboard.type('Q');
    await tab.locator('.ProseMirror').getByText(`${TEXT.a}Q`).waitFor();
    await tab.waitForTimeout(400);
    const withQ = structuredClone(initial);
    withQ.content![0]!.content![0]!.text = `${TEXT.a}Q`;
    assert.ok(outbound.length > 0, 'the typing went out');
    assert.deepEqual(yDocToJson(doc), withQ, 'the server has exactly the typed "Q"');
    const replay = new Y.Doc();
    Y.applyUpdate(replay, beforeTyping);
    for (const update of outbound) Y.applyUpdate(replay, update);
    assert.deepEqual(yDocToJson(replay), withQ, 'the updates sent carry exactly the "Q"');
    assert.deepEqual(await pageEditorJson(tab), withQ);
    assert.equal(await tab.locator('.deft-sg-marker').count(), 3, 'the preview is still drawn');

    // (o2, final review M7) History while a review is open closes the review and shows History: the click always
    // does something visible. Then reopen the review for (p).
    const sentBeforeHistory = outbound.length;
    await tab.getByRole('button', { name: 'History', exact: true }).click();
    await review.waitFor({ state: 'detached' });
    await tab.locator('aside[aria-label="Document panel"]').waitFor();
    assert.equal(await tab.getByRole('tab', { name: 'History' }).getAttribute('aria-selected'), 'true', 'History shows');
    await tab.locator('[class*="deft-sg-"]').first().waitFor({ state: 'detached' });
    assert.equal(outbound.length, sentBeforeHistory, 'closing the review sent nothing');
    await tab.getByRole('button', { name: 'Review changes' }).click();
    await review.waitFor();
    await tab.locator('.deft-sg-marker').nth(2).waitFor();

    // (p) Accept 2 of 3: the two ticked ids and the review's revision. The server applies them (b's new text, d gone);
    // the review closes, nothing is drawn, and the editor holds the server's document.
    const sent = outbound.length;
    server.apply = (body) => {
      const fragment = doc.getXmlFragment('default');
      const indexOf = (id: string) => fragment.toArray().findIndex((el) => el instanceof Y.XmlElement && el.getAttribute('id') === id);
      doc.transact(() => {
        const b = (fragment.get(indexOf('b')) as Y.XmlElement).get(0) as Y.XmlText;
        b.delete(0, b.length);
        b.insert(0, 'Bravo proposed');
        fragment.delete(indexOf('d'), 1);
      });
      server.mine = [];
      return { status: 200, body: { status: 'partially_accepted', applied_block_ids: body.block_ids, version_id: 'v1' } };
    };
    await toggleChange(review, 3);
    await review.getByRole('button', { name: 'Accept 2 of 3' }).click();
    await review.waitFor({ state: 'detached' });
    await tab.getByText('Accepted 2 of 3 changes.').waitFor();
    assert.deepEqual(server.applies.at(-1), { block_ids: ['b', 'd'], revision: 4 });
    await tab.locator('[class*="deft-sg-"]').first().waitFor({ state: 'detached' });
    await tab.locator('.ProseMirror > [data-id="b"]', { hasText: 'Bravo proposed' }).waitFor();
    await tab.waitForTimeout(400);
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0, 'the decorations went');
    assert.equal(outbound.length, sent, 'accepting sent nothing from the editor');
    const accepted = yDocToJson(doc) as Json;
    assert.deepEqual(topIds(accepted), ['a', 'b', 'c', 'e', 'f']);
    assert.deepEqual(await pageEditorJson(tab), accepted, 'the editor holds the server\'s document');
    assert.equal(server.rejects, 0);

    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('mounted page (170): opened from a link, the review names its agent only once the list of suggestions is in or has failed', async () => {
  const css = await pageStyles();
  const js = await pageBundle();
  const browser = await launchBrowser();
  try {
    const cases: Array<[Reply, RegExp]> = [
      [{ status: 200, body: { mine: [MINE_S1], others: [] } }, /^From Defty · \S/],
      [{ status: 500, body: { error: 'Server error', code: 'INTERNAL_ERROR' } }, /^From an agent · \S/],
    ];
    for (const [answer, line] of cases) {
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const { context, tab, errors } = await openPage(browser, css, js, '/d/doc1?review=s1', { width: 390, height: 844 }, true, async () => { await held; return answer; });
      const bar = tab.getByRole('region', { name: 'Suggested changes' });
      await bar.getByText('3 of 3').waitFor();
      assert.equal(await bar.locator('[data-suggestion-byline]').count(), 0, 'nobody is named yet');
      release();
      const byline = bar.locator('[data-suggestion-byline]');
      await byline.waitFor();
      assert.match(await byline.innerText(), line);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted page (U6 e): on a phone, a bar with "{n} of {m} changes", "List" in a bottom sheet, 44 px targets and nothing sideways', async () => {
  const css = await pageStyles();
  const js = await pageBundle();
  const browser = await launchBrowser();
  try {
    const { context, tab, errors, doc, outbound } = await openPage(browser, css, js, '/d/doc1?review=s1', { width: 390, height: 844 }, true);
    const same = invariants(tab, doc, outbound);
    const initial = yDocToJson(doc) as Json;
    const bar = tab.getByRole('region', { name: 'Suggested changes' });
    await bar.waitFor();
    // The inline decorations stay on a phone; there is no review column.
    await tab.locator('.deft-sg-marker').nth(2).waitFor();
    assert.equal(await tab.locator('aside[aria-label="Suggested changes"]').count(), 0);
    assert.match(await bar.innerText(), /3 of 3 changes/);
    // 170: who suggested it and when, as beside the document on a desktop.
    const said = await bar.locator('[data-suggestion-byline]').innerText();
    assert.match(said, /^From Defty · \S/);
    assert.match((await tab.locator('main').getAttribute('class')) ?? '', /\bpb-24\b/, 'the page leaves room for the bar');
    await same('phone: open', 0, initial);

    /**
     * The bar's layout: nothing sideways; the count wholly shown (not cut short) and on screen; the primary, List and
     * Close review each at least 44×44, on screen, and not overlapping the count or each other.
     */
    const checkBar = async (step: string, primaryName: string) => {
      const width = await tab.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(width <= 390, `${step}: nothing past the viewport (scrollWidth ${width})`);
      const count = bar.locator('[data-suggestion-count]');
      const shown = await count.evaluate((el: HTMLElement) => ({ fits: el.scrollWidth <= el.clientWidth, visibility: getComputedStyle(el).visibility }));
      assert.ok(shown.fits && shown.visibility === 'visible', `${step}: the count is shown whole (${JSON.stringify(shown)})`);
      const boxes = [{ name: 'count', box: await count.boundingBox() }];
      for (const name of ['List', primaryName, 'Close review']) {
        const box = await bar.getByRole('button', { name }).boundingBox();
        const size = await tapSize(bar.getByRole('button', { name }));
        assert.ok(box && size.width >= 44 && size.height >= 44, `${step}: ${name} takes at least 44×44 (${JSON.stringify(box)})`);
        boxes.push({ name, box });
      }
      for (const { name, box } of boxes) {
        assert.ok(box && box.width > 0 && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844, `${step}: ${name} is on screen (${JSON.stringify(box)})`);
      }
      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          const a = boxes[i]!.box!;
          const b = boxes[j]!.box!;
          const apart = a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
          assert.ok(apart, `${step}: ${boxes[i]!.name} and ${boxes[j]!.name} don't overlap`);
        }
      }
    };

    await bar.getByRole('button', { name: 'List' }).click();
    const sheet = tab.getByRole('dialog', { name: 'Suggested changes' });
    await sheet.waitFor();
    assert.equal(await sheet.getByRole('button', { name: 'Reject' }).count(), 1);
    assert.equal(await sheet.locator('[data-suggestion-byline]').innerText(), said, 'the list says it too');
    // Polish2 D3: the sheet's footer has the desktop panel's pair, the primary first and then Reject, both on screen
    // and 44 px, so Accept isn't left on the bar behind the open sheet.
    const sheetPair = async (step: string, primaryName: string) => {
      const accept = await sheet.getByRole('button', { name: primaryName, exact: true }).boundingBox();
      const reject = await sheet.getByRole('button', { name: 'Reject', exact: true }).boundingBox();
      assert.ok(accept && reject, `${step}: ${primaryName} and Reject are in the sheet`);
      for (const [name, box] of [[primaryName, accept], ['Reject', reject]] as const) {
        const size = await tapSize(sheet.getByRole('button', { name, exact: true }));
        assert.ok(size.width >= 44 && size.height >= 44 && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844,
          `${step}: ${name} is on screen and 44 px (${JSON.stringify(box)})`);
      }
      assert.ok(accept.x + accept.width <= reject.x + 0.5 && Math.abs(accept.y - reject.y) <= 1, `${step}: ${primaryName} comes first, beside Reject`);
    };
    await sheetPair('phone: list open', 'Accept all');
    await same('phone: list open', 0, initial);
    await toggleChange(sheet, 1);
    await tab.locator('.deft-sg-new--off[data-suggestion-index="1"]').waitFor();
    await sheet.getByRole('button', { name: 'Accept 2 of 3', exact: true }).waitFor();
    await sheetPair('phone: one unticked', 'Accept 2 of 3');
    await same('phone: toggle', 0, initial);
    await tab.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    await same('phone: list closed', 0, initial);
    assert.match(await bar.locator('[data-suggestion-count]').innerText(), /^2 of 3 changes$/);
    await bar.getByRole('button', { name: 'Accept 2 of 3' }).waitFor();
    await checkBar('2 of 3', 'Accept 2 of 3');

    // Nothing ticked: the longer "Choose a change to accept" still leaves the count whole and visible.
    await bar.getByRole('button', { name: 'List' }).click();
    await sheet.waitFor();
    await same('phone: list open again', 0, initial);
    await toggleChange(sheet, 2);
    const change2 = sheet.getByRole('checkbox', { name: 'Include change 2' });
    for (let i = 0; i < 100 && (await change2.isChecked()); i++) await tab.waitForTimeout(20);
    assert.equal(await change2.isChecked(), false);
    await same('phone: toggle change 2', 0, initial);
    await toggleChange(sheet, 3);
    await tab.locator('.deft-sg-new--off[data-suggestion-index="3"]').waitFor();
    await same('phone: none ticked', 0, initial);
    await tab.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    assert.match(await bar.locator('[data-suggestion-count]').innerText(), /^0 of 3 changes$/);
    const none = bar.getByRole('button', { name: 'Choose a change to accept' });
    await none.waitFor();
    assert.equal(await none.isDisabled(), true);
    await checkBar('0 of 3', 'Choose a change to accept');
    await same('phone: list closed again', 0, initial);

    // Close review: the bar and every decoration go, the link is left behind, the page's room for the bar goes too.
    await bar.getByRole('button', { name: 'Close review' }).click();
    await bar.waitFor({ state: 'detached' });
    await tab.locator('[class*="deft-sg-"]').first().waitFor({ state: 'detached' });
    assert.equal(await tab.locator('[class*="deft-sg-"]').count(), 0);
    await tab.waitForFunction(() => window.location.search === '');
    assert.doesNotMatch((await tab.locator('main').getAttribute('class')) ?? '', /\bpb-24\b/);
    await tab.getByRole('button', { name: 'Review changes' }).waitFor();
    await same('phone: close', 0, initial);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish2 P1 (visual review: the in-document numbers read 1, 3, 2): a review whose order isn't the document's
// is numbered by document position, in the document and in the panel alike. The review's order stays the identity:
// the markers' data-suggestion-index, activation and what is unticked.
test('mounted page (polish2 P1): the document and the panel number the changes top to bottom, the same way', async () => {
  const css = await pageStyles();
  const js = await pageBundle();
  const browser = await launchBrowser();
  try {
    const { context, tab, errors, doc, outbound } = await openPage(browser, css, js, '/d/doc1?review=s3', { width: 1280, height: 800 });
    const same = invariants(tab, doc, outbound);
    const initial = yDocToJson(doc) as Json;
    const review = tab.locator('aside[aria-label="Suggested changes"]');
    await tab.locator('.deft-sg-marker').nth(2).waitFor();
    // The document: n1 (review 2), b (review 3), f (review 1), numbered 1, 2, 3 top to bottom.
    const markers = () => tab.locator('.ProseMirror .deft-sg-marker').evaluateAll((els: Element[]) => els
      .map((el) => [el.getAttribute('data-suggestion-index'), el.querySelector('.deft-sg-n')?.textContent ?? '']));
    await tab.waitForFunction(() => Array.from(document.querySelectorAll('.ProseMirror .deft-sg-marker .deft-sg-n')).map((el) => el.textContent).join() === '1,2,3');
    assert.deepEqual(await markers(), [['2', '1'], ['3', '2'], ['1', '3']]);
    // The panel: the same order and numbers.
    const rows = await review.locator('ol > li').evaluateAll((els: Element[]) => els.map((li) => [
      li.querySelector('[role="button"] > span[aria-hidden="true"]')?.textContent ?? '', /November|Bravo|Foxtrot/.exec(li.textContent ?? '')?.[0] ?? '',
    ]));
    assert.deepEqual(rows, [['1', 'November'], ['2', 'Bravo'], ['3', 'Foxtrot']]);
    await same('P1: open', 0, initial);
    // "Include change 1" is the first row (n1): its proposal dims.
    await toggleChange(review, 1);
    await tab.locator('.deft-sg-new--off[data-suggestion-index="2"]').waitFor();
    assert.deepEqual(await markers(), [['2', '1'], ['3', '2'], ['1', '3']], 'unticking never renumbers');
    await same('P1: untick', 0, initial);
    // "Show change 3 in the document" pulses f's marker (review 1).
    await review.getByRole('button', { name: 'Show change 3 in the document' }).click();
    await tab.locator('.deft-sg-marker--pulse[data-suggestion-index="1"]').waitFor();
    await same('P1: activate', 0, initial);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});
test('mounted page: the table bar steps aside while suggestions are reviewed, and is back after', async () => {
  const [css, js, browser] = [await pageStyles(), await pageBundle(), await launchBrowser()];
  try {
    for (const phone of [false, true]) {
      const { context, tab, errors } = await openPage(browser, css, js, '/d/doc1', phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, phone);
      const bar = tab.getByRole('toolbar', { name: 'Table' });
      await tab.locator('.ProseMirror').evaluate((element: any) => element.editor.chain().focus('end').insertTable({ rows: 2, cols: 2 }).run());
      await bar.waitFor();
      await tab.getByRole('button', { name: 'Review changes' }).click();
      await tab.locator('.deft-sg-marker').first().waitFor();
      assert.equal(await bar.count(), 0, 'no table bar in a review');
      await tab.locator('.ProseMirror table td, .ProseMirror table th').first().click();
      await tab.waitForTimeout(200);
      assert.equal(await bar.count(), 0);
      await tab.getByRole('button', { name: /^Close/ }).first().click();
      await tab.locator('.deft-sg-marker').first().waitFor({ state: 'detached' });
      await bar.waitFor();
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
