// Browser evidence for three fixes, on GitHub Actions only, against made-up
// workspaces (apps/api/test/fixtures/seed-169-fixes-evidence.ts):
//   A  an AI key is checked when it is saved, and named when it is refused;
//   B  an agent or Defty proposing a task in a workspace with no project is
//      told so at once, and nothing waits for approval;
//   C  the People page of a workspace that has just started shows its seats;
//   D  so does the page of one that comes back with an expired seat limit, and
//      an invite gets its own try after a look that found no answer.
// Run once per part: `node scripts/169-fixes-browser-evidence.mjs workspaces`
// (A and B), `... seats` (C, with the API started in the other mode) and
// `... resumed` (D, the same with an expired limit already stored).
// Videos are desktop, light; stills add desktop dark and phone light and dark.
// Every picture is taken only after what it shows has been checked. The
// process exits non-zero if a check fails.
import { createHmac, createPrivateKey, sign } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import { chromium } from 'playwright';

const part = process.argv[2];
const output = process.env.EVIDENCE_DIR;
const fixture = JSON.parse(await readFile(process.env.EVIDENCE_FIXTURE_PATH, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const DESKTOP = { width: 1280, height: 853 };
const PHONE = { width: 390, height: 844 };
const VIDEO_SIZE = { width: 1080, height: 720 };
const CAPTION_READ_MS = 2400;
const HOLD_MS = 1800;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const MADE_UP_KEY = 'sk-made-up-key-for-this-run-0001';
const REFUSED_ON_SAVE = 'OpenAI did not accept this key. Check it and try again.';
const UNCHECKED = 'Your OpenAI key is saved, but it could not be checked yet.';
const REFUSED_LATER = "This workspace's OpenAI key was refused. An owner or admin can fix it in Settings, AI.";
const NO_PROJECT = 'There is no project to put this task in yet. Ask an owner or admin to create one.';
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 300)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};
const aiMode = (mode) => writeFile(process.env.EVIDENCE_AI_MODE_FILE, `${mode}\n`, 'utf8');

// ---------- Captions and pictures ----------
const captionText = new WeakMap();
const applyCaption = (page, text) => page.evaluate((value) => {
  sessionStorage.setItem('evidence-caption', value);
  window.__paintEvidenceCaption?.();
}, text).catch(() => undefined);
const caption = async (page, text) => {
  captionText.set(page, text);
  await applyCaption(page, text);
  if (!page.url().startsWith('about:')) await page.waitForTimeout(CAPTION_READ_MS);
};
const shot = async (page, name) => {
  await page.waitForTimeout(HOLD_MS);
  await page.evaluate(() => { window.__evidenceCaptionHidden = true; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  const file = `${part}-${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`;
  await page.screenshot({ path: path.join(output, file) });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(file);
};
const pageText = (page) => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
  return copy.innerText.replace(/\s+/g, ' ');
});
const noSidewaysScroll = async (page, where) => check(`${where}: the page does not scroll sideways`,
  await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));

// ---------- Sign-in ----------
function totpCode(secret) {
  let bits = '';
  for (const letter of secret.replace(/[\s=-]/g, '').toUpperCase()) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(letter).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  return String((digest.readUInt32BE(digest.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
const posted = (page, pathname) => page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === pathname);
async function signIn(page, person, password, totpSecret) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(person.email);
  await page.locator('#login-password').fill(password);
  const [response] = await Promise.all([posted(page, '/api/auth/login'), page.getByRole('button', { name: /Sign [Ii]n/ }).click()]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  if (totpSecret) {
    await page.locator('#login-two-step-code').waitFor();
    await page.locator('#login-two-step-code').fill(totpCode(totpSecret));
    const [verified] = await Promise.all([posted(page, '/api/auth/two-step/verify'), page.getByRole('button', { name: 'Continue' }).click()]);
    if (!verified.ok()) throw new Error(`Two-step sign-in failed with ${verified.status()}`);
  }
  await page.waitForURL((url) => !url.pathname.includes('login'));
}
/** The signed-in person's own read of the API. */
const read = (page, route) => page.evaluate(async ({ url }) => {
  const response = await fetch(url, { headers: { authorization: `Bearer ${localStorage.getItem('deft-access-token')}` } });
  return response.json();
}, { url: `${api}${route}` });

const browser = await chromium.launch({ headless: true, slowMo: 120 });
async function journey(name, { video = true, viewport = DESKTOP, theme = 'light', storageState } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US', timezoneId: 'UTC', ...(storageState ? { storageState } : {}),
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: VIDEO_SIZE } } : {}),
  });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch { /* storage not ready */ } }, theme);
  await context.addInitScript(() => {
    const loadedAt = Date.now();
    window.__paintEvidenceCaption = () => {
      if (!document.body) return;
      if (!document.documentElement.hasAttribute('data-deft-browser-features') && Date.now() - loadedAt < 5000) return;
      let text = '';
      try { text = sessionStorage.getItem('evidence-caption') ?? ''; } catch { /* storage not ready */ }
      let bar = document.getElementById('evidence-caption');
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'evidence-caption';
        bar.setAttribute('aria-hidden', 'true');
        bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:2147483647;padding:10px 16px;'
          + 'background:rgba(15,23,42,.94);color:#fff;font:600 15px/1.35 system-ui,sans-serif;pointer-events:none;';
        document.body.appendChild(bar);
      }
      if (bar.textContent !== text) bar.textContent = text;
      bar.style.display = text && !window.__evidenceCaptionHidden ? 'block' : 'none';
    };
    setInterval(window.__paintEvidenceCaption, 500);
  });
  const page = await context.newPage();
  page.on('domcontentloaded', () => { const text = captionText.get(page); if (text !== undefined) void applyCaption(page, text); });
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${response.url().split('?')[0]}`); });
  const startedAt = Date.now();
  try {
    const result = await run(page);
    if (video) {
      // Keep the closing caption on screen long enough for the video to reach its minimum length.
      await page.waitForTimeout(Math.max(1200, 33_000 - (Date.now() - startedAt)));
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      videos.push({ file: `videos/${name}.webm`, seconds });
      check(`Video "${name}" runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
    }
    return result;
  } catch (error) {
    await page.screenshot({ path: path.join(output, `failure-${name}.png`), fullPage: true }).catch(() => undefined);
    console.log('URL', page.url());
    console.log((await pageText(page).catch(() => '')).slice(-3000));
    throw error;
  } finally {
    const recording = page.video();
    await context.close();
    if (recording) await recording.saveAs(path.join(output, 'videos', `${name}.webm`)).catch(() => undefined);
  }
}
const STILLS = [['desktop-dark', DESKTOP, 'dark'], ['phone-light', PHONE, 'light'], ['phone-dark', PHONE, 'dark']];

// ---------- Shared steps ----------
/** Ask Defty in the direct chat and wait for an answer that contains `expected`. */
async function askDefty(page, spaceId, question, expected) {
  await page.goto(`${base}/chat?space=${encodeURIComponent(spaceId)}`, { waitUntil: 'domcontentloaded' });
  const composer = page.locator('[contenteditable="true"]').last();
  await composer.waitFor();
  await page.waitForTimeout(1200);
  const before = (await pageText(page)).split(expected).length - 1;
  await composer.click();
  await page.keyboard.type(question, { delay: 8 });
  await page.getByRole('button', { name: 'Send message' }).last().click();
  await page.waitForFunction(({ text, count }) => {
    const found = document.body.innerText.replace(/\s+/g, ' ').split(text).length - 1;
    return found > count;
  }, { text: expected, count: before }, { timeout: 60_000 });
}
/** Defty's whole last message, so that nothing added around the answer goes unseen. */
async function checkWholeAnswer(page, what, expected) {
  const shown = (await page.locator('.message-content').last().innerText()).replace(/\s+/g, ' ').trim();
  check(what, shown === expected, shown);
}
async function openAiSettings(page) {
  await page.goto(`${base}/settings/ai`, { waitUntil: 'domcontentloaded' });
  return page.locator('div.p-4.rounded-lg').filter({ has: page.locator('p', { hasText: /^OpenAI$/ }) }).first();
}
async function submitSetupKey(page) {
  await page.getByRole('button', { name: 'OpenAI', exact: true }).click();
  await page.getByPlaceholder('sk-...').fill(MADE_UP_KEY);
  await page.getByRole('button', { name: /Save and continue/ }).click();
}

async function workspacesPart() {
  const { keyless, harbor } = fixture;

  // ---------- A: the key is checked when it is saved ----------
  const refusedOnSave = async (page, where) => {
    await page.goto(`${base}/setup-ai`, { waitUntil: 'domcontentloaded' });
    await submitSetupKey(page);
    const alert = page.getByRole('alert').filter({ hasText: REFUSED_ON_SAVE });
    await alert.waitFor();
    check(`${where}: the page says the key was not accepted`, true, await alert.innerText());
    const config = await read(page, '/api/org/ai-config');
    check(`${where}: the refused key was not saved`, config.api_keys.openai.configured === false, JSON.stringify(config.api_keys.openai));
  };
  await aiMode('real');
  for (const [name, viewport, theme] of STILLS) {
    await journey(`still-setup-${name}`, { video: false, viewport, theme }, async (page) => {
      await signIn(page, keyless.owner, keyless.password);
      await refusedOnSave(page, name);
      if (viewport === PHONE) await noSidewaysScroll(page, name);
      await shot(page, `key-not-accepted-${name}`);
    });
  }

  await journey('1-key-checked-on-save', {}, async (page) => {
    await caption(page, `${keyless.owner.name} sets up AI for a new workspace`);
    await signIn(page, keyless.owner, keyless.password);
    await caption(page, 'A made-up OpenAI key. OpenAI itself is asked about it before it is saved');
    await refusedOnSave(page, 'Desktop light');
    await caption(page, 'OpenAI said no, so the key is not saved, and the page says what to do');
    await shot(page, 'key-not-accepted-desktop-light');
    await aiMode('offline');
    await caption(page, 'Now OpenAI cannot be reached. That is not a refusal: the key is saved');
    await submitSetupKey(page);
    const status = page.getByRole('status').filter({ hasText: UNCHECKED });
    await status.waitFor();
    check('With the provider unreachable, the key is saved and the page says it was not checked', true, await status.innerText());
    check('That key is stored', (await read(page, '/api/org/ai-config')).api_keys.openai.configured === true);
    await caption(page, 'The page says it could not be checked yet');
    await shot(page, 'key-saved-unchecked-desktop-light');
    await page.getByRole('button', { name: /Continue/ }).click();
    await page.waitForURL((url) => url.pathname.includes('dashboard'));
  });

  // ---------- A: a saved key refused later ----------
  await aiMode('real');
  await journey('2-key-refused-later', {}, async (page) => {
    await caption(page, 'The saved key turns out not to work: OpenAI refuses it when Defty uses it');
    await signIn(page, keyless.owner, keyless.password);
    await askDefty(page, keyless.deftyDmId, 'Good morning, what should I look at first?', REFUSED_LATER);
    check('Defty says whose key was refused and who can fix it', true, REFUSED_LATER);
    await caption(page, 'Defty names the problem and who can fix it');
    await shot(page, 'defty-names-refused-key-desktop-light');
    const card = await openAiSettings(page);
    await card.getByText('Key refused', { exact: true }).waitFor();
    check('Settings, AI shows the badge on the OpenAI key', true, (await card.innerText()).replace(/\s+/g, ' '));
    await caption(page, 'Settings, AI shows which key was refused');
    await shot(page, 'settings-key-refused-desktop-light');
    await aiMode('accept');
    await card.getByRole('button', { name: 'Replace' }).click();
    await card.getByPlaceholder('sk-…').fill('sk-made-up-key-for-this-run-0003');
    await card.getByRole('button', { name: 'Save' }).click();
    await card.getByText('Configured', { exact: true }).waitFor();
    check('A new key clears the badge', await card.getByText('Key refused', { exact: true }).count() === 0);
    await caption(page, 'A key the provider accepts clears the mark');
    await shot(page, 'settings-key-replaced-desktop-light');
    await askDefty(page, keyless.deftyDmId, 'And now?', 'I can answer again');
    await caption(page, 'Defty answers again (the provider is a stand-in from here on)');
  });
  await aiMode('real');
  for (const [name, viewport, theme] of STILLS) {
    await journey(`still-refused-${name}`, { video: false, viewport, theme }, async (page) => {
      await signIn(page, keyless.owner, keyless.password);
      await askDefty(page, keyless.deftyDmId, 'Good morning!', REFUSED_LATER);
      await shot(page, `defty-names-refused-key-${name}`);
      const card = await openAiSettings(page);
      await card.getByText('Key refused', { exact: true }).waitFor();
      await card.scrollIntoViewIfNeeded();
      check(`${name}: the badge and its explanation show`, /refused this key the last time Defty used it/.test(await card.innerText()));
      if (viewport === PHONE) await noSidewaysScroll(page, name);
      await shot(page, `settings-key-refused-${name}`);
    });
  }

  // ---------- B: no project yet ----------
  await aiMode('accept');
  const agentAsks = async () => {
    const response = await fetch(`${api}/api/mcp/v1/tools/call`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${harbor.agent.token}` },
      body: JSON.stringify({ name: 'task_create', arguments: { caller_employee_slug: harbor.agent.slug, title: 'Order the new badges' } }),
    });
    const body = await response.json();
    return { status: response.status, isError: body.isError === true, text: String(body.content?.[0]?.text ?? JSON.stringify(body)) };
  };
  const inboxIsEmpty = async (page, where) => {
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Nothing is waiting on you.').waitFor();
    const pending = await read(page, '/api/agent/actions/pending');
    const rows = Array.isArray(pending) ? pending : pending.actions ?? pending.items ?? [];
    check(`${where}: nothing waits for approval`, rows.length === 0, JSON.stringify(pending).slice(0, 200));
  };
  await journey('3-no-project-yet', {}, async (page) => {
    await caption(page, 'A new workspace: no project yet');
    await signIn(page, harbor.owner, harbor.password);
    await page.goto(`${base}/tasks`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Create a project to start tracking work').waitFor();
    const answer = await agentAsks();
    check('The agent that proposes a task is told at once', answer.isError && answer.text === NO_PROJECT, answer.text);
    await caption(page, `${harbor.agent.name}, a connected agent, proposes a task and is told at once: "${answer.text}"`);
    await page.waitForTimeout(1500);
    await inboxIsEmpty(page, 'After the agent asked');
    await caption(page, 'Nobody is asked to approve a task that cannot be created');
    await shot(page, 'inbox-empty-desktop-light');
    await askDefty(page, harbor.deftyDmId, 'Create a task to order the new badges', NO_PROJECT);
    await checkWholeAnswer(page, 'Defty gives the same answer in chat, and nothing else', NO_PROJECT);
    await caption(page, 'Defty gives the same answer');
    await shot(page, 'defty-no-project-desktop-light');
    await inboxIsEmpty(page, 'After Defty was asked');
  });
  for (const [name, viewport, theme] of STILLS) {
    await journey(`still-no-project-${name}`, { video: false, viewport, theme }, async (page) => {
      await signIn(page, harbor.owner, harbor.password);
      await askDefty(page, harbor.deftyDmId, 'Create a task to order the new badges', NO_PROJECT);
      await checkWholeAnswer(page, `${name}: Defty gives that answer and nothing else`, NO_PROJECT);
      if (viewport === PHONE) await noSidewaysScroll(page, name);
      await shot(page, `defty-no-project-${name}`);
    });
  }

  // ---------- B: with a project ----------
  await journey('4-with-a-project', {}, async (page) => {
    await caption(page, 'The owner creates a project');
    await signIn(page, harbor.owner, harbor.password);
    await page.goto(`${base}/tasks`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Create project' }).last().click();
    await page.getByPlaceholder('e.g. Mobile App').fill('Operations');
    await page.getByPlaceholder('e.g. MOB', { exact: true }).fill('OPS');
    await page.locator('form').getByRole('button', { name: 'Create project' }).click();
    await page.getByPlaceholder('e.g. Mobile App').waitFor({ state: 'detached' });
    const answer = await agentAsks();
    check('The same request from the agent now waits for approval', answer.status === 200 && !answer.isError, answer.text);
    await caption(page, `${harbor.agent.name} asks again: the task now waits for approval`);
    await page.goto(`${base}/inbox`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Order the new badges').first().waitFor();
    await shot(page, 'inbox-task-waits-desktop-light');
    await page.getByRole('button', { name: 'Approve task' }).first().click();
    await page.waitForFunction(async ({ url }) => {
      const response = await fetch(url, { headers: { authorization: `Bearer ${localStorage.getItem('deft-access-token')}` } });
      return !(await response.text()).includes('Order the new badges');
    }, { url: `${api}/api/agent/actions/pending` }, { polling: 1000 });
    await caption(page, 'Approved: the task is created in that project');
    await page.goto(`${base}/tasks`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Order the new badges').first().waitFor();
    check('The approved task is on the project board', true);
    await shot(page, 'task-created-desktop-light');
  });
}

/** Stands in for the service that says how many seats a workspace has. Not there while the API starts. */
async function seatServiceFor() {
  const apiLog = await readFile(process.env.EVIDENCE_API_LOG, 'utf8');
  check('The first read of the seats, at start, found no answer', apiLog.includes('Seat statement not refreshed'));
  const vectors = JSON.parse(await readFile('apps/api/test/fixtures/seat-statement-v1.json', 'utf8'));
  const signingKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(vectors.keys.signing.private_key, 'base64url')]),
    format: 'der', type: 'pkcs8',
  });
  const service = { reads: 0, validSeconds: 3600 };
  const server = https.createServer({ cert: await readFile(process.env.SEAT_CERT_FILE), key: await readFile(process.env.SEAT_KEY_FILE) }, (_request, response) => {
    service.reads += 1;
    const issued = Math.floor(Date.now() / 1000) - 10;
    const payload = JSON.stringify({ cell_id: process.env.EVIDENCE_WORKSPACE_ID, seats: fixture.seats, version: 1, issued_at: issued, expires_at: issued + 10 + service.validSeconds });
    const input = `deft-seat-v1.${Buffer.from(payload, 'ascii').toString('base64url')}`;
    response.writeHead(200, { 'content-type': 'text/plain', connection: 'close' });
    response.end(`${input}.${sign(null, Buffer.from(input, 'ascii'), signingKey).toString('base64url')}`);
  });
  service.start = () => new Promise((resolve) => server.listen(4019, '127.0.0.1', resolve));
  service.stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  return service;
}
/** Open the People page and read its line about seats. */
async function seatsLine(page) {
  await page.goto(`${base}/settings/members`, { waitUntil: 'domcontentloaded' });
  await page.getByText(/seats in use/).first().waitFor();
  return page.getByText(/seats in use/).first().innerText();
}
async function seatsShow(page, where, inUse) {
  const line = `${inUse} of ${fixture.seats} paid seats in use`;
  const text = await seatsLine(page);
  check(`${where}: the page says "${line}"`, text.includes(line), text);
  check(`${where}: it does not say adding people is paused`, !/paused/i.test(await pageText(page)));
}
async function inviteByLink(page, email) {
  await page.getByRole('button', { name: 'Invite teammate' }).click();
  await page.getByPlaceholder('name@company.com').fill(email);
  await page.getByRole('button', { name: 'Generate' }).click();
  await page.getByText(`Invite link for ${email}`).waitFor();
}
async function seatStills(storageState, inUse, prefix) {
  for (const [name, viewport, theme] of STILLS) {
    await journey(`still-${prefix}-${name}`, { video: false, viewport, theme, storageState }, async (page) => {
      await seatsShow(page, name, inUse);
      await page.getByText(/seats in use/).first().scrollIntoViewIfNeeded();
      if (viewport === PHONE) await noSidewaysScroll(page, name);
      await shot(page, `${prefix}-${name}`);
    });
  }
}

async function seatsPart() {
  const seatService = await seatServiceFor();
  try {
    const storageState = await journey('5-seats-on-first-look', {}, async (page) => {
      await caption(page, `${fixture.owner.name} opens a workspace that has just started`);
      await signIn(page, fixture.owner, fixture.password, fixture.totpSecret);
      await seatService.start();
      check('Nothing has asked for the seats yet', seatService.reads === 0, String(seatService.reads));
      await caption(page, 'It does not know its number of seats yet. The People page asks at that moment');
      await seatsShow(page, 'First look', fixture.seatsInUse);
      check('The seats were asked for once, by this look', seatService.reads === 1, String(seatService.reads));
      await caption(page, `The first look already shows it: ${fixture.seatsInUse} of ${fixture.seats} seats in use`);
      await shot(page, 'people-seats-desktop-light');
      await caption(page, 'Adding people works straight away');
      await inviteByLink(page, 'ines@example.test');
      check('An invite is created', true);
      await shot(page, 'people-invite-desktop-light');
      return page.context().storageState();
    });
    // The open invite from the video holds a seat.
    await seatStills(storageState, fixture.seatsInUse + 1, 'people-seats');
  } finally {
    await seatService.stop();
  }
}

async function resumedPart() {
  const seatService = await seatServiceFor();
  // This answer lasts only a few seconds, so that the limit expires again during the video.
  seatService.validSeconds = 14;
  try {
    const storageState = await journey('6-seats-after-a-long-stop', {}, async (page) => {
      await caption(page, `${fixture.owner.name} opens a workspace that was stopped for ten days`);
      await signIn(page, fixture.owner, fixture.password, fixture.totpSecret);
      await caption(page, 'The seat limit it kept has expired. The People page asks for a new one');
      await seatService.start();
      check('Nothing has asked for the seats yet', seatService.reads === 0, String(seatService.reads));
      await seatsShow(page, 'First look', fixture.seatsInUse);
      const answeredAt = Date.now();
      check('The seats were asked for once, by this look', seatService.reads === 1, String(seatService.reads));
      await shot(page, 'resumed-people-desktop-light');
      await seatService.stop();
      await caption(page, 'Next: the limit expires again, and no new one can be had for a moment');
      await page.waitForTimeout(Math.max(0, answeredAt + 17_000 - Date.now()));
      const paused = await seatsLine(page);
      const lookedAt = Date.now();
      check('With no answer, the page says adding people is paused, and why',
        paused.includes('Adding people is paused because the seat limit has expired and could not be renewed'), paused);
      await shot(page, 'resumed-no-answer-desktop-light');
      seatService.validSeconds = 3600;
      await seatService.start();
      const readsBefore = seatService.reads;
      await inviteByLink(page, 'omar@example.test');
      const seconds = (Date.now() - lookedAt) / 1000;
      check('An invite sent right after that look is created', true);
      check('It was sent within ten seconds of the look', seconds < 10, `${seconds} s`);
      check('The invite asked for the seats itself, once', seatService.reads === readsBefore + 1, String(seatService.reads - readsBefore));
      await caption(page, 'An invite sent right after asks again by itself, and is created');
      await shot(page, 'resumed-invite-desktop-light');
      await seatsShow(page, 'After the invite', fixture.seatsInUse + 1);
      await caption(page, `${fixture.seatsInUse + 1} of ${fixture.seats} seats in use: the invite holds one`);
      return page.context().storageState();
    });
    await seatStills(storageState, fixture.seatsInUse + 1, 'resumed-people');
  } finally {
    await seatService.stop();
  }
}

let failed = null;
try {
  if (part === 'workspaces') await workspacesPart();
  else if (part === 'seats') await seatsPart();
  else if (part === 'resumed') await resumedPart();
  else throw new Error('Say which part to run: workspaces, seats or resumed');
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, `summary-${part}.json`), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Evidence (${part}) passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
