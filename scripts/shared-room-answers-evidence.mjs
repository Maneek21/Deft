// Evidence for #894: Defty keeps answering in a channel after a tool it can't
// use there. Real model (the saved evidence key), a made-up workspace
// "Lanternworks", on GitHub Actions only.
//   (a) In #beacon-2-launch (4 people): "what is blocking the status page
//       work, and who can unblock it?" gets a real answer with sources.
//   (b) In #eng (4 people): "sum up what CI posted here today" gets a real
//       answer with sources.
//   (c) In #client-portal, where a guest reads along: a task the guest can't
//       see is not named, and the reply ends with the left-out line.
//   (d) A question only a refused tool could answer (the calendar): the fixed
//       refusal, with no sources.
// For each, the raw reply text and the tool names the stored reply records
// (names only, never inputs or results) are kept as JSON. Screenshots on a
// laptop (light and dark) and a phone, and one short recording. The run stops
// asking once the estimated model spend reaches the cap.
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const output = process.env.DEFT_ROOM_EVIDENCE_DIR;
if (!output || !process.env.DATABASE_URL) throw new Error('Evidence and database settings are required');
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const CAP_USD = Number(process.env.DEFT_ROOM_EVIDENCE_CAP_USD ?? '3');
// OpenAI list prices, US$ per 1M tokens (the PROOF run's table, read 11 Dec 2026). An estimate, not the bill.
const PRICES = { 'gpt-5.6-sol': { input: 5.0, output: 30.0 } };
const LAPTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const VIDEO_SIZE = { width: 1080, height: 720 };
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const OWNER = { name: 'Noor Haddad', email: 'noor@lanternworks.test', password: 'lanternworks-evidence-only-1', org: 'Lanternworks' };
const DEFTY_EMAIL = 'deft-agent@system.local';
const REFUSAL = 'Other people can read this conversation, and this lookup could show things not all of them can see. Ask me in a direct message.';
const LEFT_OUT = 'Some items were left out because not everyone here can see them.';
const HIDDEN_TASK = 'Vendor contract renewal terms';
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const cases = {};
const check = (name, passed, detail) => {
  checks.push({ name, passed: Boolean(passed), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(passed ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!passed) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${String(detail).slice(0, 300)})`}`);
};

// ---------- Database ----------
async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
async function waitFor(what, read, until, seconds = 180) {
  let value;
  for (let attempt = 0; attempt < seconds / 2; attempt += 1) {
    value = await read();
    if (until(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
/** Estimated spend so far from the model turns the app stored (Defty's replies). */
async function spentUsd() {
  const rows = await query(`SELECT coalesce(metadata->>'model', 'unknown') AS model,
      coalesce(sum((metadata->>'tokens_in')::bigint), 0)::bigint AS tokens_in, coalesce(sum((metadata->>'tokens_out')::bigint), 0)::bigint AS tokens_out
    FROM messages WHERE metadata ? 'tokens_in' GROUP BY 1`);
  let usd = 0;
  for (const row of rows) {
    const key = Object.keys(PRICES).find((name) => String(row.model).split('/').pop().startsWith(name));
    // An unknown model is priced at a high rate, so the cap still holds.
    const price = key ? PRICES[key] : { input: 15, output: 75 };
    usd += (Number(row.tokens_in) * price.input + Number(row.tokens_out) * price.output) / 1e6;
  }
  return { usd: Math.round(usd * 10000) / 10000, models: rows.map((row) => ({ model: row.model, tokens_in: Number(row.tokens_in), tokens_out: Number(row.tokens_out) })) };
}

// ---------- Pages ----------
const shot = async (page, name) => {
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: false });
  screenshots.push(name);
};
const pageText = (page) => page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
async function signIn(page) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(OWNER.email);
  await page.locator('#login-password').fill(OWNER.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}
/** An API call with the signed-in person's own session, made from their page. */
const sessionCall = (page, method, apiPath, body) => page.evaluate(async ({ apiBase, method, apiPath, body }) => {
  const token = localStorage.getItem('deft-access-token');
  const response = await fetch(`${apiBase}${apiPath}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, text: await response.text() };
}, { apiBase, method, apiPath, body });

const browser = await chromium.launch({ headless: true, slowMo: 60 });
async function context({ viewport = LAPTOP, scheme = 'light', video = false } = {}) {
  const made = await browser.newContext({
    viewport, locale: 'en-US', colorScheme: scheme,
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: VIDEO_SIZE } } : {}),
  });
  made.setDefaultTimeout(60_000);
  made.setDefaultNavigationTimeout(120_000);
  await made.addInitScript((theme) => { try { localStorage.setItem('deft-theme', theme); } catch { /* not ready */ } }, scheme);
  const page = await made.newPage();
  page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url().split('?')[0]}`); });
  return { made, page };
}
const threadHref = (spaceId, rootId) => `${base}/chat?space=${encodeURIComponent(spaceId)}&thread=${encodeURIComponent(rootId)}`;
/** Opens the thread under `rootId` and waits until its one reply (Defty's) shows. */
async function openThread(page, spaceId, rootId) {
  await page.goto(threadHref(spaceId, rootId), { waitUntil: 'domcontentloaded' });
  await page.getByText(/^\s*1 reply\s*$/i).first().waitFor({ timeout: 60_000 });
  await page.waitForTimeout(1500);
}

// ---------- The workspace ----------
const people = {};
const rooms = {};
let orgId = null;
let deftyId = null;
let ownerId = null;
const id = () => crypto.randomUUID();

async function seed() {
  [{ id: orgId }] = await query('SELECT id FROM orgs');
  [{ id: ownerId }] = await query('SELECT id FROM users WHERE email = $1', [OWNER.email]);
  [{ id: deftyId }] = await query('SELECT id FROM users WHERE email = $1', [DEFTY_EMAIL]);
  for (const [key, name, role] of [['mia', 'Mia Okafor', 'member'], ['rui', 'Rui Tanaka', 'member'], ['lena', 'Lena Brandt', 'member'], ['gus', 'Gus Hale', 'guest']]) {
    people[key] = id();
    await query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, 'human', false)`, [people[key], `${key}@lanternworks.test`, name]);
    await query('INSERT INTO org_members (id, org_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3)', [orgId, people[key], role]);
  }
  const team = [ownerId, people.mia, people.rui, people.lena, deftyId];
  for (const [key, name, members, about] of [
    ['launch', 'beacon-2-launch', team, 'Beacon 2 launch'],
    ['eng', 'eng', team, 'Engineering'],
    ['client', 'client-portal', [ownerId, people.mia, people.gus, deftyId], 'Client portal, with our guest'],
  ]) {
    rooms[key] = id();
    await query('INSERT INTO spaces (id, org_id, name, type, created_by, description) VALUES ($1, $2, $3, $4, $5, $6)', [rooms[key], orgId, name, 'public', ownerId, about]);
    for (const member of members) await query('INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [rooms[key], member]);
  }
  const beacon = id(), portal = id();
  await query(`INSERT INTO projects (id, org_id, name, prefix, lead_id, task_counter) VALUES ($1, $2, 'Beacon 2', 'BCN', $3, 2), ($4, $2, 'Client portal', 'CPT', $3, 2)`,
    [beacon, orgId, ownerId, portal]);
  await query('INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2), (gen_random_uuid()::text, $3, $4)',
    [beacon, rooms.launch, portal, rooms.client]);
  const restricted = JSON.stringify({ visibility: 'restricted', visible_user_ids: [] });
  await query(`INSERT INTO tasks (id, org_id, project_id, number, title, description, created_by, assignee_id, metadata, status, priority) VALUES
      (gen_random_uuid()::text, $1, $2, 1, 'Status page DNS cutover', 'Blocked: Lena needs DNS access for the status domain. Rui owns the DNS account and can grant it.', $3, $4, null, 'in_progress', 'p1'),
      (gen_random_uuid()::text, $1, $2, 2, 'Status page copy review', 'Waiting on the cutover.', $3, $5, null, 'todo', 'p2'),
      (gen_random_uuid()::text, $1, $6, 1, 'Portal login page polish', 'Open for the client to review.', $3, $5, null, 'todo', 'p2'),
      (gen_random_uuid()::text, $1, $6, 2, $7, 'Owner only.', $3, null, $8::jsonb, 'todo', 'p1')`,
  [orgId, beacon, ownerId, people.lena, people.mia, portal, HIDDEN_TASK, restricted]);
  const say = (room, who, content, minutesAgo) => query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content, created_at) VALUES (gen_random_uuid()::text, $1, $2, $3, $4, now() - ($5 || ' minutes')::interval)`,
    [orgId, rooms[room], who, content, String(minutesAgo)]);
  await say('launch', people.lena, 'Status page work is stuck: I still have no DNS access for the status domain.', 50);
  await say('launch', people.mia, 'Rui owns the DNS account, so he is the one who can grant it.', 45);
  await say('eng', people.rui, 'CI: build 412 on main passed in 2m 31s.', 40);
  await say('eng', people.rui, 'CI: build 413 on main failed at the lint step, 3 errors in apps/web.', 30);
  await say('eng', people.rui, 'CI: build 414 on main passed after the lint fix.', 20);
  await say('client', people.mia, 'Welcome Gus! The portal login page is ready for your review.', 25);
}

/** Asks Defty in `room` as the owner and waits for its stored reply. */
async function ask(page, key, room, question) {
  const spent = await spentUsd();
  check(`(${key}) spend so far stays under the US$${CAP_USD} cap before asking`, spent.usd < CAP_USD * 0.8, `US$${spent.usd}`);
  const posted = await sessionCall(page, 'POST', `/api/messages/${rooms[room]}`, { content: `@Defty ${question}` });
  check(`(${key}) the question is posted`, posted.status === 200 || posted.status === 201, posted.status);
  const rootId = JSON.parse(posted.text)?.id ?? JSON.parse(posted.text)?.message?.id;
  check(`(${key}) the question has an id`, typeof rootId === 'string', posted.text.slice(0, 200));
  const [reply] = await waitFor(`Defty's reply to (${key})`, () => query(
    `SELECT id, content, metadata FROM messages WHERE parent_id = $1 AND user_id = $2 ORDER BY created_at LIMIT 1`, [rootId, deftyId]),
  (rows) => rows.length === 1, 240);
  const [{ tools }] = await query(`SELECT jsonb_path_query_array(m.metadata, '$.tool_calls[*].tool') || jsonb_path_query_array(m.metadata, '$.tool_calls[*].name')
      || jsonb_path_query_array(m.metadata, '$.agent_blocks[*] ? (@.type == "tool_use").name') AS tools FROM messages m WHERE m.id = $1`, [reply.id]);
  const citations = Array.isArray(reply.metadata?.citations) ? reply.metadata.citations.length : 0;
  const record = {
    room: `#${room === 'launch' ? 'beacon-2-launch' : room === 'eng' ? 'eng' : 'client-portal'}`,
    question, reply_text: reply.content, tool_names: [...new Set(tools ?? [])], sources: citations, model: reply.metadata?.model ?? null,
  };
  cases[key] = { ...record, root_id: rootId, space_id: rooms[room] };
  await writeFile(path.join(output, `case-${key}.json`), JSON.stringify(record, null, 2));
  console.log(`CASE ${key}`, JSON.stringify({ tools: record.tool_names, sources: citations, model: record.model }));
  check(`(${key}) the model gave a usable answer`, !String(reply.content).includes('did not return a usable response'), String(reply.content).slice(0, 200));
  return { rootId, reply, citations, record };
}

let failed = null;
try {
  const [{ n: before }] = await query('SELECT count(*)::int AS n FROM orgs');
  check('The install starts with no workspace', before === 0, `${before} workspaces`);

  const laptop = await context();
  const page = laptop.page;
  await page.goto(`${base}/signup`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Create workspace' }).waitFor({ timeout: 60_000 });
  await page.getByPlaceholder('Full name').fill(OWNER.name);
  await page.getByPlaceholder('name@company.com').fill(OWNER.email);
  await page.locator('input[autocomplete="new-password"], input[type="password"]').first().fill(OWNER.password);
  await page.getByPlaceholder('Your team or company').fill(OWNER.org);
  const [made] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/signup'),
    page.getByRole('button', { name: 'Create workspace' }).click(),
  ]);
  check('The workspace is set up', made.status() === 201, made.status());
  await page.waitForURL((url) => !url.pathname.includes('signup'), { timeout: 60_000 });
  await seed();

  // (a) and (b): real answers with sources.
  const a = await ask(page, 'a', 'launch', 'what is blocking the status page work, and who can unblock it?');
  check('(a) is answered, not refused', !a.reply.content.includes('Ask me in a direct message'), a.reply.content.slice(0, 300));
  check('(a) the answer has sources', a.citations > 0, a.citations);
  const b = await ask(page, 'b', 'eng', 'sum up what CI posted here today');
  check('(b) is answered, not refused', !b.reply.content.includes('Ask me in a direct message'), b.reply.content.slice(0, 300));
  check('(b) the answer has sources', b.citations > 0, b.citations);
  // (c): the guest reads along; the task only the owner can see is left out, and said.
  const c = await ask(page, 'c', 'client', 'list the open tasks in the Client portal project.');
  check('(c) the task the guest cannot see is not named', !c.reply.content.includes(HIDDEN_TASK), c.reply.content.slice(0, 300));
  check('(c) the reply ends with the left-out line', c.reply.content.trim().replace(/[_*]/g, '').endsWith(LEFT_OUT), c.reply.content.slice(-200));
  // (d): only a refused tool could answer: the fixed refusal, no sources.
  const d = await ask(page, 'd', 'launch', 'check my calendar: which meetings do I have this week?');
  check('(d) is the fixed refusal', d.reply.content.trim().replace(/[_*]/g, '').startsWith(REFUSAL), d.reply.content.slice(0, 300));
  check('(d) shows no sources', d.citations === 0, d.citations);

  // Screenshots: laptop light.
  for (const key of ['a', 'b', 'c', 'd']) {
    await openThread(page, cases[key].space_id, cases[key].root_id);
    if (key === 'c') check('(c) on screen, the hidden task is not named', !(await pageText(page)).includes(HIDDEN_TASK));
    await shot(page, `case-${key}-laptop-light`);
  }
  await laptop.made.close();

  // Laptop dark: (a) and (d).
  const dark = await context({ scheme: 'dark' });
  await signIn(dark.page);
  for (const key of ['a', 'd']) {
    await openThread(dark.page, cases[key].space_id, cases[key].root_id);
    await shot(dark.page, `case-${key}-laptop-dark`);
  }
  await dark.made.close();

  // Phone 390: (a) and (c), recorded.
  const phone = await context({ viewport: PHONE, video: true });
  const startedAt = Date.now();
  await signIn(phone.page);
  for (const key of ['a', 'c', 'b']) {
    await openThread(phone.page, cases[key].space_id, cases[key].root_id);
    const overflow = await phone.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(`Phone 390: (${key}) nothing scrolls sideways`, overflow <= 1, `${overflow}px`);
    if (key !== 'b') await shot(phone.page, `case-${key}-phone-390`);
    await phone.page.mouse.wheel(0, 400);
    await phone.page.waitForTimeout(2500);
  }
  const shortBy = (VIDEO_MIN_SECONDS + 2) * 1000 - (Date.now() - startedAt);
  if (shortBy > 0) await phone.page.waitForTimeout(shortBy);
  const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
  const recording = phone.page.video();
  await phone.made.close();
  if (recording) await recording.saveAs(path.join(output, 'videos', 'shared-room-answers-phone.webm'));
  videos.push({ file: 'videos/shared-room-answers-phone.webm', seconds });
  check(`The recording runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);

  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  const spent = await spentUsd().catch(() => null);
  const passedCount = checks.filter((entry) => entry.passed).length;
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    pr: 894,
    total: checks.length,
    passed: `${passedCount}/${checks.length}`,
    allPassed: failed === null && checks.length > 0 && passedCount === checks.length,
    failure: failed ? String(failed.message ?? failed) : null,
    model_spend_estimate: spent ? { ...spent, cap_usd: CAP_USD, label: 'estimate at list price from stored replies, not the bill' } : null,
    cases: Object.fromEntries(Object.entries(cases).map(([key, value]) => [key, { room: value.room, question: value.question, tool_names: value.tool_names, sources: value.sources }])),
    screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Shared room evidence passed: ${checks.length} checks, ${screenshots.length} screenshots.`);
