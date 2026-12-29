import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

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
import { setActiveSessionCacheScope } from './src/lib/session-cache';
setActiveSessionCacheScope('org:u1:s:0');
window.__approved = 0; window.__dismissed = 0;
let root, turn = 0;
window.__mount = (action, variant) => { root = createRoot(document.getElementById('root')); window.__show(action, variant); };
window.__show = (action, variant, again) => root.render(
  createElement(AuthContext.Provider, { value: { user: { id: 'u1', name: 'Nadia' }, org: { id: 'org' }, sessionCacheScope: 'org:u1:s:0' } }, createElement(ChatContext.Provider, { value: { spaces: [], orgMembers: [] } },
    createElement('main', { style: { padding: 12 } }, createElement(AgentActionCard, { key: again ? ++turn : turn, action, variant,
      onApprove: () => { window.__approved += 1; window.__sent = JSON.stringify(action.params); return window.__answer ?? { status: 'approved', success: true }; },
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

const TASK = '986c32e8-6818-4c7a-90e3-20a616df5f3d';
const answerTask = (route: any, answer: { status: number; body: unknown } | 'broken') => answer === 'broken' ? route.abort()
  : route.fulfill({ status: answer.status, contentType: 'application/json', body: JSON.stringify(answer.body) });
const NOT_FOUND = () => ({ status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } });
const FOUND = (body: unknown) => () => ({ status: 200, body });

async function open(t: any, action: Record<string, unknown>, variant: 'compact' | 'review' | 'line', width: number, whole: () => { status: number; body: unknown } = NOT_FOUND, task: () => { status: number; body: unknown } | 'broken' = NOT_FOUND, holdTasks = false) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 390 });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  // A page with an address of its own: the app reads its storage as it loads, which a blank page refuses.
  await page.route('**/*', (route: any) => new URL(route.request().url()).pathname === '/page'
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) })
    : new URL(route.request().url()).pathname === '/api/agent/actions/a1'
      ? route.fulfill({ status: whole().status, contentType: 'application/json', body: JSON.stringify(whole().body) })
    : new URL(route.request().url()).pathname === `/api/tasks/${TASK}` ? answerTask(route, task())
    : route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"Not found","code":"NOT_FOUND"}' }));
  await page.goto('http://127.0.0.1/page');
  // Answers about tasks that wait until the test gives them.
  await page.route('**/api/tasks/by-key?**', (route: any) => answerTask(route, task()));
  if (holdTasks) await page.evaluate(() => {
    const own = window.fetch;
    (window as any).__held = [];
    window.fetch = (input: any, init: any) => String(input).includes('/api/tasks/')
      ? new Promise((answer) => { (window as any).__held.push({ path: new URL(String(input), location.href).pathname, answer }); }) : own(input, init);
  });
  await page.addScriptTag({ content: js });
  await page.evaluate(([a, v]: any) => (window as any).__mount(a, v), [action, variant]);
  const card = page.locator('[data-approval-view]');
  // A line has no card.
  if (variant !== 'line') await card.waitFor();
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

test('an approval that failed says why, not what was noted while it waited', async (t) => {
  const { page } = await open(t, post('Ten.', { error: 'Bulk create requires full human approval. No records have been created.' }), 'compact', 1440);
  await page.evaluate(() => { (window as any).__answer = { status: 'failed', error: 'The channel is archived.' }; });
  await press(page, 'Post message').click();
  const line = page.getByText(/did not complete\./).locator('..');
  await line.waitFor();
  assert.match(await line.innerText(), /The channel is archived\./);
  assert.doesNotMatch(await line.innerText(), /No records have been created/);
});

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

const RECORDS = (count: number) => Array.from({ length: count }, (_, i) => ({ data: { name: `Record ${i + 1}` } }));
const bulk = (shown: number, extra: Record<string, unknown> = {}) => post('', { action: 'module_record_bulk_create', review_level: 'open', target: { kind: 'place', id: 'contacts', name: 'Contacts' },
  params: { module_id: 'contacts', rows: RECORDS(shown), row_count: 5 }, ...extra });

test('only a first part was sent: the rest is read, and when there is no more the card and the box say how much is shown', async (t) => {
  for (const all of [true, false]) {
    const { page, card, errors } = await open(t, bulk(3), 'compact', 1440, FOUND(bulk(all ? 5 : 4)));
    await card.getByText('You see 3 of 5 rows.').waitFor();
    await press(page, 'Review').click();
    if (all) {
      await card.getByText('Record 5').waitFor();
      assert.equal(await card.getByText(/You see/).count(), 0);
    } else {
      await card.getByText('You see 4 of 5 rows.').waitFor();
      await settle(page);
      await press(page, 'Import records').click();
      const box = page.getByRole('dialog');
      await box.waitFor();
      assert.match(await box.innerText(), /You see 4 of 5 rows\./, 'the count of what is on the card now');
      assert.equal(await approved(page), 0);
    }
    assert.deepEqual(errors, []);
  }
});

test('the rest could not be read: no approve button, and Try again reads it', async (t) => {
  let answer: () => { status: number; body: unknown } = () => ({ status: 503, body: { error: 'Busy', code: 'BUSY' } });
  const { page, card, errors } = await open(t, bulk(3), 'compact', 1440, () => answer());
  await press(page, 'Review').click();
  await card.getByText('You see 3 of 5 rows. The rest could not be loaded.').waitFor();
  assert.deepEqual(await verbs(card), ['Try again', 'Dismiss', 'Details', 'Show less']);
  answer = FOUND(bulk(5));
  await press(page, 'Try again').click();
  await card.getByText('Record 5').waitFor();
  assert.equal(await card.evaluate((el: HTMLElement) => document.activeElement === el), true, 'the keyboard is on the card');
  assert.deepEqual(await verbs(card), ['Import records', 'Dismiss', 'Details', 'Show less']);
  assert.equal(await approved(page), 0);
  assert.deepEqual(errors, []);
});

for (const [name, body] of [
  ['says only how it stands', { approval_status: 'pending' }],
  ['is of another action', bulk(5, { id: 'a2' })],
  ['is of another kind', bulk(5, { action: 'module_record_create' })],
  ['has no parameters', bulk(5, { params: undefined })],
  ['has fewer rows than the card', bulk(2)],
] as const) {
  test(`an answer that ${name} is not the rest: it can be tried again, and not approved`, async (t) => {
    const { page, card, errors } = await open(t, bulk(3), 'compact', 1440, FOUND(body));
    await press(page, 'Review').click();
    await card.getByText('You see 3 of 5 rows. The rest could not be loaded.').waitFor();
    assert.deepEqual(await verbs(card), ['Try again', 'Dismiss', 'Details', 'Show less']);
    assert.deepEqual(errors, []);
  });
}

test('an answer with more rows and no count does not pass for all of them', async (t) => {
  const { page, card, errors } = await open(t, bulk(3), 'compact', 1440, FOUND(bulk(4, { params: { module_id: 'contacts', rows: RECORDS(4) } })));
  await press(page, 'Review').click();
  await card.getByText('You see 4 of 5 rows.').waitFor();
  await settle(page);
  await press(page, 'Import records').click();
  assert.match(await page.getByRole('dialog').innerText(), /You see 4 of 5 rows\./);
  assert.equal(await approved(page), 0);
  assert.deepEqual(errors, []);
});

for (const [name, extra, line] of [
  ['rejected', { approval_status: 'rejected', status: 'rejected', decided_by_viewer: false }, /rejected[\s\S]*Someone else already decided this\./],
  ['approved', { approval_status: 'approved', status: undefined, executed_at: '2026-12-14T10:00:00.000Z', result: { created: 5 }, decided_by_viewer: false, params: { module_id: 'contacts', row_count: 5 } }, /Someone else already decided this\./],
  ['expired', { approval_status: 'expired', status: 'expired' }, /This expired before anyone decided\./],
] as const) {
  test(`the read of the rest finds it ${name}: the card settles, and nothing can be pressed`, async (t) => {
    const { page, errors } = await open(t, bulk(3), 'compact', 1440, FOUND(bulk(5, extra)));
    await press(page, 'Review').click();
    await page.locator('[data-approval-view]').waitFor({ state: 'detached' });
    assert.match(await page.locator('main').innerText(), line);
    assert.equal(await page.getByRole('button', { name: /Import|Dismiss|Review/ }).count(), 0);
    assert.equal(await approved(page), 0);
    assert.deepEqual(errors, []);
  });
}

test('the read of the rest says this person may not approve: the buttons go', async (t) => {
  const { page, card, errors } = await open(t, bulk(3), 'compact', 1440, FOUND(bulk(5, { viewer_can_approve: false })));
  await press(page, 'Review').click();
  await card.getByText('Waiting for review').waitFor();
  assert.deepEqual(await verbs(card), ['Details', 'Show less']);
  assert.deepEqual(errors, []);
});

test('the read of the rest asks for more care than the list did, and gets it', async (t) => {
  const { page, card, errors } = await open(t, bulk(3), 'compact', 1440, FOUND(bulk(5, { review_level: 'confirm' })));
  await press(page, 'Review').click();
  await card.getByText('Record 5').waitFor();
  await settle(page);
  await press(page, 'Import records').click();
  await page.getByRole('dialog').waitFor();
  assert.equal(await approved(page), 0);
  assert.deepEqual(errors, []);
});

for (const [name, answer, sentence] of [
  ['is not there for this person any more', NOT_FOUND, 'This is no longer here.'],
  ['was refused', () => ({ status: 403, body: { error: 'No', code: 'FORBIDDEN' } }), 'This is no longer here.'],
  ['came redacted', FOUND(bulk(3, { params: { redacted: true }, content_redacted: true })), 'Someone who can open this has to approve it.'],
  ['came withheld', FOUND(bulk(3, { params: { rows: { content_omitted: true, content_bytes: 40 } }, content_withheld: true })), 'Only Ines can read the rest of this.'],
] as const) {
  test(`the rest ${name}: no approve button, and the card says why`, async (t) => {
    const { page, card, errors } = await open(t, bulk(3), 'compact', 1440, answer);
    await press(page, 'Review').click();
    await card.getByText(sentence).waitFor();
    assert.deepEqual(await verbs(card), ['Dismiss', 'Details', 'Show less']);
    assert.doesNotMatch(await card.innerText(), /Redacted|Yes/);
    // Nothing of what came withheld stands in the place of the part that was sent.
    assert.equal(await card.getByText('Record 3').count(), name === 'came withheld' ? 1 : 0);
    await press(page, 'Show less').click();
    assert.equal(await press(page, 'Import records').count(), 0);
    assert.deepEqual(errors, []);
  });
}

for (const width of [1440, 390]) {
  test(`${width} px: before a connected tool deletes, the box shows every field whole, and its buttons stay in view`, async (t) => {
    const long = `The whole of it ${'harbor '.repeat(120)}ends here.`;
    const params = { file_id: 'F-1', fileId: 'F-2', __deft_note: 'shown too', ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`field_${i + 1}`, `Value ${i + 1}`])), reason: long };
    const { page, errors } = await open(t, invoice({ action: 'mcp__Store__delete_file', review_level: 'confirm', params }), 'review', width);
    await press(page, 'Delete file').click();
    const box = page.getByRole('dialog');
    await box.waitFor();
    const said = (await box.innerText()).replace(/\s+/g, ' ');
    for (const words of ['file_id F-1', 'fileId F-2', '__deft_note', 'shown too', 'Value 30', long, 'This runs in a connected tool. Deft cannot undo it.']) assert.ok(said.includes(words), words);
    assert.doesNotMatch(said, /more\b|…/);
    const inView = () => box.locator('button').evaluateAll((all: HTMLElement[]) => all.map((el) => {
      const { left, top, width: w, height: h } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(left + w / 2, top + h / 2));
    }));
    assert.deepEqual(await inView(), [true, true]);
    await page.waitForFunction(() => (document.activeElement as HTMLElement).innerText === 'Cancel');
    // The keyboard reaches the end of it.
    await page.getByRole('region', { name: 'Everything that is sent' }).focus();
    await page.keyboard.press('End');
    await page.waitForFunction(() => {
      const end = document.querySelector('[role="dialog"] [data-approval-block="reason"]')!.getBoundingClientRect();
      return end.bottom <= window.innerHeight;
    });
    assert.deepEqual(await inView(), [true, true], 'also at the end of the list');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.equal(await approved(page), 0);
    await box.getByRole('button', { name: 'Delete file' }).click();
    await page.waitForFunction(() => (window as any).__approved === 1);
    assert.deepEqual(errors, []);
  });
}

test('a page for readers the server does not know goes to the whole workspace, so it is asked once more', async (t) => {
  const { page, card } = await open(t, post('', { action: 'wiki_create', params: { title: 'Gate times', content: 'Ten.', scope: 'private' }, target: { kind: 'place', id: 'knowledge', name: 'Knowledge' } }), 'compact', 1440);
  await press(page, 'Review').click();
  assert.match(await card.innerText(), /Everyone in the workspace/);
  await settle(page);
  await press(page, 'Save page').click();
  const box = page.getByRole('dialog');
  await box.waitFor();
  assert.match(await box.innerText(), /Everyone in the workspace will see it\./);
  assert.equal(await approved(page), 0);
});

for (const [name, answer, words] of [
  ['named', FOUND({ id: TASK, number: 11, project_prefix: 'BCN', title: 'Press embargo list', is_deleted: false }), 'Scout wants to comment on BCN-11 "Press embargo list" in Beacon'],
  ['not found', NOT_FOUND, `Scout wants to comment on task ${TASK.slice(0, 8)}… in Beacon`],
  ['refused', () => ({ status: 403, body: { error: 'No', code: 'FORBIDDEN' } }), `Scout wants to comment on task ${TASK.slice(0, 8)}… in Beacon`],
  ['failed', () => ({ status: 500, body: { error: 'No', code: 'INTERNAL_ERROR' } }), `Scout wants to comment on task ${TASK.slice(0, 8)}… in Beacon`],
  ['not reached', () => 'broken' as const, `Scout wants to comment on task ${TASK.slice(0, 8)}… in Beacon`],
] as const) {
  test(`a comment on a task known by its raw id, ${name}: the whole id is only under Details, and is what is sent`, async (t) => {
    const params = { task_id: TASK, patch: { comment: 'Pricing answers are still missing.' }, summary: 'Add the missing answers', requested_by_agent: 'scout' };
    const { page, card, errors } = await open(t, post('', { action: 'task_update', params, proposer: 'employee', employee_name: 'Scout', target: { kind: 'project', id: 'p', name: 'Beacon' } }), 'compact', 390, NOT_FOUND, answer);
    await card.getByText(words, { exact: true }).waitFor();
    await page.waitForTimeout(300);
    assert.doesNotMatch(await card.innerText(), /986c32e8-6818|Requested by/);
    assert.ok((await card.innerText()).includes(words));
    await press(page, 'Details').click();
    await card.getByText(`Task ID: ${TASK}`).waitFor();
    await card.getByText('Requested by agent scout').waitFor();
    await press(page, 'Post comment').click();
    await page.waitForFunction(() => (window as any).__approved === 1);
    assert.equal(await page.evaluate(() => (window as any).__sent), JSON.stringify(params));
    assert.deepEqual(errors, []);
  });
}

test('a task proposed from a chat message: no id on the card, and Details opens the message in its room', async (t) => {
  const room = '52a8ee6a-98da-4fb3-8229-b9ce27f3f7c9';
  const { page, card, errors } = await open(t, post('', { action: 'task_create', source: 'mcp', proposer: 'employee', employee_name: 'Scout', target: { kind: 'project', id: 'p', name: 'Beacon' }, source_message_space_id: room,
    params: { title: 'Collect the answers', priority: 'p1', project_id: 'p', source_message_id: 'm1', summary: 'Create a task', requested_by_agent: 'scout', source_message_content: 'Please make a task', source_message_space_id: room } }), 'compact', 390);
  assert.doesNotMatch(await card.innerText(), /52a8ee6a|Source message/);
  await press(page, 'Details').click();
  assert.equal(await card.getByRole('link', { name: 'Open source message' }).getAttribute('href'), `/chat?space=${room}&message=m1`);
  assert.deepEqual(errors, []);
});

test('a connected tool with fields named like the source message shows its own, on the card and in the box that asks', async (t) => {
  const { page, card, errors } = await open(t, invoice({ review_level: 'confirm', source_message_content: 'Please send it', source_message_space_id: 'room-9',
    params: { to: 'ap@example.test', source_message_content: 'Its own words', source_message_space_id: 'S-1' } }), 'review', 390);
  for (const own of ['Its own words', 'S-1']) assert.ok((await card.innerText()).includes(own), own);
  await press(page, 'Details').click();
  await card.getByText('“Please send it”').waitFor();
  await press(page, 'Send invoice').click();
  const box = page.getByRole('dialog');
  await box.waitFor();
  for (const own of ['source_message_content', 'Its own words', 'source_message_space_id', 'S-1']) assert.ok((await box.innerText()).includes(own), own);
  assert.deepEqual(errors, []);
});

test('what was decided here keeps the name of its task in its line', async (t) => {
  const { page, errors } = await open(t, post('', { action: 'comment_on_task', approval_status: 'approved', status: 'approved', decided_here: true, params: { task_identifier: TASK, content: 'Ten.' },
    target: { kind: 'project', id: 'p', name: 'Beacon' }, executed_at: new Date().toISOString(),
    receipt: { approved_by_name: 'Nadia', ran_without_approval: false, executed_at: new Date().toISOString(), undone_at: null, undone_by_name: null, can_undo: false, undo_until: null, handed_to_name: null } }),
  'line', 390, NOT_FOUND, FOUND({ id: TASK, number: 11, project_prefix: 'BCN', title: 'Press embargo list', is_deleted: false }));
  await page.getByText('Defty commented on BCN-11 "Press embargo list" in Beacon.').waitFor();
  assert.deepEqual(errors, []);
});

const OTHER = '33333333-3333-4333-8333-333333333333';
const unlink = () => post('', { action: 'remove_dependency', review_level: 'confirm', target: null, params: { source_task_identifier: TASK, target_task_identifier: OTHER } });
for (const found of [true, false]) {
  test(`unlink waits for the names of both tasks, and then says ${found ? 'them' : 'their whole ids in the box'}`, async (t) => {
    const { page, card, errors } = await open(t, unlink(), 'review', 390, NOT_FOUND, NOT_FOUND, true);
    await card.getByText('Defty wants to unlink one task and another task', { exact: true }).waitFor();
    assert.equal(await press(page, 'Remove dependency').isDisabled(), true, 'nobody can press before the tasks are known');
    await page.evaluate(([yes, one, two]: any) => {
      for (const { path, answer } of (window as any).__held) {
        const row = path.endsWith(one) ? { id: one, number: 11, project_prefix: 'BCN', title: 'Press list' } : { id: two, number: 3, project_prefix: 'BCN', title: 'Call the venue' };
        answer(new Response(JSON.stringify(yes ? row : { error: 'Task not found', code: 'NOT_FOUND' }), { status: yes ? 200 : 404 }));
      }
    }, [found, TASK, OTHER]);
    await card.getByText(found ? 'Defty wants to unlink BCN-11 "Press list" and BCN-3 "Call the venue"' : 'Defty wants to unlink task 986c32e8… and task 33333333…', { exact: true }).waitFor();
    await press(page, 'Remove dependency').click();
    const box = page.getByRole('dialog');
    await box.waitFor();
    assert.ok((await box.innerText()).includes(found ? 'unlink BCN-11 "Press list" and BCN-3 "Call the venue".' : `unlink task ${TASK} and task ${OTHER}.`));
    assert.equal(await approved(page), 0);
    assert.deepEqual(errors, []);
  });
}

for (const width of [1440, 390]) {
  test(`${width} px: a card that knows its task by key says the title, and the present one when it changes before the decision`, async (t) => {
    let title = 'Test C';
    const { page, card, errors } = await open(t, post('', { action: 'set_priority', target: null, params: { task_identifier: 'BCN-17', priority: 'p1' } }), 'compact', width, NOT_FOUND,
      () => ({ status: 200, body: [{ id: TASK, number: 17, project_prefix: 'BCN', title }] }));
    await card.getByText('Defty wants to set the priority of BCN-17 "Test C"', { exact: true }).waitFor();
    assert.match(await card.innerText(), /Task\s+BCN-17 "Test C"/);
    title = 'Test C, second run';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await card.getByText('Defty wants to set the priority of BCN-17 "Test C, second run"', { exact: true }).waitFor();
    assert.equal(await card.getAttribute('aria-label'), 'Defty wants to set the priority of BCN-17 "Test C, second run"');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await press(page, 'Set priority').click();
    await page.waitForFunction(() => (window as any).__approved === 1);
    assert.equal(await page.evaluate(() => (window as any).__sent), JSON.stringify({ task_identifier: 'BCN-17', priority: 'p1' }), 'what is sent stays as it was');
    assert.deepEqual(errors, []);
  });
}

test('a title this person may not see leaves the key alone, and a read that fails keeps the name that was there', async (t) => {
  const card17 = () => post('', { action: 'set_priority', target: null, params: { task_identifier: 'BCN-17', priority: 'p1' } });
  const hidden = await open(t, card17(), 'compact', 390, NOT_FOUND, FOUND([]));
  await press(hidden.page, 'Set priority').click();
  await hidden.page.waitForFunction(() => (window as any).__approved === 1);
  let answer: { status: number; body: unknown } | 'broken' = { status: 200, body: [{ id: TASK, number: 17, project_prefix: 'BCN', title: 'Test C' }] };
  const { page, card } = await open(t, card17(), 'compact', 390, NOT_FOUND, () => answer);
  await card.getByText('Defty wants to set the priority of BCN-17 "Test C"', { exact: true }).waitFor();
  answer = 'broken';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(400);
  assert.match(await card.innerText(), /BCN-17 "Test C"/);
  answer = { status: 200, body: [] };
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await card.getByText('Defty wants to set the priority of BCN-17', { exact: true }).waitFor();
});

test('an approved delete keeps the title in its receipt, and asks for nothing more', async (t) => {
  let reads = 0, deleted = false;
  const card17 = post('', { action: 'delete_task', target: null, review_level: 'card', params: { id: 'BCN-17' } });
  const { page, card, errors } = await open(t, card17, 'compact', 390, NOT_FOUND, () => {
    reads += 1;
    return { status: 200, body: deleted ? [] : [{ id: TASK, number: 17, project_prefix: 'BCN', title: 'Test C' }] };
  });
  await card.getByText('Defty wants to delete BCN-17 "Test C"', { exact: true }).waitFor();
  assert.equal(reads, 1);
  await press(page, 'Delete task').click();
  deleted = true;
  await page.waitForFunction(() => (window as any).__approved === 1);
  const receipt = { approved_by_name: 'Nadia', ran_without_approval: false, executed_at: new Date().toISOString(), undone_at: null, undone_by_name: null, can_undo: false, undo_until: null, handed_to_name: null };
  const settled = { ...card17, approval_status: 'approved', status: 'approved', executed_at: new Date().toISOString(), decided_here: true, receipt };
  const line = page.getByText('Defty deleted BCN-17 "Test C".');
  // In the place of the card that waited, and in a new one.
  for (const fresh of [false, true]) {
    await page.evaluate(([action, again]: any) => (window as any).__show(action, 'line', again), [settled, fresh]);
    await line.waitFor();
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await page.waitForTimeout(400);
    assert.equal(await line.count(), 1);
  }
  assert.equal(reads, 1, 'a settled card asks for nothing');
  assert.deepEqual(errors, []);
});

test('coming back to the page asks once, and an answer that says to wait keeps the title', async (t) => {
  let reads = 0, status = 200;
  const { page, card } = await open(t, post('', { action: 'set_priority', target: null, params: { task_identifier: 'BCN-17', priority: 'p1' } }), 'compact', 390, NOT_FOUND, () => {
    reads += 1;
    return { status, body: status === 200 ? [{ id: TASK, number: 17, project_prefix: 'BCN', title: 'Test C' }] : { error: 'Wait', code: 'RATE_LIMITED' } };
  });
  const title = card.getByText('Defty wants to set the priority of BCN-17 "Test C"', { exact: true });
  await title.waitFor();
  const back = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
  await back();
  await page.waitForTimeout(400);
  assert.equal(reads, 2);
  for (status of [429, 408]) {
    const before: number = reads;
    await back();
    await page.waitForTimeout(400);
    assert.ok(reads > before, String(status));
    assert.equal(await title.count(), 1, String(status));
  }
});

test('touch: every button of the card takes a tap over 44 px, compact and full; its round text buttons show 32 px', async (t) => {
  const { page, card } = await open(t, post(LINES), 'compact', 390);
  const small = () => card.locator('button, a').evaluateAll((all: HTMLElement[]) => all.filter((el) => !el.matches('.deft-slim, .deft-btn'))
    .map((el) => ({ name: el.innerText, box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.height < 44 || box.width < 44).map(({ name, box }) => `${name} ${box.width}x${box.height}`));
  const slim = async (name: string) => {
    assert.equal(Math.round((await press(page, name).boundingBox()).height), 32, `${name} shows 32 px`);
    assert.ok(await takes44(press(page, name)), `${name} takes a tap over 44 by 44`);
  };
  await press(page, 'Review').waitFor();
  assert.deepEqual(await small(), []);
  await slim('Details');
  await slim('Review');
  await slim('Dismiss');
  await press(page, 'Review').click();
  await press(page, 'Show less').waitFor();
  assert.deepEqual(await small(), []);
  await slim('Show less');
  await settle(page);
  await press(page, 'Show less').click();
  await press(page, 'Review').waitFor();
  await press(page, 'Dismiss').click();
  await page.waitForFunction(() => (window as any).__dismissed === 1);
});
