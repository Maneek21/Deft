import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The approval card (170) in a browser: whether all of it is on screen, what each press does, sizes and focus.
// approval-card.test.tsx holds its words.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'export const usePathname = () => "/chat"; export const useParams = () => ({}); export const useRouter = () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }); export const useSearchParams = () => new URLSearchParams();',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
  'next/dynamic': "export default function dynamic() { return () => null; }",
};
const HARNESS = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthContext } from './src/lib/auth-context';
import { ChatContext } from './src/lib/chat-context';
import { AgentActionCard } from './src/components/agent-action-card';
window.__approved = 0; window.__dismissed = 0;
window.__mount = (action, variant) => createRoot(document.getElementById('root')).render(
  createElement(AuthContext.Provider, { value: {} }, createElement(ChatContext.Provider, { value: { spaces: [], orgMembers: [] } },
    createElement('main', { style: { padding: 12 } }, createElement(AgentActionCard, { action, variant,
      onApprove: () => { window.__approved += 1; return { status: 'approved', success: true }; },
      onReject: () => { window.__dismissed += 1; return { status: 'rejected' }; } })))));`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"', 'process.env.NEXT_PUBLIC_WS_URL': '"http://127.0.0.1"' },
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

const post = (content: string, extra: Record<string, unknown> = {}) => ({
  id: 'a1', action: 'post_message', approval_status: 'pending', status: 'pending', approval_tier: 'quick', created_at: new Date().toISOString(),
  params: { space_id: 'room-9', content }, proposer: 'defty', source: 'native', requested_by_name: 'Ines',
  review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false,
  target: { kind: 'space', id: 'room-9', name: 'beacon-2-launch' }, ...extra,
});
const invoice = (extra: Record<string, unknown> = {}) => post('', { action: 'mcp__Harbormail__send_invoice', connected_tool: true, review_level: 'open', target: null,
  params: { to: 'ap@example.test', amount: 1200 }, ...extra });
const LINES = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the plan`).join('\n');

async function open(t: any, action: Record<string, unknown>, variant: 'compact' | 'review', width: number, whole: unknown = null) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 390 });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  // A page with an address of its own: the app reads its storage as it loads, which a blank page refuses.
  await page.route('**/*', (route: any) => new URL(route.request().url()).pathname === '/page'
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) })
    : whole && new URL(route.request().url()).pathname === '/api/agent/actions/a1'
      ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(whole) })
    : route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found","code":"NOT_FOUND"}' }));
  await page.goto('http://127.0.0.1/page');
  await page.addScriptTag({ content: js });
  await page.evaluate(([a, v]: any) => (window as any).__mount(a, v), [action, variant]);
  const card = page.locator('[data-approval-view]');
  await card.waitFor();
  return { page, card, errors };
}
const press = (page: any, name: string) => page.getByRole('button', { name, exact: true });
const approved = (page: any): Promise<number> => page.evaluate(() => (window as any).__approved);
const verbs = (card: any): Promise<string[]> => card.locator('button').evaluateAll((all: HTMLElement[]) => all.map((b) => b.innerText.trim()).filter(Boolean));
/** Boxes of the card that hide or scroll part of what they hold. */
const cutBoxes = (card: any): Promise<string[]> => card.evaluate((root: HTMLElement) => [root, ...root.querySelectorAll<HTMLElement>('*')]
  .filter((el) => !el.classList.contains('sr-only') && getComputedStyle(el).overflowY !== 'visible' && el.scrollHeight > el.clientHeight + 1)
  .map((el) => `${el.tagName} ${el.className}`));
/** A press this soon after the card opened belongs to the button that opened it. */
const settle = (page: any) => page.waitForTimeout(700);

for (const width of [1440, 390]) {
  test(`${width} px: a short message is approved in one press, because all of it is on the card`, async (t) => {
    const { page, card, errors } = await open(t, post('The gate opens at ten.\n\nBring the list.'), 'compact', width);
    await press(page, 'Post message').waitFor();
    assert.deepEqual(await verbs(card), ['Post message', 'Dismiss', 'Details']);
    assert.deepEqual(await cutBoxes(card), []);
    // Two presses before React draws the disabled button are one approval.
    await press(page, 'Post message').evaluate((el: HTMLElement) => { el.focus(); el.click(); el.click(); });
    await page.getByRole('status').waitFor();
    assert.equal(await approved(page), 1);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'status', 'the line that took its place has the focus');
    assert.equal(await page.getByRole('dialog').count(), 0, 'nothing more is asked');
    assert.deepEqual(errors, []);
  });

  for (const [name, content] of [['many lines', LINES], ['one long line', 'harbor '.repeat(400).trim()], ['one long word', 'x'.repeat(4000)]] as const) {
    test(`${width} px: ${name}: the card opens whole first; a double press approves nothing; the full card leaves nothing out`, async (t) => {
      const { page, card, errors } = await open(t, post(content), 'compact', width);
      await press(page, 'Review').waitFor();
      assert.deepEqual(await verbs(card), ['Show all', 'Review', 'Dismiss', 'Details']);
      await press(page, 'Review').dblclick();
      await page.locator('[data-approval-view="full"]').waitFor();
      assert.deepEqual(await verbs(card), ['Post message', 'Dismiss', 'Details', 'Show less'], 'the same verbs, in the same order');
      assert.equal(await approved(page), 0, 'a double press on Review approves nothing');
      assert.equal(await card.evaluate((el: HTMLElement) => document.activeElement === el), true, 'the keyboard is on the card that opened');
      assert.deepEqual(await cutBoxes(card), [], 'no box to scroll inside, and nothing clipped');
      assert.ok((await card.innerText()).includes(content.slice(-40)), 'the end of it is there');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page never moves sideways');
      await settle(page);
      await press(page, 'Post message').click();
      await page.waitForFunction(() => (window as any).__approved === 1);
      assert.deepEqual(errors, []);
    });
  }

  test(`${width} px: a connected tool takes two presses, not three, and says where it runs`, async (t) => {
    const { page, card, errors } = await open(t, invoice(), 'compact', width);
    await press(page, 'Review').click();
    await page.getByText('This runs in a connected tool. Deft cannot undo it.').waitFor();
    assert.ok((await card.innerText()).includes('ap@example.test'));
    await settle(page);
    await press(page, 'Send invoice').click();
    await page.waitForFunction(() => (window as any).__approved === 1);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.deepEqual(errors, []);
  });

  test(`${width} px: what takes something away asks once more, and Cancel changes nothing`, async (t) => {
    const { page, errors } = await open(t, post('', { action: 'remove_member', params: { member_name: 'Theo Lane' }, review_level: 'confirm', target: null }), 'review', width);
    await press(page, 'Remove member').click();
    const box = page.getByRole('dialog');
    await box.waitFor();
    assert.match(await box.innerText(), /Defty wants to remove Theo Lane/);
    assert.equal(await approved(page), 0);
    await box.getByRole('button', { name: 'Cancel' }).click();
    await box.waitFor({ state: 'detached' });
    assert.equal(await approved(page), 0, 'Cancel runs nothing');
    assert.equal(await press(page, 'Remove member').isEnabled(), true);
    await press(page, 'Remove member').click();
    await box.getByRole('button', { name: 'Remove member' }).evaluate((el: HTMLElement) => { el.click(); el.click(); });
    await page.waitForFunction(() => (window as any).__approved === 1);
    assert.deepEqual(errors, []);
  });

  test(`${width} px: a place nobody can name is said on the card and in the box`, async (t) => {
    const { page } = await open(t, post('Hello', { target: { kind: 'space', id: 'room-9', name: null } }), 'compact', width);
    await press(page, 'Review').click();
    await settle(page);
    await press(page, 'Post message').click();
    const box = page.getByRole('dialog');
    await box.waitFor();
    assert.match(await box.innerText(), /Deft cannot tell where this will go\./);
    assert.equal(await approved(page), 0);
  });
}

test('only a first part was sent: the rest is read, and when there is no more the card and the box say how much is shown', async (t) => {
  const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ data: { name: `Record ${i + 1}` } }));
  const bulk = (shown: number) => post('', { action: 'module_record_bulk_create', review_level: 'open', target: { kind: 'place', id: 'contacts', name: 'Contacts' },
    params: { module_id: 'contacts', rows: rows(shown), row_count: 5 } });
  for (const all of [true, false]) {
    const { page, card, errors } = await open(t, bulk(3), 'compact', 1440, all ? bulk(5) : null);
    await card.getByText('You see 3 of 5 rows.').waitFor();
    await press(page, 'Review').click();
    if (all) {
      await card.getByText('Record 5').waitFor();
      assert.equal(await card.getByText(/You see/).count(), 0);
    } else {
      await card.getByText('You see 3 of 5 rows.').waitFor();
      await settle(page);
      await press(page, 'Import records').click();
      const box = page.getByRole('dialog');
      await box.waitFor();
      assert.match(await box.innerText(), /You see 3 of 5 rows\./);
      assert.equal(await approved(page), 0);
    }
    assert.deepEqual(errors, []);
  }
});

test('touch: every button of the card is at least 44 px, compact and full', async (t) => {
  const { page, card } = await open(t, post(LINES), 'compact', 390);
  const small = () => card.locator('button, a').evaluateAll((all: HTMLElement[]) => all.map((el) => ({ name: el.innerText, box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.height < 44 || box.width < 44).map(({ name, box }) => `${name} ${box.width}x${box.height}`));
  await press(page, 'Review').waitFor();
  assert.deepEqual(await small(), []);
  await press(page, 'Review').click();
  await press(page, 'Show less').waitFor();
  assert.deepEqual(await small(), []);
  await settle(page);
  await press(page, 'Show less').click();
  await press(page, 'Review').waitFor();
  await press(page, 'Dismiss').click();
  await page.waitForFunction(() => (window as any).__dismissed === 1);
});
