import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Grant and Decline on a request for access (Connected Docs B3), mounted in Chromium with the API mocked: the
// Inbox row's AccessRequestActions and the Share dialog's AccessRequestDecision (the dialog's pending list renders
// that component for each request). Browser pass F3, the controller's ruling: when the answer says someone already
// answered (409 ALREADY_DECIDED), the row stays with "Someone already answered this request." on screen, its
// Grant, Decline and role controls disabled, and an OK button; onDone (which reloads the list and removes the row)
// runs only when OK is pressed, once. A Grant or Decline that goes through still calls onDone at once.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

// The Share dialog's form (AccessRequestDecision) or the Inbox row's (AccessRequestActions, from the item's metadata).
const HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AccessRequestActions, AccessRequestDecision } from './src/components/access-request-actions';
window.__done = 0;
const onDone = () => { window.__done += 1; };
const item = {
  id: 'item-1', org_id: 'org-1', user_id: 'user-mia', kind: 'document_access_request', lane: 'needs_you', priority: 'normal',
  state: 'open_unseen', source_type: 'document_access_request', source_id: 'req-1', title: 'Sam asked to open Board deck', body: 'Wants to edit',
  link: '/d/doc-1', metadata: { subtype: 'access_request', document_id: 'doc-1', access_request_id: 'req-1', role_requested: 'edit' },
  last_event_at: '2026-12-05T10:00:00Z', event_count: 1, snoozed_until: null, created_at: '2026-12-05T10:00:00Z', approval: null,
};
createRoot(document.getElementById('root')).render(
  <div style={{ width: 360, padding: 16 }}>
    {window.__variant === 'inbox'
      ? <AccessRequestActions item={item} onDone={onDone} />
      : <AccessRequestDecision documentId="doc-1" requestId="req-1" requested="edit" onDone={onDone} />}
  </div>);`;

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
  const css = await appStyles(['src/components/access-request-actions.tsx']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

type Answer = { status: number; body: unknown };

async function open(browser: any, variant: 'inbox' | 'share', answers: { grant?: Answer; decline?: Answer }) {
  const tab = await browser.newPage({ viewport: { width: 390, height: 700 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const posts: string[] = [];
  const { js, css } = await bundle();
  await tab.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    const send = (answer: Answer) => route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/decide') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    const decision = /^\/api\/documents\/doc-1\/access-requests\/req-1\/(grant|decline)$/.exec(url.pathname);
    if (decision && route.request().method() === 'POST') {
      posts.push(decision[1]!);
      const answer = decision[1] === 'grant' ? answers.grant : answers.decline;
      return send(answer ?? { status: 200, body: { success: true } });
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/decide`);
  await tab.evaluate((v: string) => {
    localStorage.setItem('deft-access-token', 'header.e30.signature');
    (window as any).__variant = v;
  }, variant);
  await tab.addScriptTag({ content: js });
  await tab.getByRole('button', { name: 'Decline', exact: true }).waitFor();
  return { tab, errors, posts };
}

const done = (tab: any): Promise<number> => tab.evaluate(() => (window as any).__done as number);
const ALREADY_DECIDED: Answer = { status: 409, body: { error: 'This request was already answered', code: 'ALREADY_DECIDED' } };
const SECOND_ANSWER = 'Someone already answered this request.';

for (const variant of ['inbox', 'share'] as const) {
  const where = variant === 'inbox' ? 'the Inbox row' : 'the Share dialog\'s list';

  test(`F3 (${where}): a 409 ALREADY_DECIDED keeps the row: the message stays, Grant, Decline and the role are disabled, and onDone waits for OK`, async () => {
    const browser = await launch();
    try {
      const { tab, errors, posts } = await open(browser, variant, { decline: ALREADY_DECIDED });
      await tab.getByRole('button', { name: 'Decline', exact: true }).click();
      const message = tab.getByRole('alert').filter({ hasText: SECOND_ANSWER });
      await message.waitFor();
      assert.deepEqual(posts, ['decline']);
      assert.equal(await done(tab), 0, 'the list isn\'t reloaded yet');
      // Still there well after the half second the browser pass saw it for.
      await tab.waitForTimeout(1500);
      assert.equal(await message.isVisible(), true, 'the message stays readable');
      assert.equal(await done(tab), 0, 'still waiting for OK');
      assert.equal(await tab.getByRole('button', { name: 'Grant', exact: true }).isDisabled(), true, 'Grant is disabled');
      assert.equal(await tab.getByRole('button', { name: 'Decline', exact: true }).isDisabled(), true, 'Decline is disabled');
      assert.equal(await tab.getByRole('button', { name: /^Role to grant/ }).isDisabled(), true, 'the role menu is disabled');
      // Disabled controls send nothing.
      await tab.getByRole('button', { name: 'Grant', exact: true }).click({ force: true });
      assert.deepEqual(posts, ['decline'], 'nothing more is sent');

      const ok = tab.getByRole('button', { name: 'OK', exact: true });
      await ok.click();
      assert.equal(await done(tab), 1, 'OK reloads the list, once');
      assert.equal(await tab.getByRole('button', { name: 'OK', exact: true }).count(), 0, 'OK is gone after it is pressed');
      await tab.waitForTimeout(200);
      assert.equal(await done(tab), 1, 'and only once');
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });

  test(`F3 (${where}): a Grant or a Decline that goes through still calls onDone at once, with no OK`, async () => {
    const browser = await launch();
    try {
      for (const action of ['Grant', 'Decline'] as const) {
        const { tab, errors, posts } = await open(browser, variant, {});
        await tab.getByRole('button', { name: action, exact: true }).click();
        await tab.waitForFunction(() => (window as any).__done === 1);
        assert.deepEqual(posts, [action.toLowerCase()]);
        assert.equal(await tab.getByRole('button', { name: 'OK', exact: true }).count(), 0, `${action}: no OK`);
        assert.equal(await tab.getByRole('alert').count(), 0, `${action}: no message`);
        assert.deepEqual(errors, []);
        await tab.close();
      }
    } finally {
      await browser.close();
    }
  });
}

test('F3: an answer that leaves the request open (a failure to try again) keeps the controls and asks for no OK', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, 'share', { decline: { status: 500, body: { error: 'Internal error', code: 'INTERNAL_ERROR' } } });
    await tab.getByRole('button', { name: 'Decline', exact: true }).click();
    await tab.getByRole('alert').waitFor();
    assert.equal(await tab.getByRole('button', { name: 'Decline', exact: true }).isDisabled(), false, 'Decline can be tried again');
    assert.equal(await tab.getByRole('button', { name: 'OK', exact: true }).count(), 0);
    assert.equal(await done(tab), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
