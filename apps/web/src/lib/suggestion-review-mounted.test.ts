import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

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
// - I3: the requester's card lists every changed block.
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
    : createElement(AgentActionCard, { action: config.action, variant: config.variant, onApprove() {}, onReject() {} });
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
};

let css: string | null = null;

async function mount(browser: any, server: Server, config: Record<string, unknown>, width = 390) {
  css ??= await appStyles(['src/components/documents']);
  const tab = await browser.newPage({ viewport: { width, height: 900 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const calls = { gets: 0, applies: [] as any[] };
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
        const text = await bodyText(tab);
        for (const shown of [...TEXTS, 'An outdated note', SUMMARY]) assert.ok(!text.includes(shown), `${label}: no ${shown}`);
        if (kind === 'panel') {
          assert.match(text, status === 403 ? /Only the person who asked/ : /isn’t available any more/);
        } else {
          // Fix round 2 (I1): the card itself falls back to the neutral name, in both variants.
          assert.match(text, /Document edit/, `${label}: the neutral "Document edit"`);
          assert.equal(await tab.locator('a[href*="?review="]').count(), 0, `${label}: no review link`);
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
        const text = await bodyText(tab);
        for (const hidden of [...TEXTS, 'An outdated note', SUMMARY, 'Before and after']) assert.ok(!text.includes(hidden), `${variant} ${status}: no ${hidden}`);
        assert.equal(await tab.locator('a[href*="?review="]').count(), 0, `${variant} ${status}: no review link`);
        assert.deepEqual(errors, []);
        await tab.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test('mounted I3: the requester\'s card lists every changed block, at 390 px, with nothing past the viewport', async () => {
  const browser = await launch();
  try {
    for (const variant of ['review', 'compact']) {
      const action = { id: 'a1', action: 'edit_document', status: 'pending', approval_status: 'pending', approval_tier: 'quick', created_at: new Date().toISOString(),
        params: { document_id: 'doc1', suggestion_id: 'sug1', summary: SUMMARY } };
      const { tab, errors } = await mount(browser, { get: () => ({ status: 200, body: review(4, 8) }) }, { kind: 'card', userId: 'u-sam', variant, action });
      await tab.getByText('New extra 5').waitFor();
      for (let i = 1; i <= 5; i += 1) {
        assert.equal(await tab.locator('del', { hasText: `Old extra ${i}` }).count(), 1, `${variant}: extra block ${i} before`);
        assert.equal(await tab.locator('ins', { hasText: `New extra ${i}` }).count(), 1, `${variant}: extra block ${i} after`);
      }
      assert.equal(await tab.locator('a[href="/d/doc1?review=sug1"]').count(), 1);
      const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${variant}: nothing past the viewport (overflow ${overflow}px)`);
      assert.deepEqual(errors, []);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});
