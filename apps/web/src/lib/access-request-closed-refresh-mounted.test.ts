import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appStyles } from '../../test/mounted/app-styles';

// A request for access closed by someone else survives its list's refresh
// (Connected Docs B3, browser pass fix round 2, the orchestrator's ruling). The
// real /inbox page and the real Share dialog are mounted in Chromium with their
// own SWR lists, the network, socket and auth boundaries replaced (test/mounted).
// Grant or Decline is answered 409 ALREADY_DECIDED; then the list is refreshed
// (the window regains focus, as SWR revalidates) and no longer returns the
// request. The parent keeps "Someone already answered this request." on screen
// with OK, in a neutral row: no document title, no requester name, no role,
// since the reader may have lost access. OK removes it and reloads the list.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const SECOND_ANSWER = 'Someone already answered this request.';

// The Inbox page, or the Share dialog over the document, each under SWR with focus revalidation unthrottled.
const HARNESS = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import InboxPage from ${JSON.stringify(path.join(web, 'src/app/(app)/inbox/page.tsx'))};
import { DocumentShareDialog } from '@/components/documents/document-share-dialog';
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
const surface = window.__variant === 'inbox'
  ? createElement(InboxPage)
  : createElement(DocumentShareDialog, { documentId: 'doc-1', title: 'Board deck', drive: { id: 'drive-1', name: 'Team', kind: 'shared' },
      orgName: 'Deft', scope: 'mounted-session', selfId: 'u-priya', onClose: () => {} });
createRoot(document.getElementById('root')).render(createElement(SWRConfig, { value: { dedupingInterval: 0, focusThrottleInterval: 0 } }, surface));`;

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const result = await build({
    stdin: { contents: HARNESS, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic',
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles(['src/components/access-request-actions.tsx', 'src/app/(app)/inbox/page.tsx', 'src/components/documents/document-share-dialog.tsx']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

const ITEM = {
  id: 'item-1', org_id: 'org-1', user_id: 'u-priya', kind: 'document_access_request', lane: 'needs_you', priority: 'normal', state: 'open_seen',
  source_type: 'document_access_request', source_id: 'req-1', title: 'Sam Lee asked to open Board deck', body: 'Wants to edit', link: '/d/doc-1',
  metadata: { subtype: 'access_request', document_id: 'doc-1', document_title: 'Board deck', requester_user_id: 'u-sam', access_request_id: 'req-1', role_requested: 'edit' },
  last_event_at: '2026-12-05T10:00:00Z', event_count: 1, snoozed_until: null, created_at: '2026-12-05T10:00:00Z', approval: null,
};
const REQUEST = { id: 'req-1', requester: { id: 'u-sam', name: 'Sam Lee' }, role_requested: 'edit', created_at: '2026-12-05T10:00:00Z' };

/**
 * The fake server, in the page. The request is listed until the test calls
 * `__deftCloseRequest()`; a decision on it answers 409 ALREADY_DECIDED. It
 * counts list reads, so the test can see a refresh and the reload after OK.
 */
const SERVER = `(() => {
  window.__deftRequestOpen = true;
  window.__deftListReads = 0;
  window.__deftDecisions = [];
  window.__deftCloseRequest = () => { window.__deftRequestOpen = false; };
  const data = window.__deftTestData;
  return (method, bare) => {
    const decision = /^\\/api\\/documents\\/doc-1\\/access-requests\\/req-1\\/(grant|decline)$/.exec(bare);
    if (decision && method === 'POST') {
      window.__deftDecisions.push(decision[1]);
      return { status: 409, body: { error: 'This request was already answered', code: 'ALREADY_DECIDED' } };
    }
    if (method !== 'GET') return { body: {} };
    if (bare === '/api/attention') {
      window.__deftListReads += 1;
      const items = window.__deftRequestOpen ? [data.item] : [];
      return { body: { session_scope: 'mounted-session', items, counts: { needs_you: { count: items.length, unseen: 0 }, updates: { count: 0, unseen: 0 } }, next_cursor: null } };
    }
    if (bare === '/api/documents/doc-1/access-requests') {
      window.__deftListReads += 1;
      return { body: { requests: window.__deftRequestOpen ? [data.request] : [] } };
    }
    if (bare === '/api/documents/doc-1/shares') return { body: { shares: [] } };
    if (bare === '/api/drives') return { body: { drives: [] } };
    if (bare === '/api/members') return { body: [{ id: 'u-sam', name: 'Sam Lee', kind: 'human', avatar_url: null }, { id: 'u-priya', name: 'Priya Shah', kind: 'human', avatar_url: null }] };
    if (bare === '/api/work-intents') return { body: { intents: [] } };
    if (bare.startsWith('/api/')) return { body: [] };
    return undefined;
  };
})()`;

let browser: any;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});
test.after(async () => { await browser?.close(); });

async function open(variant: 'inbox' | 'share') {
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  page.setDefaultTimeout(8000);
  const errors: Error[] = [];
  page.on('pageerror', (error: Error) => errors.push(error));
  const { js, css } = await bundle();
  const html = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div></body></html>`;
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: html })
    : route.abort());
  await page.goto(`${ORIGIN}/inbox`);
  await page.evaluate(({ data, v }: { data: unknown; v: string }) => { (window as any).__deftTestData = data; (window as any).__variant = v; },
    { data: { item: ITEM, request: REQUEST }, v: variant });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  return { page, errors };
}

const reads = (page: any): Promise<number> => page.evaluate(() => (window as any).__deftListReads as number);
const text = (page: any): Promise<string> => page.evaluate(() => document.body.innerText);

for (const variant of ['inbox', 'share'] as const) {
  const where = variant === 'inbox' ? 'the Inbox page' : 'the Share dialog';

  test(`fix round 2 (${where}): after a 409 ALREADY_DECIDED, a list refresh that drops the request keeps the message and OK in a neutral row; OK removes it and reloads`, async () => {
    const { page, errors } = await open(variant);
    try {
      // The request's row, with its requester and the role asked for.
      await page.getByRole('button', { name: 'Decline', exact: true }).waitFor();
      assert.match(await text(page), /Sam Lee/);

      // Decline is answered: someone already answered it.
      await page.getByRole('button', { name: 'Decline', exact: true }).click();
      await page.getByText(SECOND_ANSWER, { exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => (window as any).__deftDecisions), ['decline']);

      // The server closes the request; the window regains focus and the list is read again without it.
      const before = await reads(page);
      await page.evaluate(() => { (window as any).__deftCloseRequest(); window.dispatchEvent(new Event('focus')); });
      await page.waitForFunction((n: number) => (window as any).__deftListReads > n, before);
      await page.getByRole('button', { name: 'Decline', exact: true }).waitFor({ state: 'detached' });

      // The message and OK stay, well after the refresh.
      await page.waitForTimeout(1000);
      const placeholder = page.locator('[data-closed-access-request]');
      assert.equal(await page.getByText(SECOND_ANSWER, { exact: true }).isVisible(), true, 'the message stays readable');
      assert.equal(await placeholder.count(), 1, 'one neutral row for the closed request');
      const ok = page.getByRole('button', { name: 'OK', exact: true });
      assert.equal(await ok.isVisible(), true, 'OK is there');
      // The neutral row holds only the message and OK: no title, no requester, no role, no Grant or Decline.
      assert.equal((await placeholder.innerText()).replace(/\s+/g, ' ').trim(), `${SECOND_ANSWER} OK`);
      const shown = await text(page);
      assert.doesNotMatch(shown, /Sam Lee/, 'no requester name');
      assert.doesNotMatch(shown, /Wants to edit/, 'no role asked for');
      if (variant === 'inbox') assert.doesNotMatch(shown, /Board deck/, 'no document title');
      assert.equal(await page.getByRole('button', { name: /^Role to grant/ }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Grant', exact: true }).count(), 0);

      // OK removes it and reloads the list.
      const beforeOk = await reads(page);
      await ok.click();
      await page.waitForFunction((n: number) => (window as any).__deftListReads > n, beforeOk);
      assert.equal(await placeholder.count(), 0, 'the neutral row is gone');
      assert.equal(await page.getByText(SECOND_ANSWER, { exact: true }).count(), 0, 'and its message');
      assert.equal(await page.getByRole('button', { name: 'OK', exact: true }).count(), 0, 'and OK');
      assert.deepEqual(errors.map((error) => error.message), []);
    } finally {
      await page.close();
    }
  });
}
