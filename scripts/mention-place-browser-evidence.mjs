// Evidence for 168 M1: a mention's Inbox row says who and where, leaves when
// its tag is taken out, and is seen once its message is read in chat. Runs on
// GitHub Actions only, against a synthetic workspace (seed-mention-place-evidence.ts).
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

const TITLES = {
  room: 'Jordan mentioned you in #Launch room',
  task: 'Jordan mentioned you in DEFT-42 Review release',
  comment: 'Jordan mentioned you in a comment on DEFT-42',
  wiki: 'Jordan mentioned you in Launch checklist',
  removable: 'Jordan mentioned you in #Side room',
  reading: 'Jordan mentioned you in #Reading room',
};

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
/** Sam's Inbox mention items, by delivery id: { state, title }. */
async function samItems(page) {
  const { status, body } = await call(page, 'GET', '/api/attention?lane=needs_you&limit=100');
  assert.equal(status, 200, 'reads the Inbox');
  return new Map((body.items ?? []).filter((item) => item.source_type === 'native_mention')
    .map((item) => [item.source_id, { state: item.state, title: item.title }]));
}
async function until(check, what, tries = 30) {
  for (let i = 0; i < tries; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 1000)); }
  throw new Error('Timed out: ' + what);
}

try {
  const sam = await newPage(1280, 900, true);
  await signIn(sam.page, fixture.samEmail);

  // 1. Every mention is listed, unseen, with its place in the title.
  let items = await samItems(sam.page);
  for (const [key, title] of Object.entries(TITLES)) {
    const item = items.get(fixture.deliveries[key]);
    assert.ok(item, 'listed: ' + key);
    assert.equal(item.title, title);
    assert.equal(item.state, 'open_unseen', key + ' starts unseen');
  }
  note('1. six mention items listed, all open_unseen, titles: ' + JSON.stringify(Object.values(TITLES)));
  await sam.page.goto(base + '/dashboard', { waitUntil: 'domcontentloaded' });
  await sam.page.waitForTimeout(2000);
  await shot(sam.page, '01-before-read-dashboard');

  // 2. Read in chat: Sam opens the reading room. Its mention is seen; the others stay unseen.
  await sam.page.goto(base + '/chat?space=' + fixture.readingRoomId, { waitUntil: 'domcontentloaded' });
  await sam.page.getByText('Agenda for Friday', { exact: false }).first().waitFor({ timeout: 20_000 });
  await shot(sam.page, '02-reading-room-open');
  await until(async () => (await samItems(sam.page)).get(fixture.deliveries.reading)?.state === 'open_seen', 'the reading-room mention is seen');
  items = await samItems(sam.page);
  for (const key of ['room', 'task', 'comment', 'wiki', 'removable']) {
    assert.equal(items.get(fixture.deliveries[key])?.state, 'open_unseen', key + ' stays unseen: only the room that was read counts');
  }
  note('2. after opening #Reading room: reading=open_seen; room, task, comment, wiki, removable stay open_unseen');

  // 3. The Inbox lists the rows by place.
  await sam.page.goto(base + '/inbox', { waitUntil: 'domcontentloaded' });
  for (const title of Object.values(TITLES)) await sam.page.getByText(title, { exact: true }).first().waitFor({ timeout: 20_000 });
  await shot(sam.page, '03-inbox-rows-by-place');
  note('3. Inbox shows: ' + Object.values(TITLES).join(' | '));

  // 4. Jordan takes the tag out of the side-room message (the real edit route; the publication job runs in the API).
  const owner = await newPage(1280, 900, false);
  await signIn(owner.page, fixture.ownerEmail);
  const edit = await call(owner.page, 'PATCH', '/api/messages/' + fixture.removableMessageId, { content: 'Draft note (tag removed)' });
  assert.equal(edit.status, 200, 'the edit is saved');
  await until(async () => !(await samItems(sam.page)).has(fixture.deliveries.removable), 'the removed tag takes the item with it');
  const notices = await call(sam.page, 'GET', '/api/notifications');
  assert.ok(!(notices.body.notifications ?? []).some((n) => n.id === fixture.deliveries.removable), 'and its notification');
  await sam.page.reload({ waitUntil: 'domcontentloaded' });
  await sam.page.getByText(TITLES.room, { exact: true }).first().waitFor({ timeout: 20_000 });
  assert.equal(await sam.page.getByText(TITLES.removable, { exact: true }).count(), 0, 'the side-room row is gone');
  await shot(sam.page, '04-inbox-after-tag-removed');
  note('4. after Jordan removed the tag: the #Side room item and notification are gone; the other rows stay');

  // 5. Phone width.
  const phone = await newPage(390, 844, false);
  await signIn(phone.page, fixture.samEmail);
  await phone.page.goto(base + '/inbox', { waitUntil: 'domcontentloaded' });
  await phone.page.getByText(TITLES.task, { exact: true }).first().waitFor({ timeout: 20_000 });
  await shot(phone.page, '05-inbox-phone');
  await phone.context.close();
  await owner.context.close();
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
