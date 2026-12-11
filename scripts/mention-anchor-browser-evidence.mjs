// Evidence for 168 M4: a document-body mention opens the document at the tag,
// not at the top. Sam opens the Inbox, clicks "Jordan mentioned you in Launch
// plan", and the page lands on the paragraph that tags them (paragraph 32 of
// 40). Runs on GitHub Actions only, against a synthetic workspace
// (seed-mention-anchor-evidence.ts).
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_MENTION_FIXTURE_PATH;
const output = process.env.DEFT_MENTION_EVIDENCE_DIR;
if (!fixturePath || !output) throw new Error('Synthetic fixture and evidence paths are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
await mkdir(output, { recursive: true });

const TITLE = 'Jordan mentioned you in Launch plan';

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
// Viewport shots: what the reader sees on arrival.
const shot = async (page, name) => { await page.screenshot({ path: path.join(output, name + '.png') }); results.push(name); };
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
/** Whether the block `id` is fully inside the viewport. */
const inView = (page, id) => page.evaluate((blockId) => {
  const el = document.querySelector(`.deft-document-editor [data-id="${CSS.escape(blockId)}"]`);
  if (!el) return false;
  const box = el.getBoundingClientRect();
  return box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight;
}, id);
async function until(check, what, tries = 30) {
  for (let i = 0; i < tries; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 1000)); }
  throw new Error('Timed out: ' + what);
}

try {
  // 0. The stored notice links to the tag's block.
  assert.equal(fixture.link, `/d/${fixture.documentId}?block=${fixture.blockId}`);
  note('0. the notice links /d/<document>?block=' + fixture.blockId);

  const sam = await newPage(1280, 800, true);
  await signIn(sam.page, fixture.samEmail);

  // 1. Control: the document opened plainly shows its top; the tagged paragraph is below the fold.
  await sam.page.goto(base + '/d/' + fixture.documentId, { waitUntil: 'domcontentloaded' });
  await sam.page.getByText('1. Owners: notes for the launch, line 1.').first().waitFor({ timeout: 30_000 });
  await sam.page.waitForTimeout(1500);
  assert.equal(await inView(sam.page, 'h-top'), true, 'plain link: the top is shown');
  assert.equal(await inView(sam.page, fixture.blockId), false, 'plain link: the tag is below the fold');
  await shot(sam.page, '01-plain-link-opens-at-top');
  note('1. /d/<document> without ?block: the top is shown, the tagged paragraph is below the fold');

  // 2. The Inbox row.
  await sam.page.goto(base + '/inbox', { waitUntil: 'domcontentloaded' });
  const row = sam.page.getByText(/mentioned you in Launch plan/).first();
  await row.waitFor({ timeout: 20_000 });
  await shot(sam.page, '02-inbox-row');
  note('2. Inbox shows: ' + TITLE);

  // 3. Clicking it opens the document at the tag.
  await row.click();
  await sam.page.waitForURL((url) => url.pathname === '/d/' + fixture.documentId && url.searchParams.get('block') === fixture.blockId, { timeout: 20_000 });
  await until(() => inView(sam.page, fixture.blockId), 'the tagged paragraph comes into view');
  await sam.page.waitForTimeout(800);
  assert.equal(await inView(sam.page, fixture.blockId), true, 'the tagged paragraph stays in view');
  assert.equal(await inView(sam.page, 'h-top'), false, 'the page is no longer at the top');
  await shot(sam.page, '03-clicked-opens-at-tag');
  note('3. clicking the row opened /d/<document>?block=' + fixture.blockId + ' with the tagged paragraph in view');
  await sam.context.close();

  // 4. Phone width, following the link directly.
  const phone = await newPage(390, 844, false);
  await signIn(phone.page, fixture.samEmail);
  await phone.page.goto(base + fixture.link, { waitUntil: 'domcontentloaded' });
  await until(() => inView(phone.page, fixture.blockId), 'the tagged paragraph comes into view on a phone');
  await phone.page.waitForTimeout(800);
  await shot(phone.page, '04-phone-opens-at-tag');
  note('4. at 390 px the link opens with the tagged paragraph in view');
  await phone.context.close();

  assert.deepEqual(errors, [], 'no page errors and no 5xx');
  note('PASS ' + results.length + ' screenshots');
} catch (error) {
  note('FAIL ' + (error && error.message));
  throw error;
} finally {
  await writeFile(path.join(output, 'run.log'), log.join('\n') + '\n' + (errors.length ? 'errors: ' + errors.join(' | ') + '\n' : ''));
  await browser.close();
}
