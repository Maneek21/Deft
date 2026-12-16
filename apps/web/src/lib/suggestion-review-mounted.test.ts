// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { tapSize } from '../../test/mounted/tap-area';

// The suggestion review panel and the approval card's before and after,
// mounted in Chromium with M6's review and apply routes mocked (plan Task M9,
// fix round 1). This is the component harness (DOCS-UI U6): the panel alone,
// holding its own selection, with the app's styles; the page's layout cases
// are in document-suggestion-preview-mounted.test.ts.
// - U6 (b), (c): one primary button. Unticking one of three changes makes it
//   "Accept 2 of 3", which sends the two; unticking all disables it, with
//   "Choose a change to accept".
// - U6 (g): the footer says how agent edits land for the viewer, from their
//   own GET /api/document-settings, and nothing when that read fails.
// - T4 (U6 d): a 409 REVISION_CHANGED on "Accept all" or "Accept 2 of 3"
//   reads the review again (a fresh GET), says so, and the next apply sends
//   the refreshed revision.
// - I5: when that reload fails, the panel says so, shows nothing of the old
//   revision as if refreshed, and loads again on request.
// - I1: a review shown once and then refused (403 or 404) leaves no summary
//   and no block text on screen, in the panel and on the card (rule C4).
// - T2: another person's card, in both variants, holds no document text and
//   no private summary; the review route answers them 403 or 404.
// - I3 (U7 f): the requester's card lists the first three changes, then
//   "Show {k} more", at 390 px, with its buttons 44 px and side by side. Its
//   main button shows the rest before it accepts anything, and waits with a
//   Retry when the changes could not be read (170).
// - U7 (a)–(e): the approval card for a suggested edit (DocumentSuggestionCard
//   inside AgentActionCard, with real onApprove/onReject that call the
//   mocked approval and rejection routes): its words, partial accept through
//   the requester-only apply route, a 409, "Accept all" through the approval
//   route, and another person's card fetching nothing.
// - U7 (g)–(j), P5: a failed Accept all, a failed Reject, a retryable answer,
//   and a retry that recovers, each in both variants.
// - SECFIX: the plain approval card (a note_to_wiki) after a refused
//   Publish: the whole reason, both buttons, in both variants.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => window.location.pathname; export const useParams = () => ({}); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams(window.location.search);',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
  'next/dynamic': "import { createElement, lazy, Suspense } from 'react'; export default function dynamic(load) { const Lazy = lazy(() => load().then((m) => ({ default: m && m.default ? m.default : m }))); return function Dynamic(props) { return createElement(Suspense, { fallback: null }, createElement(Lazy, props)); }; }",
};

const token = (claims: Record<string, string>) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

let bundled: string | null = null;
async function bundle(): Promise<string> {
  if (bundled) return bundled;
  const file = (relative: string) => JSON.stringify(path.join(web, relative));
  const result = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { AuthContext } from ${file('src/lib/auth-context.tsx')};
import { SuggestionReviewPanel } from ${file('src/components/documents/suggestion-review.tsx')};
import { AgentActionCard } from ${file('src/components/agent-action-card.tsx')};
import { api } from ${file('src/lib/api.ts')};
// The card's approve and reject, as chat and the Inbox pass them (U7): the route, its error thrown on a refusal.
async function decide(id, verb) {
  const res = await api.post('/api/agent/actions/' + encodeURIComponent(id) + '/' + verb, {});
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error((body && typeof body.error === 'string' && body.error) || 'Request failed (' + res.status + ')');
  return body;
}
// The panel with its selection held here, as the document page holds it (U6).
function Panel(props) {
  const [unticked, setUnticked] = useState(new Set());
  return createElement(SuggestionReviewPanel, { ...props, unticked, onToggle(id) {
    setUnticked((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  } });
}
window.__mount = (config) => {
  const auth = { user: { id: config.userId, name: 'Viewer' }, org: { id: 'org' }, sessionCacheScope: 'org:' + config.userId + ':s:0' };
  const inner = config.kind === 'panel'
    ? createElement(Panel, { documentId: 'doc1', suggestionId: 'sug1', scope: auth.sessionCacheScope, agentName: 'Defty',
        onClose() { window.__closed = true; }, onSettled(message) { window.__settled = message; } })
    : createElement(AgentActionCard, { action: config.action, variant: config.variant,
        onApprove: () => decide(config.action.id, 'approve'), onReject: () => decide(config.action.id, 'reject') });
  // The SWR cache is kept on window so a test can read what it still holds (fix round 2, N3).
  createRoot(document.getElementById('root')).render(createElement(AuthContext.Provider, { value: auth },
    createElement(SWRConfig, { value: { provider: () => { window.__swrCache = new Map(); return window.__swrCache; }, dedupingInterval: 0 } }, inner)));
};`,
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
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  bundled = result.outputFiles[0].text as string;
  return bundled;
}

const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
const SUMMARY = 'Tighten the retry section';
const TEXTS = ['Retries stop after five attempts or two minutes', 'Retries stop after three attempts', 'Every failed attempt is logged'];
function review(revision: number, blocks = 3) {
  const extra = Array.from({ length: Math.max(0, blocks - 3) }, (_, i) => ({
    block_id: `x${i}`, before: paragraph(`x${i}`, `Old extra ${i + 1}`), after: paragraph(`x${i}`, `New extra ${i + 1}`), conflict: false,
  }));
  return {
    suggestion: {
      id: 'sug1', status: 'pending', asker: { id: 'u-sam', name: 'Sam' }, revision, summary: SUMMARY,
      created_at: '2026-11-30T10:00:00.000Z', expires_at: '2026-12-14T10:00:00.000Z',
      blocks: [
        { block_id: 'b1', before: paragraph('b1', TEXTS[0]!), after: paragraph('b1', TEXTS[1]!), conflict: false },
        { block_id: 'b2', before: null, after: paragraph('b2', TEXTS[2]!), conflict: false },
        { block_id: 'b3', before: paragraph('b3', 'An outdated note'), after: null, conflict: true },
        ...extra,
      ],
    },
  };
}

type Reply = { status: number; body?: unknown };
type Server = {
  /** GET …/suggestions/sug1: the answer for each request, in order (the last one repeats). */
  get: () => Reply;
  /** POST …/apply. */
  apply?: (body: any) => Reply;
  /** GET /api/document-settings (the viewer's own); "suggest_when_open" when not given. */
  settings?: () => Reply;
  /** GET /api/documents/doc1 (the card's document title, U7); the document "Retry policy" when not given. */
  document?: () => Reply;
  /** POST /api/agent/actions/a1/approve and …/reject (U7); approved and rejected when not given. May wait. */
  approve?: () => Reply | Promise<Reply>;
  reject?: () => Reply | Promise<Reply>;
};

const DOC_TITLE = 'Retry policy';

let css: string | null = null;

async function mount(browser: any, server: Server, config: Record<string, unknown>, width = 390) {
  css ??= await appStyles(['src/components', 'src/components/documents']);
  const tab = await browser.newPage({ reducedMotion: 'reduce', viewport: { width, height: 900 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const calls = { gets: 0, docGets: 0, applies: [] as any[], approves: 0, rejects: 0 };
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const send = (r: Reply) => route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body ?? {}) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css: css! }) });
    if (url.pathname === '/api/documents/doc1/suggestions/sug1' && method === 'GET') { calls.gets += 1; return send(server.get()); }
    if (url.pathname === '/api/document-settings' && method === 'GET') {
      return send(server.settings ? server.settings() : { status: 200, body: { agent_edit_mode: 'suggest_when_open' } });
    }
    if (url.pathname === '/api/documents/doc1/suggestions/sug1/apply' && method === 'POST' && server.apply) {
      const body = JSON.parse(request.postData() ?? '{}');
      calls.applies.push(body);
      return send(server.apply(body));
    }
    if (url.pathname === '/api/documents/doc1' && method === 'GET') {
      calls.docGets += 1;
      return send(server.document ? server.document() : { status: 200, body: { document: { id: 'doc1', title: DOC_TITLE } } });
    }
    if (url.pathname === '/api/agent/actions/a1/approve' && method === 'POST') {
      calls.approves += 1;
      return send(server.approve ? await server.approve() : { status: 200, body: { status: 'approved', success: true } });
    }
    if (url.pathname === '/api/agent/actions/a1/reject' && method === 'POST') {
      calls.rejects += 1;
      return send(server.reject ? await server.reject() : { status: 200, body: { status: 'rejected' } });
    }
    // The action itself, as this viewer is sent it: the card reads it when the list had only a part of it (170).
    if (url.pathname === '/api/agent/actions/a1' && method === 'GET' && config.action) return send({ status: 200, body: config.action });
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }) });
  });
  await tab.goto(`${ORIGIN}/page`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: String(config.userId), org_id: 'org', sid: 'session', jti: 'v1' }));
  await tab.addScriptTag({ content: await bundle() });
  await tab.evaluate((c: unknown) => (window as any).__mount(c), config);
  return { tab, errors, calls };
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
/** Fires SWR's reconnect revalidation, as a browser coming back online does. */
const backOnline = (tab: any) => tab.evaluate(() => window.dispatchEvent(new Event('online')));
const bodyText = (tab: any): Promise<string> => tab.evaluate(() => document.body.innerText);
/** Everything the SWR cache holds for the review's key, as JSON (fix round 2, N3). */
const cachedReview = (tab: any): Promise<string> => tab.evaluate(() => {
  const cache = (window as any).__swrCache as Map<string, unknown> | undefined;
  return JSON.stringify([...(cache?.entries() ?? [])].filter(([key]) => String(key).includes('/suggestions/sug1')));
});

/** On the approval card (polish2 r1, review I2): ticks or unticks the change named by its text. */
const toggleText = (tab: any, text: string) => tab.getByRole('checkbox', { name: `Include change: ${text}`, exact: true }).locator('..').click();
/** Ticks or unticks change n (1..m) through its Checkbox's label, as a person does. */
const toggle = (tab: any, n: number) => tab.getByRole('checkbox', { name: `Include change ${n}` }).locator('..').click();

test('mounted U6 (b, c): one primary button: "Accept 2 of 3" sends the two ticked changes; with none ticked it is disabled, "Choose a change to accept"', async () => {
  const browser = await launch();
  try {
    const { tab, errors, calls } = await mount(browser, {
      get: () => ({ status: 200, body: review(4) }),
      apply: () => ({ status: 200, body: { status: 'partially_accepted', applied_block_ids: ['b1', 'b3'], version_id: 'v1' } }),
    }, { kind: 'panel', userId: 'u-sam' }, 1280);
    await tab.getByText(TEXTS[1]!).waitFor();
    // Every change starts ticked: one primary, "Accept all", and no other accept button.
    assert.equal(await tab.getByRole('button', { name: 'Accept all' }).count(), 1);
    assert.equal(await tab.getByRole('button', { name: /^Accept/ }).count(), 1);
    assert.equal(await tab.getByRole('button', { name: 'Reject' }).count(), 1);
    assert.match(await bodyText(tab), /From Defty · /, 'who it is from');

    // (c) Untick all three: disabled, saying why.
    for (const n of [1, 2, 3]) await toggle(tab, n);
    const none = tab.getByRole('button', { name: 'Choose a change to accept' });
    await none.waitFor();
    assert.equal(await none.isDisabled(), true);
    assert.equal(await tab.getByRole('button', { name: /^Accept/ }).count(), 0);

    // (b) Tick 1 and 3 again: "Accept 2 of 3", sending those two at the revision reviewed.
    await toggle(tab, 1);
    await toggle(tab, 3);
    const two = tab.getByRole('button', { name: 'Accept 2 of 3' });
    await two.waitFor();
    assert.equal(await two.isDisabled(), false);
    await two.click();
    await tab.waitForFunction(() => typeof (window as any).__settled === 'string');
    assert.equal(calls.applies.length, 1);
    assert.deepEqual(calls.applies[0].block_ids, ['b1', 'b3']);
    assert.equal(calls.applies[0].revision, 4);
    assert.equal(await tab.evaluate(() => (window as any).__settled), 'Accepted 2 of 3 changes.');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted U6 (g): the footer says how agent edits land for the viewer, links to the setting, and says nothing when the setting can\'t be read', async () => {
  const browser = await launch();
  try {
    const line = 'Agent edits land for you as “Suggest when someone else is in the document”.';
    const shown = await mount(browser, { get: () => ({ status: 200, body: review(4) }) }, { kind: 'panel', userId: 'u-sam' }, 1280);
    await shown.tab.getByText(TEXTS[1]!).waitFor();
    await shown.tab.getByText(line, { exact: false }).waitFor();
    assert.equal(await shown.tab.getByRole('link', { name: 'Change' }).getAttribute('href'), '/settings/documents#agent-edits');
    assert.deepEqual(shown.errors, []);
    await shown.tab.close();

    let settingsReads = 0;
    const failed = await mount(browser, {
      get: () => ({ status: 200, body: review(4) }),
      settings: () => { settingsReads += 1; return { status: 500, body: { error: 'Failed', code: 'INTERNAL_ERROR' } }; },
    }, { kind: 'panel', userId: 'u-sam' }, 1280);
    await failed.tab.getByText(TEXTS[1]!).waitFor();
    for (let waited = 0; settingsReads === 0 && waited < 5000; waited += 50) await failed.tab.waitForTimeout(50);
    await failed.tab.waitForTimeout(300);
    assert.ok(settingsReads >= 1, 'the setting was asked for');
    assert.doesNotMatch(await bodyText(failed.tab), /Agent edits land/);
    assert.equal(await failed.tab.getByRole('link', { name: 'Change' }).count(), 0);
    assert.equal(await failed.tab.getByRole('button', { name: 'Accept all' }).count(), 1, 'the review itself still works');
    assert.deepEqual(failed.errors, []);
    await failed.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted T4 (U6 d): a 409 on "Accept all" or "Accept 2 of 3" reads the review again, says so, and the next apply sends the refreshed revision', async () => {
  const browser = await launch();
  try {
    for (const button of ['Accept 2 of 3', 'Accept all']) {
      let revision = 4;
      let conflictOnce = true;
      const { tab, errors, calls } = await mount(browser, {
        get: () => ({ status: 200, body: review(revision) }),
        apply: () => {
          if (conflictOnce) {
            conflictOnce = false;
            revision = 5; // someone typed: the document moved on
            return { status: 409, body: { error: 'The document changed since you reviewed this suggestion. Review it again.', code: 'REVISION_CHANGED' } };
          }
          return { status: 200, body: { status: 'accepted', applied_block_ids: ['b1', 'b2', 'b3'], version_id: 'v1' } };
        },
      }, { kind: 'panel', userId: 'u-sam' });
      await tab.getByText(TEXTS[1]!).waitFor();
      assert.equal(calls.gets, 1);
      if (button === 'Accept 2 of 3') await toggle(tab, 2);
      await tab.getByRole('button', { name: button }).click();
      await tab.getByText(/changed since you opened this review/).waitFor();
      assert.equal(calls.gets, 2, `${button}: a fresh GET after the 409`);
      assert.equal(calls.applies[0].revision, 4, `${button}: the first apply sent the revision it reviewed`);
      // The selection survives the reload: the same button, the same changes.
      await tab.getByRole('button', { name: button }).click();
      await tab.waitForFunction(() => typeof (window as any).__settled === 'string');
      assert.equal(calls.applies.length, 2);
      assert.equal(calls.applies[1].revision, 5, `${button}: the next apply sends the refreshed revision`);
      assert.deepEqual(calls.applies[0].block_ids, button === 'Accept all' ? 'all' : ['b1', 'b3']);
      assert.deepEqual(calls.applies[1].block_ids, button === 'Accept all' ? 'all' : ['b1', 'b3']);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted I5: when the reload after a 409 fails, the panel says so, hides the old revision, and loads again on request', async () => {
  const browser = await launch();
  try {
    let revision = 4;
    let failReload = false;
    const { tab, errors, calls } = await mount(browser, {
      get: () => (failReload ? { status: 500, body: { error: 'Failed', code: 'INTERNAL_ERROR' } } : { status: 200, body: review(revision) }),
      apply: () => {
        if (revision === 4) {
          revision = 5;
          failReload = true;
          return { status: 409, body: { error: 'x', code: 'REVISION_CHANGED' } };
        }
        return { status: 200, body: { status: 'accepted', applied_block_ids: ['b1'], version_id: 'v1' } };
      },
    }, { kind: 'panel', userId: 'u-sam' });
    await tab.getByText(TEXTS[1]!).waitFor();
    await tab.getByRole('button', { name: 'Accept all' }).click();
    await tab.getByText(/couldn’t be loaded again/).waitFor();
    const text = await bodyText(tab);
    assert.doesNotMatch(text, /were loaded again/, 'it never says it refreshed');
    for (const old of TEXTS) assert.ok(!text.includes(old), `the old revision isn't shown as current: ${old}`);
    assert.equal(await tab.getByRole('button', { name: /^Accept/ }).count(), 0, 'nothing can be accepted from the old revision');
    assert.equal(await tab.getByRole('button', { name: 'Reject' }).count(), 0);
    failReload = false;
    await tab.getByRole('button', { name: 'Load the changes again' }).click();
    await tab.getByText(TEXTS[1]!).waitFor();
    await tab.getByRole('button', { name: 'Accept all' }).click();
    await tab.waitForFunction(() => typeof (window as any).__settled === 'string');
    assert.equal(calls.applies.at(-1).revision, 5, 'the apply after the reload sends the new revision');
    assert.deepEqual(errors, []);
    await tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted I1: a review shown once and then refused (403, 404) leaves no summary and no block text, in the panel and on both cards, and nothing in the cache', async () => {
  const browser = await launch();
  try {
    for (const status of [403, 404]) {
      for (const [kind, variant] of [['panel', null], ['card', 'compact'], ['card', 'review']] as const) {
        const label = `${kind}${variant ? ` (${variant})` : ''} ${status}`;
        let lost = false;
        const { tab, errors } = await mount(browser, {
          get: () => (lost ? { status, body: { error: 'Refused', code: status === 403 ? 'NOT_REQUESTER' : 'NOT_FOUND' } } : { status: 200, body: review(4) }),
        }, kind === 'panel'
          ? { kind, userId: 'u-sam' }
          : { kind, userId: 'u-sam', variant, action: { id: 'a1', action: 'edit_document', status: 'pending', approval_status: 'pending', approval_tier: 'quick', created_at: new Date().toISOString(),
            params: { document_id: 'doc1', suggestion_id: 'sug1', summary: SUMMARY } } });
        await tab.getByText(TEXTS[1]!).waitFor();
        // Before the refusal the requester reads the private summary (the panel's, or the card's title), and the cache holds the review.
        assert.ok((await bodyText(tab)).includes(SUMMARY), `${label}: the summary shows before the refusal`);
        assert.ok((await cachedReview(tab)).includes(TEXTS[1]!), `${label}: the review is cached before the refusal`);
        lost = true;
        await backOnline(tab);
        await tab.waitForFunction((t: string) => !document.body.innerText.includes(t), TEXTS[1]!);
        await tab.waitForFunction((s: string) => !document.body.innerText.includes(s), SUMMARY);
        if (kind === 'card') await tab.waitForFunction((t: string) => !document.body.innerText.includes(t), DOC_TITLE);
        const text = await bodyText(tab);
        for (const shown of [...TEXTS, 'An outdated note', SUMMARY, DOC_TITLE]) assert.ok(!text.includes(shown), `${label}: no ${shown}`);
        if (kind === 'panel') {
          assert.match(text, status === 403 ? /Only the person who asked/ : /isn’t available any more/);
        } else {
          // Fix round 2 (I1): the card itself falls back to the neutral name, in both variants; U7: and waits, with no controls.
          assert.match(text, /Document edit/, `${label}: the neutral "Document edit"`);
          assert.match(text, /Waiting for review/, `${label}: waiting for review`);
          assert.equal(await tab.locator('a[href*="?review="]').count(), 0, `${label}: no review link`);
          assert.equal(await tab.getByRole('checkbox').count(), 0, `${label}: no checkbox`);
          assert.equal(await tab.getByRole('button').count(), 0, `${label}: no button`);
          // The document's title left the cache too.
          await tab.waitForFunction(() => {
            const cache = (window as any).__swrCache as Map<string, any> | undefined;
            return [...(cache?.entries() ?? [])].every(([key, value]) => !/\/api\/documents\/doc1$/.test(String(key)) || value?.data === undefined);
          });
          const cachedDoc = await tab.evaluate(() => JSON.stringify([...(((window as any).__swrCache as Map<string, unknown> | undefined)?.entries() ?? [])]));
          assert.ok(!cachedDoc.includes(DOC_TITLE), `${label}: the cache holds no document title`);
        }
        // Fix round 2 (N3): the cached review was evicted, not just hidden.
        await tab.waitForFunction(() => {
          const cache = (window as any).__swrCache as Map<string, any> | undefined;
          return [...(cache?.entries() ?? [])].every(([key, value]) => !String(key).includes('/suggestions/sug1') || value?.data === undefined);
        });
        const cached = await cachedReview(tab);
        for (const kept of [...TEXTS, 'An outdated note', SUMMARY]) assert.ok(!cached.includes(kept), `${label}: the cache holds no ${kept}`);
        assert.deepEqual(errors, []);
        await tab.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test('mounted U7 review M1: the document read refused (403, 404) after the card was shown leaves no summary, title or block text, nothing cached, and no further reads, in both variants', async () => {
  const browser = await launch();
  try {
    for (const status of [403, 404]) {
      for (const variant of ['compact', 'review']) {
        const label = `${variant} ${status}`;
        let lost = false;
        const { tab, errors, calls } = await mount(browser, {
          get: () => ({ status: 200, body: review(4) }),
          document: () => (lost
            ? { status, body: { error: 'Refused', code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND' } }
            : { status: 200, body: { document: { id: 'doc1', title: DOC_TITLE } } }),
        }, { kind: 'card', userId: 'u-sam', variant, action: { id: 'a1', action: 'edit_document', status: 'pending', approval_status: 'pending', approval_tier: 'quick',
          created_at: new Date().toISOString(), params: { document_id: 'doc1', suggestion_id: 'sug1', summary: SUMMARY } } });
        await tab.getByText(TEXTS[1]!).waitFor();
        await tab.getByText(`In ${DOC_TITLE}`).waitFor();
        // Before the refusal the requester reads the summary, the title and the changes, and both are cached.
        const before = await tab.evaluate(() => JSON.stringify([...(((window as any).__swrCache as Map<string, unknown> | undefined)?.entries() ?? [])]));
        assert.ok(before.includes(DOC_TITLE), `${label}: the document is cached before the refusal`);
        assert.ok(before.includes(TEXTS[1]!), `${label}: the review is cached before the refusal`);

        // The document read now refuses; the review read still answers.
        lost = true;
        const docGetsBefore = calls.docGets;
        await backOnline(tab);
        for (let waited = 0; calls.docGets === docGetsBefore && waited < 5000; waited += 50) await tab.waitForTimeout(50);
        assert.ok(calls.docGets > docGetsBefore, `${label}: the document was read again and refused`);
        await tab.getByText('Waiting for review').waitFor();
        for (const gone of [...TEXTS, SUMMARY, DOC_TITLE]) {
          await tab.waitForFunction((t: string) => !document.body.innerText.includes(t), gone);
        }
        const text = await bodyText(tab);
        for (const hidden of [...TEXTS, 'An outdated note', SUMMARY, DOC_TITLE]) assert.ok(!text.includes(hidden), `${label}: no ${hidden}`);
        assert.match(text, /Document edit/, `${label}: the neutral name`);
        assert.equal(await tab.getByRole('checkbox').count(), 0, `${label}: no checkbox`);
        assert.equal(await tab.getByRole('button').count(), 0, `${label}: no button`);
        assert.equal(await tab.locator('a[href*="?review="]').count(), 0, `${label}: no review link`);

        // Both cache entries are evicted, not just hidden.
        await tab.waitForFunction(() => {
          const cache = (window as any).__swrCache as Map<string, any> | undefined;
          return [...(cache?.entries() ?? [])].every(([key, value]) =>
            !(String(key).includes('/suggestions/sug1') || /\/api\/documents\/doc1$/.test(String(key))) || value?.data === undefined);
        });
        const cached = await tab.evaluate(() => JSON.stringify([...(((window as any).__swrCache as Map<string, unknown> | undefined)?.entries() ?? [])]));
        for (const kept of [...TEXTS, 'An outdated note', SUMMARY, DOC_TITLE]) assert.ok(!cached.includes(kept), `${label}: the cache holds no ${kept}`);

        // No further reads of either: another reconnect asks nothing.
        const settled = { gets: calls.gets, docGets: calls.docGets };
        await backOnline(tab);
        await tab.waitForTimeout(500);
        assert.equal(calls.gets, settled.gets, `${label}: the review is not read again`);
        assert.equal(calls.docGets, settled.docGets, `${label}: the document is not read again`);
        assert.deepEqual(errors, []);
        await tab.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test('mounted T2: another person\'s card, in both variants, holds no document text and no private summary; the route answers them 403 or 404', async () => {
  const browser = await launch();
  try {
    for (const status of [403, 404]) {
      for (const variant of ['review', 'compact']) {
        // What the server sends anyone but the requester: the summary replaced (C4, document-draft-params.ts).
        const action = { id: 'a1', action: 'edit_document', status: 'pending', approval_status: 'pending', approval_tier: 'quick', created_at: new Date().toISOString(),
          params: { document_id: 'doc1', suggestion_id: 'sug1', summary: 'Document edit', summary_bytes: 25 } };
        const { tab, errors, calls } = await mount(browser, {
          get: () => ({ status, body: { error: 'Refused', code: status === 403 ? 'NOT_REQUESTER' : 'NOT_FOUND' } }),
        }, { kind: 'card', userId: 'u-other', variant, action });
        await tab.waitForFunction(() => document.body.innerText.includes('Document edit'));
        for (let waited = 0; calls.gets === 0 && waited < 5000; waited += 50) await tab.waitForTimeout(50);
        // The refusal has landed and rendered.
        await tab.waitForTimeout(300);
        assert.ok(calls.gets >= 1, `${variant} ${status}: the card asked the review route`);
        await tab.getByText('Waiting for review').waitFor();
        const text = await bodyText(tab);
        for (const hidden of [...TEXTS, 'An outdated note', SUMMARY, 'Before and after', DOC_TITLE]) assert.ok(!text.includes(hidden), `${variant} ${status}: no ${hidden}`);
        assert.equal(await tab.locator('a[href*="?review="]').count(), 0, `${variant} ${status}: no review link`);
        assert.equal(await tab.getByRole('checkbox').count(), 0, `${variant} ${status}: no checkbox`);
        assert.equal(await tab.getByRole('button').count(), 0, `${variant} ${status}: no button`);
        assert.deepEqual(errors, []);
        await tab.close();
      }
    }
  } finally {
    await browser.close();
  }
});

/** An edit_document action for the card (U7): the requester's, unless `extra` says otherwise. */
const editAction = (extra: Record<string, unknown> = {}) => ({
  id: 'a1', action: 'edit_document', status: 'pending', approval_status: 'pending', approval_tier: 'quick', created_at: new Date().toISOString(), proposer: 'defty',
  params: { document_id: 'doc1', suggestion_id: 'sug1', summary: SUMMARY }, ...extra,
});
const VARIANTS = ['compact', 'review'] as const;
const box = async (locator: any) => {
  const b = await locator.boundingBox();
  assert.ok(b, 'laid out');
  return b as { x: number; y: number; width: number; height: number };
};

test('mounted I3 (U7 f): at 390 px the requester\'s card shows three changes then "Show 3 more", "Review" shows them without accepting, its two buttons 44 px and side by side, and nothing past the viewport', async () => {
  const browser = await launch();
  try {
    for (const variant of VARIANTS) {
      const { tab, errors, calls } = await mount(browser, { get: () => ({ status: 200, body: review(4, 6) }) }, { kind: 'card', userId: 'u-sam', variant, action: editAction() });
      await tab.getByText(TEXTS[1]!).waitFor();
      assert.equal(await tab.getByRole('checkbox').count(), 3, `${variant}: three rows`);
      assert.equal(await tab.locator('del', { hasText: 'Old extra 1' }).count(), 0, `${variant}: the fourth waits`);
      assert.equal(await tab.getByRole('button', { name: 'Accept all' }).count(), 0, `${variant}: nothing to accept before all was shown`);
      assert.equal(await tab.getByRole('button', { name: 'Show 3 more' }).count(), 1, `${variant}: says how many more`);
      // A double press opens the rest and accepts nothing.
      await tab.getByRole('button', { name: 'Review', exact: true }).dblclick();
      for (let i = 1; i <= 3; i += 1) {
        assert.equal(await tab.locator('del', { hasText: `Old extra ${i}` }).count(), 1, `${variant}: extra block ${i} before`);
        assert.equal(await tab.locator('ins', { hasText: `New extra ${i}` }).count(), 1, `${variant}: extra block ${i} after`);
      }
      const accept = await box(tab.getByRole('button', { name: 'Accept all' }));
      const reject = await box(tab.getByRole('button', { name: 'Reject' }));
      for (const name of ['Accept all', 'Reject']) assert.ok((await tapSize(tab.getByRole('button', { name }))).height >= 44, `${variant}: ${name} takes 44 px`);
      assert.ok(Math.abs(accept.y - reject.y) < 1 && reject.x > accept.x + accept.width - 1, `${variant}: side by side, Accept first`);
      const link = tab.locator('a[href="/d/doc1?review=sug1"]');
      assert.equal(await link.count(), 1);
      const linkBox = await box(link);
      assert.ok(linkBox.height >= 44, `${variant}: the link is 44 px tall`);
      // The buttons above are slim and take a tap 6 px past themselves: that stops where the link begins.
      const top = await link.evaluate((el: HTMLElement) => {
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return [0.15, 0.5, 0.85].every((across) => el.contains(document.elementFromPoint(r.left + r.width * across, r.top + 1)));
      });
      assert.ok(top, `${variant}: a tap at the top edge of the link reaches the link`);
      assert.ok(linkBox.y >= accept.y + accept.height - 1, `${variant}: the link sits on its own line`);
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${variant}: nothing past the viewport (overflow ${overflow}px)`);
      assert.equal(calls.approves, 0, `${variant}: a double press on Review accepts nothing`);
      assert.deepEqual(errors, []);
      await tab.close();

      // The changes could not be read: nothing to accept until they are.
      let broken = true;
      const failed = await mount(browser, { get: () => (broken ? { status: 500, body: { error: 'Down', code: 'INTERNAL_ERROR' } } : { status: 200, body: review(4) }) },
        { kind: 'card', userId: 'u-sam', variant, action: editAction() });
      await failed.tab.getByText('Could not load the changes.', { exact: false }).waitFor();
      assert.equal(await failed.tab.getByRole('button', { name: 'Accept all' }).isDisabled(), true, `${variant}: unread changes are not accepted`);
      broken = false;
      await failed.tab.getByRole('button', { name: 'Retry' }).click();
      await failed.tab.getByText(TEXTS[1]!).waitFor();
      assert.equal(await failed.tab.getByRole('button', { name: 'Accept all' }).isDisabled(), false, `${variant}: read, so it can be accepted`);
      await failed.tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted U7 (a): the requester\'s card says who suggests it and that you asked, the summary, "In {title}", one checkbox per change and one time, and no "Action draft", "Source:" or "Dismiss"', async () => {
  const browser = await launch();
  try {
    for (const variant of VARIANTS) {
      const { tab, errors } = await mount(browser, { get: () => ({ status: 200, body: review(4) }) }, { kind: 'card', userId: 'u-sam', variant, action: editAction() });
      await tab.getByText(TEXTS[1]!).waitFor();
      await tab.getByText(`In ${DOC_TITLE}`).waitFor();
      const text = await bodyText(tab);
      assert.match(text, /Defty suggests a change\. You asked, /, `${variant}: who, and who asked`);
      assert.ok(text.includes(SUMMARY), `${variant}: the summary`);
      assert.match(text, new RegExp(`In ${DOC_TITLE}`), `${variant}: where`);
      assert.equal(await tab.getByRole('checkbox').count(), 3, `${variant}: three checkboxes`);
      assert.equal(await tab.locator('time').count(), 1, `${variant}: exactly one time`);
      // Polish2 fix round 1 (review I2): no change numbers on the card (they could disagree with the document's); each
      // change is named by its text.
      assert.equal(await tab.locator('[data-change-number]').count(), 0, `${variant}: no change numbers`);
      assert.equal(await tab.getByRole('checkbox', { name: /^Include change \d/ }).count(), 0, `${variant}: no numbered names`);
      for (const name of [TEXTS[1]!, TEXTS[2]!, 'An outdated note']) {
        assert.equal(await tab.getByRole('checkbox', { name: `Include change: ${name}`, exact: true }).count(), 1, `${variant}: ${name}`);
      }
      assert.doesNotMatch(text, /(^|\n)\s*[123]\s*(\n|$)/, `${variant}: no bare ordinal`);
      for (const gone of [/Action draft/i, /Source:/, /Dismiss/]) assert.doesNotMatch(text, gone, `${variant}: no ${gone}`);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

test('mounted U7 (b, c, d): "Accept 2 of 3" goes to the apply route with the two and the revision; a 409 there says so with the link; "Accept all" goes to the approval route', async () => {
  const browser = await launch();
  try {
    // (b)
    const partial = await mount(browser, {
      get: () => ({ status: 200, body: review(4) }),
      apply: () => ({ status: 200, body: { status: 'partially_accepted', applied_block_ids: ['b1', 'b3'], version_id: 'v1' } }),
    }, { kind: 'card', userId: 'u-sam', variant: 'compact', action: editAction() });
    await partial.tab.getByText(TEXTS[1]!).waitFor();
    await toggleText(partial.tab, TEXTS[2]!);
    await partial.tab.getByRole('button', { name: 'Accept 2 of 3' }).click();
    await partial.tab.getByText('Accepted 2 of 3 changes').waitFor();
    assert.equal(partial.calls.applies.length, 1);
    assert.deepEqual(partial.calls.applies[0].block_ids, ['b1', 'b3']);
    assert.equal(partial.calls.applies[0].revision, 4);
    assert.equal(partial.calls.approves, 0, '(b) not the approval route');
    assert.deepEqual(partial.errors, []);
    await partial.tab.close();

    // (c)
    const changed = await mount(browser, {
      get: () => ({ status: 200, body: review(4) }),
      apply: () => ({ status: 409, body: { error: 'x', code: 'REVISION_CHANGED' } }),
    }, { kind: 'card', userId: 'u-sam', variant: 'review', action: editAction() });
    await changed.tab.getByText(TEXTS[1]!).waitFor();
    await toggleText(changed.tab, TEXTS[2]!);
    await changed.tab.getByRole('button', { name: 'Accept 2 of 3' }).click();
    await changed.tab.getByText('The document changed since this was suggested. Review it in the document.').waitFor();
    assert.equal(await changed.tab.getByRole('link', { name: 'Review in document' }).getAttribute('href'), '/d/doc1?review=sug1');
    assert.doesNotMatch(await bodyText(changed.tab), /Suggested edit accepted|Accepted 2 of 3/, '(c) still pending');
    assert.deepEqual(changed.errors, []);
    await changed.tab.close();

    // (d)
    const all = await mount(browser, {
      get: () => ({ status: 200, body: review(4) }),
      apply: () => ({ status: 200, body: { status: 'accepted', applied_block_ids: ['b1', 'b2', 'b3'], version_id: 'v1' } }),
    }, { kind: 'card', userId: 'u-sam', variant: 'compact', action: editAction() });
    await all.tab.getByText(TEXTS[1]!).waitFor();
    await all.tab.getByRole('button', { name: 'Accept all' }).click();
    await all.tab.getByText('Suggested edit accepted').waitFor();
    assert.equal(all.calls.approves, 1, '(d) the approval route');
    assert.equal(all.calls.applies.length, 0, '(d) not the apply route');
    assert.deepEqual(all.errors, []);
    await all.tab.close();
  } finally {
    await browser.close();
  }
});

test('mounted U7 (e): another person\'s card, in both variants, says "Document edit" and "Waiting for review", and never reads the review or the document', async () => {
  const browser = await launch();
  try {
    for (const variant of VARIANTS) {
      const { tab, errors, calls } = await mount(browser, { get: () => ({ status: 200, body: review(4) }) }, {
        kind: 'card', userId: 'u-admin', variant,
        action: editAction({ viewer_can_approve: false, viewer_can_reject: false, params: { document_id: 'doc1', suggestion_id: 'sug1', summary: 'Document edit' } }),
      });
      await tab.getByText('Waiting for review').waitFor();
      await tab.waitForTimeout(400);
      const text = await bodyText(tab);
      assert.match(text, /Document edit/, `${variant}: the neutral name`);
      for (const hidden of [...TEXTS, 'An outdated note', SUMMARY, DOC_TITLE]) assert.ok(!text.includes(hidden), `${variant}: no ${hidden}`);
      assert.equal(await tab.getByRole('checkbox').count(), 0, `${variant}: no checkbox`);
      assert.equal(await tab.getByRole('button').count(), 0, `${variant}: no button`);
      assert.equal(await tab.locator('a[href*="?review="]').count(), 0, `${variant}: no review link`);
      assert.equal(calls.gets, 0, `${variant}: the review is never read`);
      assert.equal(calls.docGets, 0, `${variant}: the document is never read`);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

/** The retryable answer retryableApprovalMessage recognizes (agent-action-failed-state.test.ts). */
const RETRYABLE = { status: 'pending', retryable: true, message: 'approved, but it did not complete', error: 'Project not found' };
const RETRYABLE_TEXT = 'This did not complete. It is still waiting for approval, so you can approve it again.';

/** The card is still pending, with the alert: the summary, both buttons enabled, nothing settled. */
async function assertPendingWithAlert(tab: any, label: string, alert: string) {
  const shown = tab.getByRole('alert');
  await shown.waitFor();
  const text = await shown.innerText();
  assert.ok(text.includes(alert), `${label}: the alert says ${alert} (got ${text})`);
  assert.equal(await tab.getByRole('button', { name: 'Accept all' }).isDisabled(), false, `${label}: Accept all enabled`);
  assert.equal(await tab.getByRole('button', { name: 'Reject' }).isDisabled(), false, `${label}: Reject enabled`);
  const body = await bodyText(tab);
  assert.ok(body.includes(SUMMARY), `${label}: still the pending card`);
  assert.doesNotMatch(body, /Suggested edit accepted|Suggested edit rejected/, `${label}: not settled`);
}

test('mounted U7 (g, h, i, j; P5): a failed Accept all, a failed Reject and a retryable answer show on the pending card; a retry clears the alert while busy and recovers', async () => {
  const browser = await launch();
  try {
    for (const variant of VARIANTS) {
      // (g) a failed Accept all.
      const g = await mount(browser, { get: () => ({ status: 200, body: review(4) }), approve: () => ({ status: 500, body: { error: 'Approval failed.', code: 'INTERNAL_ERROR' } }) },
        { kind: 'card', userId: 'u-sam', variant, action: editAction() });
      await g.tab.getByText(TEXTS[1]!).waitFor();
      await g.tab.getByRole('button', { name: 'Accept all' }).click();
      await assertPendingWithAlert(g.tab, `${variant} (g)`, 'Approval failed.');
      assert.equal(g.calls.approves, 1);
      assert.deepEqual(g.errors, []);
      await g.tab.close();

      // (h) a failed Reject.
      const h = await mount(browser, { get: () => ({ status: 200, body: review(4) }), reject: () => ({ status: 500, body: { error: 'Rejection failed on the server.', code: 'INTERNAL_ERROR' } }) },
        { kind: 'card', userId: 'u-sam', variant, action: editAction() });
      await h.tab.getByText(TEXTS[1]!).waitFor();
      await h.tab.getByRole('button', { name: 'Reject' }).click();
      await assertPendingWithAlert(h.tab, `${variant} (h)`, 'Rejection failed on the server.');
      assert.equal(h.calls.rejects, 1);
      assert.deepEqual(h.errors, []);
      await h.tab.close();

      // (i) a retryable answer, then (j) a retry that recovers.
      let release: () => void = () => undefined;
      let attempt = 0;
      const i = await mount(browser, {
        get: () => ({ status: 200, body: review(4) }),
        approve: async () => {
          attempt += 1;
          if (attempt === 1) return { status: 200, body: RETRYABLE };
          await new Promise<void>((resolve) => { release = resolve; });
          return { status: 200, body: { status: 'approved', success: true } };
        },
      }, { kind: 'card', userId: 'u-sam', variant, action: editAction() });
      await i.tab.getByText(TEXTS[1]!).waitFor();
      await i.tab.getByRole('button', { name: 'Accept all' }).click();
      await assertPendingWithAlert(i.tab, `${variant} (i)`, RETRYABLE_TEXT);

      await i.tab.getByRole('button', { name: 'Accept all' }).click();
      for (let waited = 0; attempt < 2 && waited < 5000; waited += 50) await i.tab.waitForTimeout(50);
      assert.equal(attempt, 2, `${variant} (j): the retry reached the route`);
      assert.equal(await i.tab.getByRole('alert').count(), 0, `${variant} (j): the alert clears while busy`);
      assert.equal(await i.tab.getByRole('button', { name: 'Accept all' }).isDisabled(), true, `${variant} (j): busy`);
      release();
      await i.tab.getByText('Suggested edit accepted').waitFor();
      assert.equal(await i.tab.getByRole('alert').count(), 0, `${variant} (j): no alert remains`);
      assert.deepEqual(i.errors, []);
      await i.tab.close();
    }
  } finally {
    await browser.close();
  }
});

/** The server's sentence for a note_to_wiki it will not run (apps/api lib/legacy-notes.ts, NOTE_TO_WIKI_REFUSAL). */
const NOTE_TO_WIKI_REFUSAL = 'That document cannot be published to Knowledge. You can publish a document you created, or one in a drive open to the whole workspace.';

test('mounted SECFIX: a reviewer whose Publish is refused reads the whole reason on the card, in both variants, and keeps its buttons', async () => {
  const browser = await launch();
  try {
    for (const variant of VARIANTS) {
      // An agent's note_to_wiki, read by an admin approving in its place: the card is sent no title.
      const { tab, errors, calls } = await mount(browser, {
        get: () => ({ status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } }),
        approve: () => ({ status: 200, body: { status: 'pending', retryable: true, message: 'approved, but it did not complete', error: NOTE_TO_WIKI_REFUSAL } }),
      }, {
        kind: 'card', userId: 'u-admin', variant,
        action: {
          id: 'a1', action: 'note_to_wiki', status: 'pending', approval_status: 'pending', approval_tier: 'full', created_at: new Date().toISOString(),
          proposer: 'employee', employee_name: 'Scout', source: 'mcp', params: { note_id: 'doc-hidden', type: 'decision' },
          review_level: 'confirm', connected_tool: false, content_withheld: false, content_redacted: false, requested_by_name: 'Ines',
          target: { kind: 'place', id: 'knowledge', name: 'Knowledge' },
        },
      });
      // 170: the compact card opens whole first, and a document they were not shown takes a box that asks.
      if (variant === 'compact') {
        await tab.getByRole('button', { name: 'Review', exact: true }).click();
        await tab.waitForTimeout(700);
      }
      const publish = tab.getByRole('button', { name: 'Publish to workspace' });
      await publish.click();
      const ask = tab.getByRole('dialog');
      await ask.waitFor();
      assert.match(await ask.innerText(), /You are not shown which document this is/, `${variant}: the box says what was not shown`);
      await ask.getByRole('button', { name: 'Publish to workspace' }).click();
      await ask.waitFor({ state: 'detached' });
      const whole = `${RETRYABLE_TEXT} Reason: ${NOTE_TO_WIKI_REFUSAL}`;
      const shown = tab.getByText(RETRYABLE_TEXT, { exact: false });
      await shown.waitFor();
      assert.equal((await shown.innerText()).replace(/\s+/g, ' ').trim(), whole, `${variant}: every word of the reason`);
      // Nothing of it is clipped by the card either.
      const clipped = await shown.evaluate((p: HTMLElement) => p.scrollHeight > p.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1);
      assert.equal(clipped, false, `${variant}: the reason is not clipped`);
      // Still pending: the buttons are there to use, and Dismiss works.
      assert.equal(await publish.isDisabled(), false, `${variant}: Publish to workspace enabled`);
      const dismiss = tab.getByRole('button', { name: 'Dismiss' });
      assert.equal(await dismiss.isDisabled(), false, `${variant}: Dismiss enabled`);
      assert.equal(calls.approves, 1);
      await dismiss.click();
      for (let waited = 0; calls.rejects < 1 && waited < 5000; waited += 50) await tab.waitForTimeout(50);
      assert.equal(calls.rejects, 1, `${variant}: Dismiss reaches the route`);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});

