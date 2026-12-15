// Layout checks measure where overlays and screens come to rest, so these pages ask for reduced motion (motion 170).
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The bell (170) in a browser, with its real panel: a box a card opens lies over it and does not close it, an
// approval leaves its receipt there, one press is one request, and the keyboard keeps its place.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => "/chat"; export const useParams = () => ({}); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams();',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
  'next/dynamic': "export default function dynamic() { return () => null; }",
};
const HARNESS = `
import { createElement, useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthContext } from './src/lib/auth-context';
import { ChatContext } from './src/lib/chat-context';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
import { NotificationPanel } from './src/components/notification-panel';
setActiveSessionCacheScope('org:u1:s:0');
function Header() {
  const [open, setOpen] = useState(true);
  const bell = useRef(null);
  const close = useCallback(() => setOpen(false), []);
  return createElement('div', { style: { height: 48 } }, createElement('button', { ref: bell, onClick: () => setOpen((now) => !now) }, 'Bell'),
    open && createElement(NotificationPanel, { onClose: close, anchorRef: bell }));
}
createRoot(document.getElementById('root')).render(
  createElement(AuthContext.Provider, { value: { user: { id: 'u1', name: 'Nadia' }, org: { id: 'org' }, sessionCacheScope: 'org:u1:s:0' } },
    createElement(ChatContext.Provider, { value: { spaces: [], orgMembers: [] } },
      createElement(Header), createElement('main', { style: { height: 700 } }, 'The page'))));`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/(navigation|link|image|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const TOKEN = `header.${Buffer.from(JSON.stringify({ id: 'u1', org_id: 'org', sid: 'session', jti: 'v1' })).toString('base64url')}.signature`;
const approval = (id: string, extra: Record<string, unknown> = {}) => ({
  id, action: 'post_message', params: { space_id: 'room-9', content: `Words of ${id}.` }, approval_tier: 'quick', approval_status: 'pending', result: null, error: null,
  proposer: 'defty', source: 'mention', requested_by_name: 'Nadia', has_receipt: false, review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false,
  target: { kind: 'space', id: 'room-9', name: 'beacon-2-launch' }, viewer_can_approve: true, viewer_can_reject: true, ...extra,
});
const removal = approval('gone', { action: 'remove_member', params: { member_name: 'Theo Lane' }, target: null, review_level: 'confirm', approval_tier: 'full' });
// What routes/agent.ts answers when the action ran on the spot: no `status`.
const ran = () => ({ success: true, result: { message_id: 'm9', space_id: 'room-9' }, executed_at: new Date().toISOString(),
  receipt: { approved_by_name: 'Nadia', ran_without_approval: false, executed_at: new Date().toISOString(), undone_at: null, undone_by_name: null,
    can_undo: true, undo_until: new Date(Date.now() + 240_000).toISOString(), handed_to_name: null } });

async function open(t: any, approvals: ReturnType<typeof approval>[], width: number, more: Record<string, unknown> = {}) {
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width, height: 900 }, hasTouch: width === 390 });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  const sent: string[] = [];
  let left = approvals;
  page.on('pageerror', (e: Error) => errors.push(e.message));
  await page.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/page') return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
    if (url.pathname === '/api/attention') {
      return json({ next_cursor: null, counts: { needs_you: { count: left.length, unseen: 0 }, updates: { count: 0, unseen: 0 } },
        items: left.map((one) => ({ id: `i-${one.id}`, org_id: 'org', user_id: 'u1', kind: 'approval', lane: 'needs_you', priority: 'normal', state: 'open_seen', source_type: 'agent_action',
          source_id: one.id, title: 'Approval', body: null, link: null, metadata: {}, last_event_at: new Date().toISOString(), event_count: 1, snoozed_until: null,
          created_at: new Date().toISOString(), approval: one })) });
    }
    const decided = /^\/api\/agent\/actions\/([^/]+)\/(approve|reject)$/.exec(url.pathname);
    if (decided) {
      sent.push(`${decided[2]} ${decided[1]}`);
      left = left.filter((one) => one.id !== decided[1]);
      return json(decided[2] === 'approve' ? ran() : { success: true });
    }
    const answer = more[`${route.request().method()} ${url.pathname}`];
    if (answer) {
      if (url.pathname.endsWith('/apply')) left = [];
      return json(answer);
    }
    return json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  });
  await page.goto(`${ORIGIN}/page`);
  await page.evaluate((token: string) => {
    localStorage.setItem('deft-access-token', token);
    localStorage.setItem('deft-refresh-token', token);
  }, TOKEN);
  await page.addScriptTag({ content: js });
  const panel = page.getByRole('dialog', { name: 'Notifications' });
  await panel.locator('[data-approval-card]').first().waitFor();
  return { page, panel, errors, sent, box: page.locator('[aria-modal="true"]') };
}
const button = (at: any, name: string) => at.getByRole('button', { name, exact: true });
/** Opens the whole card and presses its button, so the box asks. */
async function ask(page: any, panel: any, box: any, press: 'click' | 'tap') {
  if (await button(panel, 'Review').count()) {
    await button(panel, 'Review')[press]();
    // A press this soon after the card opened belongs to the button that opened it.
    await page.waitForTimeout(700);
  }
  await button(panel, 'Remove member')[press]();
  await box.waitFor();
}

for (const [width, press] of [[1440, 'click'], [390, 'tap']] as const) {
  test(`${width} px: the box a card opens lies over the bell, and a press in it is not a press outside the bell`, async (t) => {
    const { page, panel, box, errors, sent } = await open(t, [removal], width);
    await ask(page, panel, box, press);
    for (const name of ['Cancel', 'Remove member']) {
      assert.equal(await button(box, name).evaluate((el: HTMLElement) => {
        const { left, top, width: w, height: h } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(left + w / 2, top + h / 2));
      }), true, `${name} is on top`);
    }
    await button(box, 'Cancel')[press]();
    await box.waitFor({ state: 'detached' });
    assert.equal(await panel.count(), 1, 'Cancel leaves the bell open');
    await ask(page, panel, box, press);
    if (press === 'click') await page.mouse.click(5, 895); else await page.touchscreen.tap(5, 5);
    await page.waitForTimeout(200);
    assert.equal(await panel.count(), 1, 'a press beside the box leaves the bell open');
    if (await box.count() === 0) await ask(page, panel, box, press);
    await button(box, 'Remove member')[press]();
    await panel.getByText(/Nadia approved/).waitFor();
    assert.deepEqual(sent, ['approve gone']);
    assert.deepEqual(errors, []);
  });

  test(`${width} px: an approval leaves its receipt and Undo in the bell, with the keyboard on it`, async (t) => {
    const { page, panel, errors, sent } = await open(t, [approval('one'), approval('two')], width);
    const first = panel.locator('[data-approval-card]').first();
    await button(first, 'Post message').evaluate((el: HTMLElement) => { el.focus(); el.click(); el.click(); });
    await panel.getByText(/Nadia approved/).waitFor();
    await button(panel, 'Undo post').waitFor();
    assert.deepEqual(sent, ['approve one'], 'two presses in one moment are one request');
    assert.match(await page.evaluate(() => (document.activeElement as HTMLElement).innerText), /Defty posted in #beacon-2-launch/);
    assert.equal(await panel.locator('[data-approval-card]').count(), 1, 'the other one still waits');
    assert.deepEqual(errors, []);
  });
}

test('Escape closes the box first, then the bell', async (t) => {
  const { page, panel, box, sent } = await open(t, [removal], 1440);
  await ask(page, panel, box, 'click');
  await page.keyboard.press('Escape');
  await box.waitFor({ state: 'detached' });
  assert.equal(await panel.count(), 1);
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).innerText), 'Bell', 'the keyboard is back on the bell');
  assert.deepEqual(sent, []);
});

test('a press on the page closes the bell', async (t) => {
  const { page, panel } = await open(t, [approval('one')], 1440);
  await page.mouse.click(5, 600);
  await panel.waitFor({ state: 'detached' });
});

test('dismissed, the card leaves the list and the keyboard is on the next one', async (t) => {
  const { page, panel, sent } = await open(t, [approval('one'), approval('two')], 1440);
  await button(panel.locator('[data-approval-card]').first(), 'Dismiss').evaluate((el: HTMLElement) => { el.focus(); el.click(); el.click(); });
  await panel.getByText('Words of one.').waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.matches('[data-approval-card]'));
  assert.match(await page.evaluate(() => (document.activeElement as HTMLElement).innerText), /Words of two\./);
  assert.deepEqual(sent, ['reject one']);
  // With none left the bell itself keeps the keyboard, so Tab goes on inside it.
  await button(panel, 'Dismiss').evaluate((el: HTMLElement) => { el.focus(); el.click(); });
  await panel.getByText('Nothing is waiting on you.').waitFor();
  await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]')?.getAttribute('aria-label') === 'Notifications');
});

test('a suggested edit of which a part is accepted stays with its receipt when the list is read again', async (t) => {
  const paragraph = (id: string, text: string) => ({ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] });
  const edit = approval('edit', { action: 'edit_document', params: { document_id: 'doc1', suggestion_id: 'sug1', summary: 'Tighten it' }, target: null });
  const { page, panel, errors } = await open(t, [edit], 1440, {
    'GET /api/documents/doc1': { document: { id: 'doc1', title: 'Retry policy' } },
    'GET /api/documents/doc1/suggestions/sug1': { suggestion: { id: 'sug1', status: 'pending', asker: { id: 'u1', name: 'Nadia' }, revision: 4, summary: 'Tighten it',
      created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      blocks: ['One', 'Two'].map((word) => ({ block_id: word, before: paragraph(word, `Old ${word}`), after: paragraph(word, `New ${word}`), conflict: false })) } },
    'POST /api/documents/doc1/suggestions/sug1/apply': { status: 'partially_accepted', applied_block_ids: ['One'] },
    'GET /api/agent/actions/edit': { ...edit, approval_status: 'approved', executed_at: new Date().toISOString(), result: { status: 'partially_accepted', applied_block_ids: ['One'] }, receipt: { ...ran().receipt, can_undo: false, undo_until: null } },
  });
  await panel.getByRole('checkbox', { name: 'Include change: New Two', exact: true }).locator('..').click();
  await button(panel, 'Accept 1 of 2').click();
  // The card stays where it was, and so does how much of it was accepted.
  await panel.getByText(/Accepted 1 of 2 changes/).waitFor();
  await panel.getByText(/Nadia approved/).waitFor();
  // The list is read again, and the edit is no longer in it. One read in two seconds is all it takes.
  await page.waitForTimeout(2100);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await panel.getByText('0 open').waitFor();
  assert.equal(await panel.getByText(/Accepted 1 of 2 changes/).count(), 1);
  assert.equal(await panel.getByText('Nothing is waiting on you.').count(), 0);
  assert.deepEqual(errors, []);
});
