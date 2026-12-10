import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The words of an agent's pending document comment on its approval card (6b final review I1), mounted in
// Chromium with a real SWR cache and the API mocked. Browser re-check R3 (fix F4): when
// GET /api/agent/actions/:id/comment-preview refuses (403 or 404: the requester lost the document, or a
// reviewer isn't the requester), the box settles on one neutral line, "This comment isn't available.", with
// no title, quote or text. It never falls back to "Loading the comment…", nothing is read again, and the
// cache keeps no answer for the key. Another error still reads "Could not load the comment. Try again later."

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const SCOPE = 'org:viewer:session:0';
const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

// The preview alone, under SWR with a real Map cache the test can read, and focus revalidation unthrottled.
const HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { PendingCommentPreview } from './src/components/documents/pending-comment-preview';
import { agentCommentPreviewKey } from './src/components/documents/document-keys';
window.__previewKey = agentCommentPreviewKey(${JSON.stringify(SCOPE)}, 'act-c');
const cache = new Map();
window.__swrCache = cache;
createRoot(document.getElementById('root')).render(
  <SWRConfig value={{ provider: () => cache, dedupingInterval: 0, focusThrottleInterval: 0 }}>
    <div style={{ width: 360, padding: 16 }}>
      <PendingCommentPreview actionId="act-c" canReview scope=${JSON.stringify(SCOPE)} />
    </div>
  </SWRConfig>);`;

let bundled: { js: string; css: string } | null = null;
async function bundle(): Promise<{ js: string; css: string }> {
  if (bundled) return bundled;
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    loader: { '.css': 'empty' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: path.join(web, 'test/mounted/next-navigation.tsx') }));
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
      },
    }],
  });
  const css = await appStyles(['src/components/documents/pending-comment-preview.tsx', 'src/components/documents/comment-body.tsx']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

const PREVIEW = {
  comment: {
    document: { id: 'doc-1', title: 'Retry policy' },
    block_id: 'b1',
    quote: 'Retries stop after five attempts',
    body_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Please tighten the retry wording.' }] }] },
  },
};
type Answer = { status: number; body: unknown };
const NOT_FOUND: Answer = { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
const NEUTRAL = 'This comment isn\'t available.';
const LOADING = 'Loading the comment…';

let browser: any;
test.before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
test.after(async () => { await browser?.close(); });

/** Opens the preview; `answers` gives the preview read's answers in order (the last one repeats). */
async function open(answers: Answer[]) {
  const tab = await browser.newPage({ viewport: { width: 390, height: 844 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const reads: number[] = [];
  const { js, css } = await bundle();
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const send = (answer: Answer) => route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/preview') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    if (url.pathname === '/api/agent/actions/act-c/comment-preview' && request.method() === 'GET') {
      reads.push(Date.now());
      return send(answers[Math.min(reads.length - 1, answers.length - 1)]!);
    }
    if (url.pathname === '/api/native-mentions/capabilities') return send({ status: 200, body: { enabled: false } });
    if (url.pathname === '/api/native-mentions/resolve') return send({ status: 200, body: { items: [] } });
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/preview`);
  await tab.evaluate((access: string) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
  }, token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }));
  // Every text the box shows, in order, from the first render on.
  // (A string, not a function: tsx would name an inner function with a helper the page doesn't have.)
  await tab.evaluate(`(() => {
    window.__boxTexts = [];
    new MutationObserver(function () {
      var box = document.querySelector('section[aria-label="Comment to add"]');
      var text = box ? (box.textContent || '').split(String.fromCharCode(10)).join(' ').split(' ').filter(Boolean).join(' ') : '';
      var list = window.__boxTexts;
      if (list[list.length - 1] !== text) list.push(text);
    }).observe(document.getElementById('root'), { subtree: true, childList: true, characterData: true });
  })()`);
  await tab.addScriptTag({ content: js });
  return { tab, errors, reads };
}

const boxTexts = (tab: any): Promise<string[]> => tab.evaluate(() => (window as any).__boxTexts as string[]);
const cachedData = (tab: any): Promise<unknown> => tab.evaluate(() => (window as any).__swrCache.get((window as any).__previewKey)?.data ?? null);
/** Lets the eviction effect and any revalidation run: ticks, then a focus and a visibility change. */
async function settle(tab: any) {
  await tab.waitForTimeout(300);
  await tab.evaluate(() => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
  await tab.waitForTimeout(700);
  await tab.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await tab.waitForTimeout(500);
}

/** After the neutral line first shows, the box never reads anything else. */
function afterNeutral(texts: string[]): string[] {
  const first = texts.findIndex((text) => text === NEUTRAL);
  return first < 0 ? [] : texts.slice(first);
}

test('F4: a first read refused 404 settles on "This comment isn\'t available.", never "Loading the comment…", with nothing read again and nothing cached', async () => {
  const { tab, errors, reads } = await open([NOT_FOUND]);
  try {
    await tab.getByText(NEUTRAL, { exact: true }).waitFor();
    await settle(tab);
    assert.equal(await tab.getByText(NEUTRAL, { exact: true }).isVisible(), true, 'the neutral line stays');
    assert.equal(await tab.getByText(LOADING).count(), 0, 'not loading');
    const texts = await boxTexts(tab);
    assert.deepEqual([...new Set(afterNeutral(texts))], [NEUTRAL], `once settled, only the neutral line: ${JSON.stringify(texts)}`);
    assert.equal(reads.length, 1, 'no second read');
    assert.equal(await cachedData(tab), null, 'no answer cached for the key');
    assert.doesNotMatch(texts.join(' '), /Retry policy|Retries stop|tighten/, 'no title, quote or words, ever');
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
});

test('F4: a preview shown, then refused 404 on a focus revalidation, gives way to the neutral line; the old answer is evicted and nothing is read again', async () => {
  const { tab, errors, reads } = await open([{ status: 200, body: PREVIEW }, NOT_FOUND]);
  try {
    await tab.getByText('Please tighten the retry wording.').waitFor();
    assert.match(await tab.locator('section[aria-label="Comment to add"]').innerText(), /Retry policy/);
    await tab.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await tab.getByText(NEUTRAL, { exact: true }).waitFor();
    assert.equal(reads.length, 2, 'the focus read was refused');
    await settle(tab);
    const box = (await tab.locator('section[aria-label="Comment to add"]').innerText()).replace(/\s+/g, ' ').trim();
    assert.equal(box, NEUTRAL, 'only the neutral line: no title, quote or words');
    const texts = await boxTexts(tab);
    assert.deepEqual([...new Set(afterNeutral(texts))], [NEUTRAL], `once settled, only the neutral line: ${JSON.stringify(texts)}`);
    assert.equal(await cachedData(tab), null, 'the old answer is evicted');
    assert.equal(reads.length, 2, 'nothing is read again');
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
});

test('F4: a 500 still reads "Could not load the comment. Try again later.", not the neutral line', async () => {
  const { tab, errors } = await open([{ status: 500, body: { error: 'Internal error', code: 'INTERNAL_ERROR' } }]);
  try {
    await tab.getByText('Could not load the comment. Try again later.', { exact: true }).waitFor();
    assert.equal(await tab.getByText(NEUTRAL, { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
});
