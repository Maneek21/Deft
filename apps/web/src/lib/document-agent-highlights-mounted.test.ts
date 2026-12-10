import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as Y from 'yjs';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Agent-edit highlights in the real, mounted document editor (plan Task M9,
// fix round 1: I4, T7 and I2). The real /d/[documentId] page runs inside the
// real AuthProvider in Chromium, with the live editor bound to the provider's
// Y.Doc (Collaboration, the Yjs binding, the live UniqueID filter and the
// highlight plugin). The test plays F7's /collab server: it sends a document
// whose blocks carry ids and whose `deft_meta.agent_highlights` names Defty
// and the person who asked, then a remote change, while the viewer's names
// change and the highlight's time runs out.
// - I2: the viewer is a guest whose members list doesn't hold Defty; GET
//   /api/auth/me names Defty's id (org.defty_user_id), so the label and the
//   suggestion banner say "Defty". Someone hidden is still "A collaborator".
// - T7: when the viewer's members list changes, the label is drawn again
//   with the new name, and nothing in the document changes. A conflicting
//   members-list name for Defty's id never wins (fix round 2, I2).
// - The browser clock is Playwright's, installed before mounting (fix round
//   2, N1): the highlight's 30 minutes pass only when the test moves it on.
// - I4: through all of it the blocks keep their ids, content and order, the
//   server's copy of the document and its highlight list are unchanged, and
//   the editor sends no update with any content.
// - DOCS-UI U5 (design 3.7): with the app's styles, the label is 12 px on its
//   --agent-edit-label-bg, in the dark theme and the light one.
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

let bundled: string | null = null;
async function bundle(): Promise<string> {
  if (bundled) return bundled;
  const page = path.join(web, 'src/app/(app)/d/[documentId]/page.tsx');
  const auth = path.join(web, 'src/lib/auth-context.tsx');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import DocumentRoute from ${JSON.stringify(page)};
import { AuthProvider } from ${JSON.stringify(auth)};
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(DocumentRoute)));`,
      resolveDir: web,
      loader: 'tsx',
    },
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
  bundled = result.outputFiles[0].text as string;
  return bundled;
}

// --- Hocuspocus frames (lib0 encoding), for playing the /collab server (as document-page-mounted.test.ts) ---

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
 * Plays /collab with read-write scope: sends the document on the client's
 * first sync step and every later server-side change. Every update the
 * client sends with any content is recorded (and applied, as the server
 * would), so a test can assert there were none.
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

const BLOCKS: Array<[string, string]> = [
  ['b1', 'When a card payment fails, the sheet stays open.'],
  ['b2', 'Retries stop after three attempts.'],
  ['b3', 'Every failed attempt is logged.'],
];

/** The server's copy: a paragraph per block, each with its id, and the highlight M4 wrote on b2. */
function serverDoc(until: string) {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  const texts = new Map<string, Y.XmlText>();
  for (const [id, text] of BLOCKS) {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.setAttribute('id', id);
    const yText = new Y.XmlText();
    yText.insert(0, text);
    paragraph.insert(0, [yText]);
    fragment.insert(fragment.length, [paragraph]);
    texts.set(id, yText);
  }
  doc.getMap('deft_meta').set('agent_highlights', [{ blockIds: ['b2'], agentUserId: 'u-defty', askerUserId: 'u-sam', until }]);
  return { doc, fragment, texts };
}

/** The browser clock's start (Playwright fakes Date and timers); any fixed time works. */
const CLOCK_START = new Date('2026-11-30T10:00:00Z');

const DOCUMENT = {
  id: 'doc1', title: 'Checkout redesign', icon: null, drive: { id: 'd1', name: 'Engineering', kind: 'open' }, folder_id: null, parent_document_id: null,
  breadcrumb: [{ type: 'drive', id: 'd1', title: 'Engineering' }, { type: 'document', id: 'doc1', title: 'Checkout redesign' }],
  role: 'edit', last_edited_by: null, last_edited_at: null, is_template: false, live: true,
};

test('mounted: the live editor draws the agent-edit highlight, names Defty for a guest, redraws on new names, fades, and never rewrites the blocks it receives', async () => {
  const css = await appStyles(['src/components/documents', 'src/lib/editor', 'src/app/(app)/d']);
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    // M4's highlight lasts 30 minutes from the edit; the page's clock starts at CLOCK_START.
    const until = new Date(CLOCK_START.getTime() + 30 * 60_000).toISOString();
    const { doc, fragment, texts } = serverDoc(until);
    const metaBefore = JSON.stringify(doc.getMap('deft_meta').toJSON());
    // The guest's members list: themselves and someone they share a chat with. Never Defty.
    let members: unknown[] = [{ id: 'viewer', name: 'Viewer', kind: 'human' }, { id: 'u-sam', name: 'Sam Lee', kind: 'human' }];
    const outbound: Uint8Array[] = [];
    // Fix round 2 (N1): the browser's clock is installed before anything mounts; it flows while the page loads, and the
    // highlight's 30 minutes pass only when the test moves it on, after the names have changed.
    const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
    await context.clock.install({ time: CLOCK_START });
    const tab = await context.newPage();
    tab.setDefaultTimeout(8000);
    const errors: string[] = [];
    tab.on('pageerror', (error: Error) => errors.push(error.message));
    await tab.route('**/*', async (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/d/doc1') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
      if (url.pathname === '/api/auth/me') {
        return send(200, { user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'guest' },
          org: { id: 'org', name: 'Org', slug: 'org', defty_user_id: 'u-defty' } });
      }
      if (url.pathname === '/api/documents/doc1' && method === 'GET') return send(200, { document: DOCUMENT });
      if (url.pathname === '/api/members' && method === 'GET') return send(200, members);
      if (url.pathname === '/api/documents/doc1/suggestions' && method === 'GET') {
        return send(200, { mine: [{ id: 'sug1', status: 'pending', summary: 'Tighten the retry section', created_at: '2026-11-30T10:00:00.000Z',
          expires_at: '2026-12-14T10:00:00.000Z', block_count: 2, agent_user_id: 'u-defty' }], others: [] });
      }
      if (url.pathname === '/api/spaces' && method === 'GET') return send(200, []);
      return route.abort();
    });
    await playCollab(tab, doc, outbound);
    await tab.goto(`${ORIGIN}/d/doc1`);
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    await tab.addScriptTag({ content: await bundle() });
    await tab.getByText(BLOCKS[1]![1]).waitFor();

    const label = tab.locator('[data-agent-highlight-label]');
    // I2: a guest who shares no chat with Defty reads "Defty", in the label and in the banner.
    await tab.locator('[data-agent-highlight-label]', { hasText: 'Defty · for Sam Lee' }).waitFor();
    await tab.getByText('Defty has 2 suggested changes for you').waitFor();
    assert.deepEqual(await tab.locator('[data-agent-highlight]').evaluateAll((els: Element[]) => els.map((el) => el.getAttribute('data-id'))), ['b2'],
      'the highlighted block');
    assert.doesNotMatch(await tab.content(), /u-defty|u-sam/, 'no person\'s id reaches the page as text');
    // U5: the label is 12 px on its own tinted background, in both themes.
    for (const theme of ['dark', 'light']) {
      await tab.evaluate((name: string) => { document.documentElement.className = name; }, theme);
      // CI fix: every element eases colour changes (globals.css `*`: 150 ms; the block's tint 0.6 s), so the colours
      // are read once the theme switch has finished, never midway between the two themes.
      await tab.waitForTimeout(800);
      const look = await label.evaluate((el: Element) => {
        const style = getComputedStyle(el);
        return { fontSize: style.fontSize, background: style.backgroundColor, icon: el.querySelector('svg') !== null };
      });
      assert.equal(look.fontSize, '12px', `${theme}: the label's size`);
      assert.notEqual(look.background, 'rgba(0, 0, 0, 0)', `${theme}: the label's background`);
      assert.ok(look.icon, `${theme}: the pen icon`);
      // Fix round 1: the label's and the block's colours are this theme's --agent-edit-* tokens (through the
      // stylesheet's .deft-agent-edit class for the block, which the old inline style didn't need).
      const expected = await tab.evaluate(() => {
        const probe = document.createElement('div');
        probe.style.cssText = 'background-color: var(--agent-edit-label-bg); box-shadow: -3px 0 0 var(--agent-edit-bar)';
        const tint = document.createElement('div');
        tint.style.cssText = 'background-color: var(--agent-edit-bg)';
        document.body.append(probe, tint);
        const out = { label: getComputedStyle(probe).backgroundColor, bar: getComputedStyle(probe).boxShadow, tint: getComputedStyle(tint).backgroundColor };
        probe.remove();
        tint.remove();
        return out;
      });
      const block = await tab.locator('[data-agent-highlight]').evaluate((el: Element) => ({
        tint: getComputedStyle(el).backgroundColor, bar: getComputedStyle(el).boxShadow, className: el.className,
      }));
      assert.equal(look.background, expected.label, `${theme}: the label's --agent-edit-label-bg`);
      assert.equal(block.tint, expected.tint, `${theme}: the block's --agent-edit-bg`);
      assert.equal(block.bar, expected.bar, `${theme}: the block's --agent-edit-bar`);
      assert.match(block.className, /\bdeft-agent-edit\b/);
    }
    await tab.evaluate(() => { document.documentElement.className = 'dark'; });

    // A change from the server lands in the open editor.
    texts.get('b3')!.insert(texts.get('b3')!.length, ' Twice.');
    await tab.getByText('Every failed attempt is logged. Twice.').waitFor();
    const serverAfterRemote = fragment.toString();

    // T7: the viewer's members list changes: Sam is hidden now, and (fix round 2, I2) it holds an old, conflicting
    // name for Defty's id. The label is drawn again: Defty is still "Defty", and Sam is "A collaborator".
    members = [{ id: 'viewer', name: 'Viewer', kind: 'human' }, { id: 'u-defty', name: 'Deft (old name)', kind: 'agent' }];
    let membersRead = 0;
    await tab.route('**/api/members', async (route: any) => { membersRead += 1; await route.fallback(); });
    // SWR re-reads on reconnect, deduplicated within 2 s of the last read: come back online until the new list is read.
    const relabelled = tab.locator('[data-agent-highlight-label]', { hasText: 'Defty · for A collaborator' });
    for (let tries = 0; tries < 20 && (membersRead === 0 || (await relabelled.count()) === 0); tries += 1) {
      await tab.evaluate(() => window.dispatchEvent(new Event('online')));
      await tab.waitForTimeout(500);
    }
    assert.ok(membersRead > 0, 'the changed members list was read');
    await relabelled.waitFor();
    assert.equal(await label.count(), 1);
    await tab.getByText('Defty has 2 suggested changes for you').waitFor();
    assert.doesNotMatch(await tab.evaluate(() => document.body.innerText), /Deft \(old name\)/, 'the conflicting name shows nowhere');

    // The highlight's time runs out: the clock is paused a little ahead of the page's own time (never at a time
    // already past, however slow the runner), checked still before expiry, then moved past it.
    for (let lead = 250; ; lead *= 2) {
      const now = await tab.evaluate(() => Date.now());
      try {
        await tab.clock.pauseAt(now + lead);
        break;
      } catch (error) {
        if (!/past/i.test(String(error)) || lead >= 32_000) throw error;
      }
    }
    const pausedAt = await tab.evaluate(() => Date.now());
    assert.ok(pausedAt < Date.parse(until), 'paused before the highlight expires');
    assert.equal(await label.count(), 1, 'still drawn just before its time');
    await tab.clock.fastForward(Date.parse(until) - pausedAt + 1_000);
    await tab.clock.resume();
    await label.waitFor({ state: 'detached' });
    assert.equal(await tab.locator('[data-agent-highlight]').count(), 0);
    // Let rendering settle before reading what the editor holds and sent.
    await tab.waitForTimeout(500);

    // I4: the blocks are what was received (plus the remote change), in order, with their ids.
    const shown = await tab.locator('.ProseMirror > [data-id]').evaluateAll((els: Element[]) => els.map((el) => [el.getAttribute('data-id'), el.textContent]));
    assert.deepEqual(shown, [['b1', BLOCKS[0]![1]], ['b2', BLOCKS[1]![1]], ['b3', 'Every failed attempt is logged. Twice.']]);
    // Nothing went back to the server: no update with content, the server's copy and its highlight list unchanged.
    assert.equal(outbound.length, 0, `the editor sent ${outbound.length} update(s) with content`);
    assert.equal(fragment.toString(), serverAfterRemote);
    assert.equal(JSON.stringify(doc.getMap('deft_meta').toJSON()), metaBefore);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI U13 (O5, design 3.2): the "Edited" line under the title is live. When an agent's edit adds an entry to
// `deft_meta.agent_highlights`, the page reads the document again (the editor's onAgentEdit), and the line names the
// agent the API now answers as `last_edited_by`, without a reload.
test('mounted (U13, O5): after an agent edit adds a highlight, the Edited line reads "Edited just now by Defty" without a reload', async () => {
  const css = await appStyles(['src/components/documents', 'src/lib/editor', 'src/app/(app)/d']);
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  try {
    const { doc, texts } = serverDoc(new Date(Date.now() + 30 * 60_000).toISOString());
    // Before the agent's edit: no highlight, and Sam edited it two hours ago.
    doc.getMap('deft_meta').set('agent_highlights', []);
    let agentEdited: string | null = null;
    let documentReads = 0;
    const outbound: Uint8Array[] = [];
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const tab = await context.newPage();
    tab.setDefaultTimeout(8000);
    const errors: string[] = [];
    tab.on('pageerror', (error: Error) => errors.push(error.message));
    await tab.route('**/*', async (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === '/d/doc1') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
      if (url.pathname === '/api/auth/me') {
        return send(200, { user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'member' },
          org: { id: 'org', name: 'Org', slug: 'org', defty_user_id: 'u-defty' } });
      }
      if (url.pathname === '/api/documents/doc1' && method === 'GET') {
        documentReads += 1;
        return send(200, { document: agentEdited
          ? { ...DOCUMENT, last_edited_by: 'u-defty', last_edited_at: agentEdited }
          : { ...DOCUMENT, last_edited_by: 'u-sam', last_edited_at: new Date(Date.now() - 2 * 3_600_000).toISOString() } });
      }
      if (url.pathname === '/api/members' && method === 'GET') return send(200, [{ id: 'viewer', name: 'Viewer', kind: 'human' }, { id: 'u-sam', name: 'Sam Lee', kind: 'human' }]);
      if (url.pathname === '/api/documents/doc1/suggestions' && method === 'GET') return send(200, { mine: [], others: [] });
      if (url.pathname === '/api/spaces' && method === 'GET') return send(200, []);
      return route.abort();
    });
    await playCollab(tab, doc, outbound);
    await tab.goto(`${ORIGIN}/d/doc1`);
    await tab.evaluate((access: string) => {
      localStorage.setItem('deft-access-token', access);
      localStorage.setItem('deft-refresh-token', access);
    }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
    await tab.addScriptTag({ content: await bundle() });
    await tab.getByText(BLOCKS[1]![1]).waitFor();
    await tab.getByText('Edited 2h ago by Sam Lee').waitFor();
    // Past SWR's 2 s deduping of the reads the page made while connecting.
    await tab.waitForTimeout(2_200);
    const readsBefore = documentReads;

    // The agent's edit, as the server writes it: b3 changes and its highlight is added, in one transaction.
    agentEdited = new Date().toISOString();
    doc.transact(() => {
      texts.get('b3')!.insert(texts.get('b3')!.length, ' Defty added this.');
      doc.getMap('deft_meta').set('agent_highlights', [{ blockIds: ['b3'], agentUserId: 'u-defty', askerUserId: 'u-sam', until: new Date(Date.now() + 30 * 60_000).toISOString() }]);
    });
    await tab.locator('[data-agent-highlight-label]', { hasText: 'Defty · for Sam Lee' }).waitFor();
    await tab.getByText('Edited just now by Defty').waitFor();
    assert.ok(documentReads > readsBefore, 'the document was read again');
    assert.equal(await tab.getByText(/by Sam Lee$/).count(), 0, 'the old line is gone');
    assert.equal(outbound.length, 0, 'the editor sent nothing back');
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});
