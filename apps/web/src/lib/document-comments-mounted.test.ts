import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// 6b final review, the Comments panel (S6) mounted in Chromium with the API mocked:
// - I2: typing @ in a new comment or a reply offers the people chat's @ autocomplete offers this viewer
//   (GET /api/members, which the people rule already filtered), and choosing one posts a body carrying
//   that person's native mention node, the form S1 reads. It works with DEFT_NATIVE_MENTIONS_ENABLED off
//   (the capability answers false here): that flag gates only S3's scan of document bodies.
// - I3: thread and reply bodies show their native mentions through the authorised renderer
//   (POST /api/native-mentions/resolve, per viewer); a person the viewer can't see reads as its neutral
//   placeholder, never a name stored in the body.

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

const HARNESS = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { CommentsPanel } from './src/components/documents/comments-panel';
const props = window.__props;
createRoot(document.getElementById('root')).render(
  <div style={{ width: 320 }}>
    <CommentsPanel documentId="doc1" scope="org:viewer:session:0" role={props.role} selfId="viewer" draft={props.draft}
      onDraftDone={() => {}} activeId={null} onActivate={() => {}} />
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
  const css = await appStyles(['src/components/documents', 'src/components/mention-autocomplete.tsx', 'src/components/native-reference-chip.tsx']);
  bundled = { js: result.outputFiles[0].text as string, css };
  return bundled;
}

function token(claims: Record<string, string>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

/** The people this viewer may see (what GET /api/members answers them). */
const MIA = { id: 'u-mia', name: 'Mia Rao', kind: 'human', avatar_url: null };
const SAM = { id: 'u-sam', name: 'Sam Lee', kind: 'human', avatar_url: null };
/** Someone this viewer shares no chat with: never offered, never named. */
const HAL = { id: 'u-hal', name: 'Hidden Hal', kind: 'human', avatar_url: null };

const at = new Date(Date.now() - 10 * 60_000).toISOString();
const doc = (...inline: unknown[]) => ({ type: 'doc', content: [{ type: 'paragraph', content: inline }] });
const words = (text: string) => ({ type: 'text', text });
/** A mention node; `label` is a name stored in the body, which nothing may show. */
const mention = (id: string, label?: string) => ({ type: 'nativeMention', attrs: { kind: 'person', id, ...(label ? { label } : {}) } });
const thread = (id: string, body: unknown, replies: unknown[] = []) => ({
  id, block_id: 'b1', anchor: { from: 'AQ==', to: 'Ag==', quote: 'Ship the redesign' }, body_json: body,
  author: { id: 'u-sam', name: 'Sam Lee' }, agent: null, replies, resolved_at: null, resolved_by: null, orphaned: false, created_at: at, updated_at: at,
});
const reply = (id: string, body: unknown) => ({ id, body_json: body, author: { id: 'u-mia', name: 'Mia Rao' }, agent: null, created_at: at, updated_at: at });

type Options = {
  role?: 'view' | 'comment' | 'edit' | 'full';
  draft?: unknown;
  threads?: unknown[];
  /** GET /api/members's answer for this viewer. */
  members?: unknown[];
  /** The ids POST /api/native-mentions/resolve names for this viewer; anyone else is unavailable. */
  visible?: Record<string, string>;
};

async function open(browser: any, options: Options = {}) {
  const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  tab.setDefaultTimeout(8000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  const posts: Array<{ path: string; body: any }> = [];
  const requested: string[] = [];
  const threads = [...(options.threads ?? [])];
  const { js, css } = await bundle();
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const send = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === '/comments') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'dark', css }) });
    if (url.pathname.startsWith('/api/')) requested.push(`${method} ${url.pathname}`);
    if (url.pathname === '/api/documents/doc1/comments' && method === 'GET') return send(200, threads);
    if (url.pathname === '/api/documents/doc1/comments' && method === 'POST') {
      posts.push({ path: url.pathname, body: request.postDataJSON() });
      return send(201, { id: `t-new-${posts.length}` });
    }
    if (/^\/api\/documents\/doc1\/comments\/[^/]+\/replies$/.test(url.pathname) && method === 'POST') {
      posts.push({ path: url.pathname, body: request.postDataJSON() });
      return send(201, { id: `r-new-${posts.length}` });
    }
    if (url.pathname === '/api/documents/doc1/shares' && method === 'POST') {
      posts.push({ path: url.pathname, body: request.postDataJSON() });
      for (const item of threads as any[]) delete item.agents_cannot_open;
      return send(201, { id: 's1' });
    }
    if (url.pathname === '/api/members' && method === 'GET') return send(200, options.members ?? [MIA, SAM]);
    if (url.pathname === '/api/groups' && method === 'GET') return send(200, [{ id: 'g1', name: 'Design team', handle: 'design', member_count: 3 }]);
    // The native-mention flag is off here.
    if (url.pathname === '/api/native-mentions/capabilities') return send(200, { enabled: false });
    // A source that would offer someone hidden: the composer must not use it.
    if (url.pathname === '/api/native-mentions/search') {
      return send(200, { items: [HAL, MIA].map((p) => ({ ref: { resource_type: 'person', resource_id: p.id }, state: 'available', label: p.name, group: 'People' })) });
    }
    if (url.pathname === '/api/native-mentions/resolve' && method === 'POST') {
      const refs = (request.postDataJSON() as { refs: Array<{ resource_type: string; resource_id: string }> }).refs;
      const visible = options.visible ?? { 'u-mia': 'Mia Rao', 'u-sam': 'Sam Lee' };
      return send(200, { items: refs.map((ref) => (ref.resource_type === 'person' && visible[ref.resource_id]
        ? { ref, state: 'available', label: visible[ref.resource_id], group: 'People' }
        : { ref, state: 'unavailable' })) });
    }
    return route.abort();
  });
  await tab.goto(`${ORIGIN}/comments`);
  await tab.evaluate(({ access, props }: { access: string; props: unknown }) => {
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', access);
    (window as any).__props = props;
  }, { access: token({ id: 'viewer', org_id: 'org', sid: 'session', jti: 'v1' }), props: { role: options.role ?? 'comment', draft: options.draft ?? null } });
  await tab.addScriptTag({ content: js });
  await tab.getByRole('group', { name: 'Show comments' }).waitFor();
  return { tab, errors, posts, requested };
}

const DRAFT = { block_id: 'b1', anchor: { from: 'AQ==', to: 'Ag==', quote: 'Ship the redesign' } };

test('6b final review I2: typing @ and choosing a visible person posts a body carrying that person\'s mention (native mentions flag off)', async () => {
  const browser = await launch();
  try {
    const { tab, errors, posts } = await open(browser, { draft: DRAFT });
    const field = tab.getByRole('textbox', { name: 'Add a comment' });
    await field.click();
    await tab.keyboard.type('Please ask @Mi');
    await tab.getByRole('button', { name: 'Mia Rao' }).click();
    assert.equal(await field.inputValue(), 'Please ask @Mia Rao ', 'the person is named in the text');
    await tab.keyboard.type('to review.');
    await tab.getByRole('button', { name: 'Comment', exact: true }).click();
    for (let i = 0; i < 50 && posts.length === 0; i++) await tab.waitForTimeout(100);
    assert.equal(posts.length, 1, 'one thread posted');
    assert.deepEqual(posts[0]!.body.body_json, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [
        { type: 'text', text: 'Please ask ' }, { type: 'nativeMention', attrs: { kind: 'person', id: 'u-mia' } }, { type: 'text', text: ' to review.' },
      ] }],
    });
    assert.equal(posts[0]!.body.block_id, 'b1');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('6b final review I2: a person the viewer can\'t see isn\'t offered; nor are groups or @here and @all', async () => {
  const browser = await launch();
  try {
    // A guest's members list holds only the people who share a chat with them.
    const { tab, errors, requested } = await open(browser, { draft: DRAFT, members: [MIA] });
    const field = tab.getByRole('textbox', { name: 'Add a comment' });
    await field.click();
    await tab.keyboard.type('@');
    await tab.getByRole('button', { name: 'Mia Rao' }).waitFor();
    assert.ok(requested.includes('GET /api/members'), 'the people list chat\'s @ autocomplete uses');
    assert.equal(await tab.getByText('Hidden Hal').count(), 0, 'nobody the people rule hides');
    assert.equal(await tab.getByRole('button', { name: /@all|@here|@design/ }).count(), 0, 'only people');
    await tab.keyboard.type('Hid');
    assert.equal(await tab.getByText('Hidden Hal').count(), 0, 'not by name either');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('6b final review I2: the same works in a reply', async () => {
  const browser = await launch();
  try {
    const { tab, errors, posts } = await open(browser, { threads: [thread('t1', doc(words('Can we ship Friday?')))] });
    await tab.getByRole('button', { name: 'Reply', exact: true }).click();
    const field = tab.getByRole('textbox', { name: 'Reply' });
    await field.click();
    await tab.keyboard.type('Yes, @Sa');
    await tab.getByRole('button', { name: 'Sam Lee' }).click();
    await tab.keyboard.type('confirmed');
    await tab.locator('form').getByRole('button', { name: 'Reply', exact: true }).click();
    for (let i = 0; i < 50 && posts.length === 0; i++) await tab.waitForTimeout(100);
    assert.equal(posts.length, 1, 'one reply posted');
    assert.equal(posts[0]!.path, '/api/documents/doc1/comments/t1/replies');
    assert.deepEqual(posts[0]!.body.body_json, {
      type: 'doc',
      content: [{ type: 'paragraph', content: [
        { type: 'text', text: 'Yes, ' }, { type: 'nativeMention', attrs: { kind: 'person', id: 'u-sam' } }, { type: 'text', text: ' confirmed' },
      ] }],
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

/** A thread's or a reply's body text, once its mentions have resolved. */
async function bodyText(tab: any, selector: string): Promise<string> {
  await tab.waitForFunction((sel: string) => {
    const el = document.querySelector(sel);
    return !!el && !(el.textContent ?? '').includes('@…');
  }, selector);
  return tab.locator(selector).evaluate((el: HTMLElement) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());
}

test('6b final review I3: a thread body and a reply body show a mention in the middle of their text', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, {
      threads: [thread('t1', doc(words('Please ask '), mention('u-mia', 'Old Name'), words(' to review.')),
        [reply('r1', doc(words('Done, '), mention('u-sam'), words(' has it now.')))])],
    });
    await tab.locator('[data-comment-thread="t1"]').waitFor();
    assert.equal(await bodyText(tab, '[data-comment-body="t1"]'), 'Please ask @Mia Rao to review.');
    assert.equal(await bodyText(tab, '[data-comment-body="r1"]'), 'Done, @Sam Lee has it now.');
    assert.equal(await tab.getByText('Old Name').count(), 0, 'never a name stored in the body');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('6b final review I3: a mention-only body shows the mention', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, {
      threads: [thread('t1', doc(mention('u-mia')), [reply('r1', doc(mention('u-sam')))])],
    });
    await tab.locator('[data-comment-thread="t1"]').waitFor();
    assert.equal(await bodyText(tab, '[data-comment-body="t1"]'), '@Mia Rao');
    assert.equal(await bodyText(tab, '[data-comment-body="r1"]'), '@Sam Lee');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('6b final review I3: a person hidden from a guest reads as the neutral placeholder, not their name', async () => {
  const browser = await launch();
  try {
    const { tab, errors } = await open(browser, {
      role: 'view',
      members: [MIA],
      visible: { 'u-mia': 'Mia Rao' },
      threads: [thread('t1', doc(words('Loop in '), mention('u-hal', 'Hidden Hal'), words(' here.')),
        [reply('r1', doc(mention('u-hal', 'Hidden Hal')))])],
    });
    await tab.locator('[data-comment-thread="t1"]').waitFor();
    assert.equal(await bodyText(tab, '[data-comment-body="t1"]'), 'Loop in Unavailable reference here.');
    assert.equal(await bodyText(tab, '[data-comment-body="r1"]'), 'Unavailable reference');
    assert.equal(await tab.getByText('Hidden Hal').count(), 0, 'the hidden person is never named');
    assert.equal(await tab.getByText('u-hal').count(), 0, 'nor shown by id');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('a thread says which agent cannot open the document, and someone who can edit shares it from there', async () => {
  const browser = await launch();
  const CODEX = { user_id: 'u-codex', name: 'Codex', message: 'Codex can’t open this yet. Share it with Codex, then ask again.' };
  const asked = () => ({ ...thread('t1', doc(words('Shorter please'))), agents_cannot_open: [CODEX] });
  try {
    const reader = await open(browser, { role: 'comment', threads: [asked()] });
    await reader.tab.getByText(CODEX.message).waitFor();
    assert.equal(await reader.tab.getByRole('button', { name: /^Share with/ }).count(), 0, 'commenting is not enough to share');
    await reader.tab.getByText('Someone who can edit this document can share it.').waitFor();

    const { tab, posts, errors } = await open(browser, { role: 'edit', threads: [asked()] });
    assert.equal(await tab.getByText(CODEX.message).count(), 1, 'said once');
    await tab.getByRole('button', { name: 'Share with Codex (can comment)' }).press('Enter');
    await tab.getByText('Codex can open and comment on this document now. Ask it again.').waitFor();
    assert.deepEqual(posts.map((post) => post.body), [{ principal_type: 'user', principal_id: 'u-codex', role: 'comment', include_subpages: false }]);
    await tab.getByText(CODEX.message).waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
