// Mounted checks for DocumentPage update throttling and DocumentSubpages reopen refresh.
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
const CLOCK_START = new Date('2026-11-27T09:00:00Z');

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/dynamic': "import { createElement, lazy, Suspense } from 'react'; export default function dynamic(load, options = {}) { const Lazy = lazy(() => load().then((m) => ({ default: m && m.default ? m.default : m }))); return function Dynamic(props) { return createElement(Suspense, { fallback: options.loading ? createElement(options.loading) : null }, createElement(Lazy, props)); }; }",
};

function makeToken(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function makeDoc(id: string, title: string) {
  return {
    id,
    title,
    icon: null,
    drive: { id: 'd1', name: 'Engineering', kind: 'open' },
    folder_id: null,
    parent_document_id: null,
    breadcrumb: [{ type: 'drive', id: 'd1', title: 'Engineering' }, { type: 'document', id, title }],
    role: 'edit',
    last_edited_by: 'u-ana',
    last_edited_at: CLOCK_START.toISOString(),
    is_template: false,
    live: false,
    content_json: {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { id: 'b1', level: 2 }, content: [{ type: 'text', text: title }] },
        { type: 'paragraph', attrs: { id: 'b2' }, content: [{ type: 'text', text: `Body of ${title}` }] },
      ],
    },
  };
}

function treeDocRow(over: Record<string, unknown>) {
  return {
    id: 'doc1',
    drive_id: 'd1',
    folder_id: null,
    parent_document_id: null,
    title: 'Launch spec',
    icon: null,
    position: 0,
    updated_at: CLOCK_START.toISOString(),
    ...over,
  };
}

async function eventually(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function pauseFakeClock(tab: any): Promise<void> {
  for (let lead = 250; ; lead *= 2) {
    const now = await tab.evaluate(() => Date.now());
    try {
      await tab.clock.pauseAt(now + lead);
      break;
    } catch (error) {
      if (!/past/i.test(String(error)) || lead >= 32_000) throw error;
    }
  }
}

let browser: any;
let bundled: { js: string; css: string };

before(async () => {
  const pagePath = path.join(web, 'src/components/documents/document-page.tsx');
  const authPath = path.join(web, 'src/lib/auth-context.tsx');
  const socketPath = path.join(web, 'src/lib/socket.ts');
  const eventsPath = path.join(web, 'src/lib/document-events.ts');
  const result = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DocumentPage } from ${JSON.stringify(pagePath)};
import { AuthProvider } from ${JSON.stringify(authPath)};
import { getSocket } from ${JSON.stringify(socketPath)};
import { DOCUMENT_UPDATED_EVENT } from ${JSON.stringify(eventsPath)};
window.__deftGetSocket = getSocket;
window.__deftAnnouncements = [];
window.addEventListener(DOCUMENT_UPDATED_EVENT, (event) => {
  window.__deftAnnouncements.push(event.detail?.id ?? null);
});
function Harness() {
  const [docId, setDocId] = useState('doc1');
  window.__deftSetDocId = setDocId;
  return docId ? createElement(DocumentPage, { key: docId, documentId: docId }) : createElement('p', null, 'Left document');
}
createRoot(document.getElementById('root')).render(createElement(AuthProvider, null, createElement(Harness)));`,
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
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/(link|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles([
    'src/components/documents',
    'src/lib/editor',
    'src/components/empty-state.tsx',
    'src/components/overlay-primitives.tsx',
  ]);
  bundled = { js: result.outputFiles[0].text as string, css };
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(async () => {
  await browser?.close();
});

type Counts = {
  doc: number;
  suggestions: number;
  mentionedIn: number;
  tree: number;
  doc2: number;
};

type MountedHarness = {
  context: any;
  tab: any;
  counts: Counts;
  errors: string[];
  emitUpdated: (payload: Record<string, unknown>, times?: number) => Promise<void>;
  announcements: () => Promise<Array<string | null>>;
  clearAnnouncements: () => Promise<void>;
  close: () => Promise<void>;
};

async function openHarness(handlers: {
  docReply: () => { status: number; body: unknown };
  treeReply?: () => { status: number; body: unknown };
  waitForMentionedIn?: boolean;
  holdIdleCallbacks?: boolean;
}): Promise<MountedHarness> {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });
  await context.clock.install({ time: CLOCK_START });
  if (handlers.holdIdleCallbacks) {
    await context.addInitScript(() => {
      const queued: Array<() => void> = [];
      (window as any).requestIdleCallback = (cb: () => void) => {
        queued.push(cb);
        return queued.length;
      };
      (window as any).cancelIdleCallback = () => {};
      (window as any).__deftFlushIdle = () => {
        while (queued.length > 0) queued.shift()!();
      };
    });
  }
  const tab = await context.newPage();
  tab.setDefaultTimeout(8_000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));

  const counts: Counts = { doc: 0, suggestions: 0, mentionedIn: 0, tree: 0, doc2: 0 };

  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/d/doc1') {
      return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css: bundled.css }) });
    }
    if (url.pathname === '/api/auth/me') {
      return send(200, {
        user: { id: 'viewer', name: 'Viewer', email: 'viewer@example.test', timezone: 'UTC', role: 'member' },
        org: { id: 'org', name: 'Acme', slug: 'acme' },
      });
    }
    if (url.pathname === '/api/documents/doc1') {
      counts.doc += 1;
      const reply = handlers.docReply();
      return send(reply.status, reply.body);
    }
    if (url.pathname === '/api/documents/doc2') {
      counts.doc2 += 1;
      return send(200, { document: makeDoc('doc2', 'Second page') });
    }
    if (url.pathname === '/api/documents/doc1/suggestions') {
      counts.suggestions += 1;
      return send(200, { pending: [], pending_for_others: 0 });
    }
    if (url.pathname === '/api/documents/doc1/mentioned-in') {
      counts.mentionedIn += 1;
      return send(200, { mentioned_in: [] });
    }
    if (url.pathname === '/api/documents/doc1/knowledge' || url.pathname === '/api/documents/doc2/knowledge') {
      return send(200, { pages: [] });
    }
    if (url.pathname === '/api/documents/doc1/comments' || url.pathname === '/api/documents/doc2/comments') {
      return send(200, []);
    }
    if (url.pathname === '/api/documents/doc2/suggestions') {
      return send(200, { pending: [], pending_for_others: 0 });
    }
    if (url.pathname === '/api/documents/doc2/mentioned-in') {
      return send(200, { mentioned_in: [] });
    }
    if (url.pathname === '/api/documents/capabilities') {
      return send(200, { import_export_enabled: false });
    }
    if (url.pathname === '/api/members') {
      return send(200, [{ id: 'u-ana', name: 'Ana Rao', kind: 'human', avatar_url: null }]);
    }
    if (url.pathname === '/api/spaces') {
      return send(200, []);
    }
    if (url.pathname === '/api/drives') {
      return send(200, {
        notes_move_pending: false,
        drives: [{
          id: 'd1', name: 'Engineering', icon: null, kind: 'open', system_key: null,
          role: 'edit', default_role: 'edit', frozen: false, pinned: false, admin_listed: false,
          is_member: false, is_mine: false, owner_name: null,
        }],
      });
    }
    if (url.pathname === '/api/drives/d1/tree') {
      counts.tree += 1;
      const reply = handlers.treeReply
        ? handlers.treeReply()
        : { status: 200, body: { folders: [], documents: [treeDocRow({})] } };
      return send(reply.status, reply.body);
    }
    return send(200, {});
  });

  await tab.goto(`${ORIGIN}/d/doc1`);
  await tab.evaluate((tok: string) => {
    localStorage.setItem('deft-access-token', tok);
    localStorage.setItem('deft-refresh-token', tok);
  }, makeToken({ id: 'viewer', org_id: 'org', sid: 's1' }));
  await tab.addScriptTag({ content: bundled.js });
  await tab.getByText('Body of Launch spec').waitFor({ timeout: 5_000 });
  if (handlers.waitForMentionedIn !== false) {
    await eventually(() => counts.mentionedIn >= 1 && counts.suggestions >= 1, 'initial reads settled');
  }
  await pauseFakeClock(tab);

  const emitUpdated = async (payload: Record<string, unknown>, times = 1) => {
    await tab.evaluate(({ p, n }: { p: Record<string, unknown>; n: number }) => {
      const tok = localStorage.getItem('deft-access-token') || '';
      const socket = (window as any).__deftGetSocket(tok);
      const listeners = socket.listeners('document:updated').slice();
      for (let i = 0; i < n; i += 1) {
        for (const listener of listeners) listener(p);
      }
    }, { p: payload, n: times });
  };

  const announcements = () => tab.evaluate(() => (window as any).__deftAnnouncements as Array<string | null>);
  const clearAnnouncements = () => tab.evaluate(() => { (window as any).__deftAnnouncements = []; });

  return {
    context,
    tab,
    counts,
    errors,
    emitUpdated,
    announcements,
    clearAnnouncements,
    close: () => context.close(),
  };
}

test('single document:updated reads once at once, and a burst of ten reads twice with the final state shown', { timeout: 30_000 }, async () => {
  let title = 'Launch spec';
  const h = await openHarness({
    docReply: () => ({ status: 200, body: { document: makeDoc('doc1', title) } }),
  });
  try {
    // 1. One event alone acts at once, with no second round after a second.
    const beforeSingle = { ...h.counts };
    title = 'Launch spec v2';
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 1);
    await h.tab.getByText('Body of Launch spec v2').waitFor({ timeout: 3_000 });
    await eventually(
      () => h.counts.doc === beforeSingle.doc + 1
        && h.counts.suggestions === beforeSingle.suggestions + 1
        && h.counts.mentionedIn === beforeSingle.mentionedIn + 1,
      'single event triggers one round of readings immediately',
    );
    assert.deepEqual(await h.announcements(), ['doc1'], 'announceDocumentUpdated fires on the event');

    await h.tab.clock.runFor(1_500);
    assert.equal(h.counts.doc, beforeSingle.doc + 1, 'no trailing read after a single event');
    assert.equal(h.counts.suggestions, beforeSingle.suggestions + 1);
    assert.equal(h.counts.mentionedIn, beforeSingle.mentionedIn + 1);

    // 2. Ten events in a row make two rounds (first at once, last after 1 s), not ten,
    //    announceDocumentUpdated still runs on every event, and the last state is shown.
    await h.clearAnnouncements();
    const beforeBurst = { ...h.counts };
    title = 'Burst first';
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 1);
    await h.tab.getByText('Body of Burst first').waitFor({ timeout: 3_000 });
    title = 'Burst final';
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 9);

    assert.equal((await h.announcements()).length, 10, 'announceDocumentUpdated runs on all ten events');
    assert.equal(h.counts.doc - beforeBurst.doc, 1, 'only the leading round runs before the wait');
    assert.equal(h.counts.suggestions - beforeBurst.suggestions, 1);
    assert.equal(h.counts.mentionedIn - beforeBurst.mentionedIn, 1);

    // Before 1 s elapses, still only one round.
    await h.tab.clock.runFor(500);
    assert.equal(h.counts.doc - beforeBurst.doc, 1, 'no second round before 1 s');

    // Past 1 s: the trailing round runs and shows the final state.
    await h.tab.clock.runFor(600);
    await h.tab.getByText('Body of Burst final').waitFor({ timeout: 3_000 });
    await eventually(
      () => h.counts.doc === beforeBurst.doc + 2
        && h.counts.suggestions === beforeBurst.suggestions + 2
        && h.counts.mentionedIn === beforeBurst.mentionedIn + 2,
      'trailing round completes after 1 s',
    );
    await h.tab.clock.runFor(1_500);
    assert.equal(h.counts.doc - beforeBurst.doc, 2, 'ten events cause exactly two doc reads');
    assert.equal(h.counts.suggestions - beforeBurst.suggestions, 2, 'ten events cause exactly two suggestions reads');
    assert.equal(h.counts.mentionedIn - beforeBurst.mentionedIn, 2, 'ten events cause exactly two mentioned-in reads');
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('a key change while waiting does not drop the trailing read, and a burst ending in 403 reaches lost access', { timeout: 30_000 }, async () => {
  let reply: { status: number; body: unknown } = { status: 200, body: { document: makeDoc('doc1', 'Launch spec') } };
  const h = await openHarness({
    docReply: () => reply,
    waitForMentionedIn: false,
    holdIdleCallbacks: true,
  });
  try {
    // Trigger a burst before mentionedInKey is active, then activate it mid-wait.
    assert.equal(h.counts.mentionedIn, 0, 'mentioned-in key is not active when the burst begins');
    const before = { ...h.counts };
    reply = { status: 200, body: { document: makeDoc('doc1', 'During key change') } };
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 1);
    await h.tab.getByText('Body of During key change').waitFor({ timeout: 3_000 });
    assert.equal(h.counts.mentionedIn, 0, 'mentioned-in key is still inactive after leading read');

    reply = { status: 200, body: { document: makeDoc('doc1', 'After key change') } };
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 3);

    // Activate mentionedInKey before the 1 s wait ends.
    await h.tab.clock.runFor(250);
    await h.tab.evaluate(() => { (window as any).__deftFlushIdle(); });
    await eventually(() => h.counts.mentionedIn >= 1, 'mentionedInKey became active during wait');
    assert.equal(h.counts.doc - before.doc, 1, 'trailing doc read still waiting after key change');

    await h.tab.clock.runFor(850);
    await h.tab.getByText('Body of After key change').waitFor({ timeout: 3_000 });
    assert.equal(h.counts.doc - before.doc, 2, 'trailing read was not lost across key change');

    // Let cooldown settle, then send a burst whose final state is 403 refusal.
    await h.tab.clock.runFor(1_100);
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 1);
    await eventually(() => h.counts.doc === before.doc + 3, 'leading read before revocation');
    reply = { status: 403, body: { error: 'Forbidden', code: 'FORBIDDEN' } };
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 5);
    await h.tab.clock.runFor(1_050);
    await h.tab.getByText("You don't have access to this document").waitFor({ timeout: 3_000 });
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('leaving with a waiting update cancels the timer, reads the final revision on quick return, and stays quiet after sign-out', { timeout: 30_000 }, async () => {
  let doc1Title = 'Launch spec';
  const h = await openHarness({
    docReply: () => ({ status: 200, body: { document: makeDoc('doc1', doc1Title) } }),
  });
  try {
    // Queue a trailing read on doc1 (revision 2), then switch to doc2 before the 1 s wait ends.
    const before = h.counts.doc;
    doc1Title = 'Revision 1';
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 1);
    await h.tab.getByText('Body of Revision 1').waitFor({ timeout: 3_000 });
    assert.equal(h.counts.doc, before + 1, 'leading read ran on doc1');

    doc1Title = 'Revision 2';
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 3);

    await h.tab.evaluate(() => { (window as any).__deftSetDocId('doc2'); });
    await h.tab.getByText('Body of Second page').waitFor({ timeout: 3_000 });
    const doc1ReadsAfterSwitch = h.counts.doc;

    // While away on doc2, the old timer must not fire for doc1.
    await h.tab.clock.runFor(400);
    assert.equal(h.counts.doc, doc1ReadsAfterSwitch, 'no trailing read runs for doc1 while away');

    // Return to doc1 within 2 s (inside SWR dedupe): the waiting revision 2 is read and shown.
    await h.tab.evaluate(() => { (window as any).__deftSetDocId('doc1'); });
    await h.tab.getByText('Body of Revision 2').waitFor({ timeout: 3_000 });
    assert.equal(h.counts.doc, doc1ReadsAfterSwitch + 1, 'returning within 2 s reads the waiting revision once');

    // Wait out cooldown, queue another trailing read, then sign out before 1 s: nothing runs after sign-out.
    await h.tab.clock.runFor(1_100);
    const beforeSignOut = h.counts.doc;
    await h.emitUpdated({ id: 'doc1', drive_id: 'd1' }, 4);
    await eventually(() => h.counts.doc === beforeSignOut + 1, 'leading read ran before sign-out');

    await h.tab.evaluate(() => {
      const other = document.body.appendChild(document.createElement('iframe'));
      other.contentWindow!.localStorage.clear();
    });
    await h.tab.getByText('Body of Revision 2').waitFor({ state: 'detached', timeout: 3_000 });
    await h.tab.clock.runFor(1_500);
    assert.equal(h.counts.doc, beforeSignOut + 1, 'no trailing read runs after sign-out');
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('reopening Subpages within 2 s refreshes changes made while closed without double-fetching on first open', { timeout: 30_000 }, async () => {
  let subpages = [
    treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
    treeDocRow({ id: 'sub-2', parent_document_id: 'doc1', title: 'Old notes', position: 1 }),
  ];
  const h = await openHarness({
    docReply: () => ({ status: 200, body: { document: makeDoc('doc1', 'Launch spec') } }),
    treeReply: () => ({ status: 200, body: { folders: [], documents: [treeDocRow({}), ...subpages] } }),
  });
  try {
    const section = h.tab.getByRole('region', { name: 'Subpages' });
    const toggle = section.getByRole('button', { name: 'Subpages' });

    // First open: loads once, no duplicate request.
    await toggle.click();
    await section.getByRole('link', { name: 'Costs' }).waitFor({ timeout: 3_000 });
    await section.getByRole('link', { name: 'Old notes' }).waitFor({ timeout: 3_000 });
    await h.tab.clock.runFor(100);
    assert.equal(h.counts.tree, 1, 'first open makes exactly one tree request');

    // Close, rename one subpage and delete the other, reopen within 2 s (inside SWR dedupe).
    await toggle.click();
    subpages = [
      treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Budget', position: 0 }),
    ];
    await h.tab.clock.runFor(200);
    await toggle.click();
    await section.getByRole('link', { name: 'Budget' }).waitFor({ timeout: 3_000 });
    assert.equal(await section.getByRole('link', { name: 'Old notes' }).count(), 0, 'deleted subpage is gone');
    assert.equal(h.counts.tree, 2, 'reopening within 2 s makes one fresh tree request');

    // Close and reopen after > 2 s: still only one request per opening (no double fetch).
    await toggle.click();
    subpages = [
      treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Budget v2', position: 0 }),
    ];
    await h.tab.clock.runFor(3_000);
    await toggle.click();
    await section.getByRole('link', { name: 'Budget v2' }).waitFor({ timeout: 3_000 });
    await h.tab.clock.runFor(200);
    assert.equal(h.counts.tree, 3, 'reopening after 3 s makes only one fresh tree request');

    // Open list coalesces a burst of 10 drive events into 2 reads (first at once, last after 1 s),
    // and a change still waiting when the list closes is read on reopen.
    subpages = [
      treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Budget v3', position: 0 }),
    ];
    await h.emitUpdated({ id: 'sub-1', drive_id: 'd1' }, 1);
    await section.getByRole('link', { name: 'Budget v3' }).waitFor({ timeout: 3_000 });
    assert.equal(h.counts.tree, 4, 'first drive event reads at once');

    subpages = [
      treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Budget v4', position: 0 }),
    ];
    await h.emitUpdated({ id: 'sub-1', drive_id: 'd1' }, 9);
    await h.tab.clock.runFor(500);
    assert.equal(h.counts.tree, 4, 'remaining burst events wait for the 1 s window');
    await h.tab.clock.runFor(600);
    await section.getByRole('link', { name: 'Budget v4' }).waitFor({ timeout: 3_000 });
    assert.equal(h.counts.tree, 5, 'trailing drive read shows final subpage state');

    // A change queued during cooldown, then list closed and reopened: read once on reopen.
    subpages = [
      treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Budget v5', position: 0 }),
    ];
    await h.emitUpdated({ id: 'sub-1', drive_id: 'd1' }, 1);
    await toggle.click();
    await toggle.click();
    await section.getByRole('link', { name: 'Budget v5' }).waitFor({ timeout: 3_000 });
    assert.equal(h.counts.tree, 6, 'waiting change before close is read once on reopen');

    // Closing removes listener and stops further reads.
    await toggle.click();
    await h.emitUpdated({ id: 'sub-1', drive_id: 'd1' }, 3);
    await h.tab.clock.runFor(1_500);
    assert.equal(h.counts.tree, 6, 'closed list ignores drive events');
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('reopening Subpages after a failed first load makes one request', { timeout: 30_000 }, async () => {
  let failFirst = true;
  const h = await openHarness({
    docReply: () => ({ status: 200, body: { document: makeDoc('doc1', 'Launch spec') } }),
    treeReply: () => {
      if (failFirst) {
        failFirst = false;
        return { status: 500, body: { error: 'Temporary failure', code: 'INTERNAL_ERROR' } };
      }
      return {
        status: 200,
        body: {
          folders: [],
          documents: [
            treeDocRow({}),
            treeDocRow({ id: 'sub-1', parent_document_id: 'doc1', title: 'Costs', position: 0 }),
          ],
        },
      };
    },
  });
  try {
    const section = h.tab.getByRole('region', { name: 'Subpages' });
    const toggle = section.getByRole('button', { name: 'Subpages' });

    await toggle.click();
    await section.getByText("Couldn't load subpages.").waitFor({ timeout: 3_000 });
    assert.equal(h.counts.tree, 1, 'failed first load makes one request');

    await toggle.click();
    await h.tab.clock.runFor(200);
    await toggle.click();
    await section.getByRole('link', { name: 'Costs' }).waitFor({ timeout: 3_000 });
    await h.tab.clock.runFor(200);
    assert.equal(h.counts.tree, 2, 'reopening after a failed load makes only one request');
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});
