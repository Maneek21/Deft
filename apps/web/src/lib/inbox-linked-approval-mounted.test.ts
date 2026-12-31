import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Release 164, P10 finding 016: an approval link (/inbox?tab=approvals&action=<id>)
// loads further Inbox pages until the approval is listed. The real Inbox page
// and the real useAttention hook run in Chromium; only the Next.js runtime, the
// session, the socket and the approval card are stubbed, and the API is answered
// by page.route.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const STUBS: Record<string, string> = {
  'next/navigation': `const router = { push() {}, replace(value) { window.lastReplace = value; }, refresh() {}, back() {}, prefetch() {} };
export const useRouter = () => router;
export const usePathname = () => window.location.pathname;
export const useSearchParams = () => new URLSearchParams(window.location.search);`,
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  '@/lib/api': `export const storedAccount = () => null; export const api = {
  get: (p) => fetch(p),
  post: (p, body) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
};`,
  '@/lib/socket': 'export const getSocket = () => ({ on() {}, off() {} });',
  '@/lib/auth-context': "export const useAuth = () => ({ sessionCacheScope: 'scope-1', user: { id: 'viewer', org_id: 'org' } });",
  '@/components/agent-action-card': "import { createElement } from 'react'; export function AgentActionCard({ action }) { return createElement('p', null, 'Approval ' + action.id); }",
};

const counts = { needs_you: { count: 2, unseen: 0 }, updates: { count: 0, unseen: 0 } };
const approvalItem = (id: string) => ({
  id: `attention-${id}`,
  kind: 'approval',
  lane: 'needs_you',
  state: 'open_seen',
  title: `Approve ${id}`,
  body: null,
  created_at: '2026-12-05T09:00:00.000Z',
  approval: {
    id, has_receipt: false, proposer: null, source: 'chat', action: 'create_task', params: {},
    approval_tier: 'quick', approval_status: 'pending', result: null, error: null,
    employee_name: null, viewer_can_approve: true, viewer_can_reject: true,
  },
});

async function mountInbox(search: string) {
  const inbox = path.join(web, 'src/app/(app)/inbox/page.tsx');
  const sessionCache = path.join(web, 'src/lib/session-cache.ts');
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import InboxPage from ${JSON.stringify(inbox)};
import { setActiveSessionCacheScope } from ${JSON.stringify(sessionCache)};
setActiveSessionCacheScope('scope-1');
createRoot(document.getElementById('root')).render(
  createElement(SWRConfig, { value: { shouldRetryOnError: false, dedupingInterval: 0, refreshInterval: 0, revalidateOnFocus: false } }, createElement(InboxPage)),
);`,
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
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'inbox-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^(next\/(navigation|link)|@\/lib\/(api|socket|auth-context)|@\/components\/agent-action-card)$/ }, (args: any) => ({ path: args.path, namespace: 'inbox-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'inbox-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
  const tab = await browser.newPage();
  tab.setDefaultTimeout(6000);
  const state = { secondPageFails: true, firstPageRequests: 0, secondPageRequests: 0 };
  await tab.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://127.0.0.1') return route.abort();
    if (url.pathname === '/inbox') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (url.pathname === '/api/attention') {
      if (url.searchParams.get('cursor') === 'page-2') {
        state.secondPageRequests += 1;
        if (state.secondPageFails) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Inbox page failed","code":"TEST"}' });
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: [approvalItem('target')], counts, next_cursor: null }) });
      }
      state.firstPageRequests += 1;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: [approvalItem('first')], counts, next_cursor: 'page-2' }) });
    }
    if (url.pathname.startsWith('/api/attention/')) return route.fulfill({ contentType: 'application/json', body: '{}' });
    return route.abort();
  });
  await tab.goto(`http://127.0.0.1/inbox${search}`);
  await tab.addScriptTag({ content: bundle.outputFiles[0].text });
  return { tab, state, close: () => browser.close() };
}

test('016 mounted: an approval link on a later page loads that page, outlines the approval and gives no closed notice', async () => {
  const f = await mountInbox('?tab=approvals&action=target');
  try {
    f.state.secondPageFails = false;
    await f.tab.locator('#approval-target[data-linked]').waitFor();
    assert.equal(f.state.secondPageRequests, 1);
    assert.equal(await f.tab.getByText('The approval you opened has closed').count(), 0);
  } finally {
    await f.close();
  }
});

test('016 mounted: a failed later page stops the automatic paging and Try again loads it', async () => {
  const f = await mountInbox('?tab=approvals&action=target');
  try {
    for (let waited = 0; f.state.secondPageRequests === 0 && waited < 6000; waited += 50) await f.tab.waitForTimeout(50);
    // Give a runaway loader time to ask again (before the fix: hundreds of requests).
    await f.tab.waitForTimeout(1500);
    assert.equal(f.state.secondPageRequests, 1, 'the failed page is requested once, not in a loop');
    assert.ok(f.state.firstPageRequests <= 2, `first page requested ${f.state.firstPageRequests} times`);
    await f.tab.getByText('Could not load your notifications.').waitFor();
    assert.equal(await f.tab.getByText('The approval you opened has closed').count(), 0, 'a failed load is not reported as a closed approval');

    f.state.secondPageFails = false;
    await f.tab.getByRole('button', { name: 'Try again' }).click();
    await f.tab.locator('#approval-target[data-linked]').waitFor();
    assert.equal(f.state.secondPageRequests, 2);
  } finally {
    await f.close();
  }
});
