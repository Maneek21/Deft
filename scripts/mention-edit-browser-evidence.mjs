// Evidence for 168 M1 edit refresh: a chat mention's Inbox row shows the
// message's text; when Jordan edits the message and Sam is still tagged, Sam's
// row shows the new text; Riley, whose tag the edit took out, never gets the
// new text. Runs on GitHub Actions only, against a synthetic workspace
// (seed-mention-edit-evidence.ts).
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_MENTION_FIXTURE_PATH;
const output = process.env.DEFT_MENTION_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Synthetic fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
await mkdir(output, { recursive: true });

const OLD = 'the launch is on Tuesday.';
const NEW = 'the launch moved to Thursday.';

const browser = await chromium.launch({ headless: true });
const errors = [];
const results = [];
const log = [];
const note = (line) => { log.push(line); console.log(line); };

async function newPage(width, height, video) {
  const context = await browser.newContext({ viewport: { width, height },
    ...(video ? { recordVideo: { dir: path.join(output, 'videos'), size: { width, height } } } : {}) });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(response.status() + ' ' + response.url().split('?')[0]); });
  return { context, page };
}
const shot = async (page, name) => { await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true }); results.push(name); };
async function signIn(page, email) {
  await page.goto(base + '/login', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), 'signs in through the API');
  await page.waitForURL((url) => !url.pathname.includes('login'));
}
/** Calls the API as the signed-in person of `page`. */
const call = (page, method, route, body) => page.evaluate(async ([api, m, r, b]) => {
  const response = await fetch(api + r, { method: m, headers: { 'Content-Type': 'application/json',
    Authorization: 'Bearer ' + localStorage.getItem('deft-access-token') }, ...(b ? { body: JSON.stringify(b) } : {}) });
  return { status: response.status, body: await response.json().catch(() => null) };
}, [apiBase, method, route, body]);
/** What the signed-in person is shown for delivery `id`: the Inbox item's body (null when not listed) and every notification body. */
async function shown(page, id) {
  const attention = await call(page, 'GET', '/api/attention?lane=needs_you&limit=100');
  assert.equal(attention.status, 200, 'reads the Inbox');
  const item = (attention.body.items ?? []).find((row) => row.source_type === 'native_mention' && row.source_id === id);
  const notices = await call(page, 'GET', '/api/notifications');
  const notice = (notices.body?.notifications ?? []).find((row) => row.id === id);
  return { listed: Boolean(item), item: item?.body ?? null, notice: notice?.body ?? null, everything: JSON.stringify([attention.body, notices.body]) };
}
async function until(check, what, tries = 40) {
  for (let i = 0; i < tries; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 1000)); }
  throw new Error('Timed out: ' + what);
}

try {
  const sam = await newPage(1280, 900, true);
  await signIn(sam.page, fixture.samEmail);

  // 1. Before the edit: Sam's row shows the message as sent.
  let now = await shown(sam.page, fixture.deliveries.sam);
  assert.ok(now.listed && (now.item ?? '').includes(OLD), 'Sam is shown the message as sent');
  await sam.page.goto(base + '/inbox', { waitUntil: 'domcontentloaded' });
  await sam.page.getByText(OLD, { exact: false }).first().waitFor({ timeout: 20_000 });
  await shot(sam.page, '01-sam-inbox-before-edit');
  note('1. before the edit, Sam\'s Inbox row shows: "' + OLD + '"');

  const riley = await newPage(1280, 900, false);
  await signIn(riley.page, fixture.rileyEmail);
  now = await shown(riley.page, fixture.deliveries.riley);
  assert.ok(now.listed && (now.item ?? '').includes(OLD), 'Riley is shown the message as sent');
  note('2. before the edit, Riley\'s row shows the same text');

  // 3. Jordan edits the message through the real edit route: Sam stays tagged, Riley's tag is taken out.
  const owner = await newPage(1280, 900, false);
  await signIn(owner.page, fixture.ownerEmail);
  const edit = await call(owner.page, 'PATCH', '/api/messages/' + fixture.messageId, { content: `${fixture.samTag} ${NEW}` });
  assert.equal(edit.status, 200, 'the edit is saved');
  await until(async () => ((await shown(sam.page, fixture.deliveries.sam)).item ?? '').includes(NEW), 'Sam\'s row shows the edited text');
  now = await shown(sam.page, fixture.deliveries.sam);
  assert.equal((now.item ?? '').includes(OLD), false, 'the old text is gone from the row');
  assert.ok((now.notice ?? '').includes(NEW) && !(now.notice ?? '').includes(OLD), 'the notification shows the edited text');
  await sam.page.reload({ waitUntil: 'domcontentloaded' });
  await sam.page.getByText(NEW, { exact: false }).first().waitFor({ timeout: 20_000 });
  assert.equal(await sam.page.getByText(OLD, { exact: false }).count(), 0, 'the Inbox no longer shows the old text');
  await shot(sam.page, '02-sam-inbox-after-edit');
  note('3. after Jordan\'s edit, Sam\'s Inbox row and notification show: "' + NEW + '"; the old text is gone');

  // 4. Riley, untagged by the edit, never gets the new text (their row stays as it was, or leaves).
  await new Promise((r) => setTimeout(r, 3000));
  now = await shown(riley.page, fixture.deliveries.riley);
  assert.equal(now.everything.includes('Thursday'), false, 'nothing Riley is served carries the new text');
  await riley.page.goto(base + '/inbox', { waitUntil: 'domcontentloaded' });
  await riley.page.waitForTimeout(2500);
  assert.equal(await riley.page.getByText('Thursday', { exact: false }).count(), 0, 'Riley\'s Inbox never shows the new text');
  await shot(riley.page, '03-riley-inbox-after-edit');
  note('4. Riley (untagged by the edit): ' + (now.listed ? 'row still shows the text as sent' : 'row gone') + '; nothing served carries the new text');

  // 5. Phone width, Sam.
  const phone = await newPage(390, 844, false);
  await signIn(phone.page, fixture.samEmail);
  await phone.page.goto(base + '/inbox', { waitUntil: 'domcontentloaded' });
  await phone.page.getByText(NEW, { exact: false }).first().waitFor({ timeout: 20_000 });
  await shot(phone.page, '04-sam-inbox-phone');
  note('5. at 390 px Sam\'s row shows the edited text');
  await phone.context.close();
  await owner.context.close();
  await riley.context.close();
  await sam.context.close();

  assert.deepEqual(errors, [], 'no page errors and no 5xx');
  note('PASS ' + results.length + ' screenshots');
} catch (error) {
  note('FAIL ' + (error && error.message));
  throw error;
} finally {
  await writeFile(path.join(output, 'run.log'), log.join('\n') + '\n' + (errors.length ? 'errors: ' + errors.join(' | ') + '\n' : ''));
  await browser.close();
}
