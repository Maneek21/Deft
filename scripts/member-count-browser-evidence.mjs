// Browser evidence for #780: the channel header's member count shows no
// number while the channel's member list loads (never 0), and never the
// previous channel's count after a switch. On a phone the "More channel
// actions" menu reads "Members" until the count arrives, then "Members (N)".
// Runs on GitHub Actions only, against a made-up workspace
// (apps/api/test/fixtures/seed-member-count-evidence.ts): #ops has 5 members,
// #design 2.
//
// To make the loading moment visible, the browser's GET
// /api/spaces/<id>/members is held back until the script releases it (after
// its check and screenshot; at most HOLD_LIMIT_MS). The request then goes on
// to the real API, which gives the real answer: nothing is faked.
//
// One continuous captioned video (desktop, light) plus an unrecorded phone
// journey. Every screenshot is taken only after what it shows has been
// checked; the database is checked too. summary.json lists each check; the
// process exits non-zero if one fails.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';

const pg = createRequire(new URL('../apps/api/package.json', import.meta.url))('pg');
const fixturePath = process.env.DEFT_MEMBER_COUNT_FIXTURE_PATH;
const output = process.env.DEFT_MEMBER_COUNT_EVIDENCE_DIR;
if (!fixturePath || !output || !process.env.DATABASE_URL) throw new Error('Fixture, evidence and database settings are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const { owen } = fixture.people;
const { ops, design } = fixture.spaces;
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const DESKTOP = { width: 1440, height: 960 };
const PHONE = { width: 390, height: 844 };
const DESKTOP_VIDEO = { width: 1080, height: 720 };
const SLOW_MO_MS = 150;
const HOLD_MS = 2500;
const CAPTION_READ_MS = 2600;
const HOLD_LIMIT_MS = 30_000;
const VIDEO_MIN_SECONDS = 30;
const VIDEO_MAX_SECONDS = 60;
const MEMBERS_PATH = /^\/api\/spaces\/[^/]+\/members$/;
await mkdir(path.join(output, 'videos'), { recursive: true });

const checks = [];
const screenshots = [];
const errors = [];
const videos = [];
const holds = [];
let pillSequence = null;
const check = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail: String(detail).slice(0, 600) }) });
  console.log(pass ? 'PASS' : 'FAIL', name, detail === undefined ? '' : `(${String(detail).slice(0, 200)})`);
  if (!pass) throw new Error(`Check failed: ${name}${detail === undefined ? '' : ` (${detail})`}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shown = (text) => (text === '' ? '(blank)' : text);

// ---------- Captions and screenshots ----------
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
  await page.screenshot({ path: path.join(output, `${String(screenshots.length + 1).padStart(2, '0')}-${name}.png`), fullPage: true });
  await page.evaluate(() => { window.__evidenceCaptionHidden = false; window.__paintEvidenceCaption?.(); }).catch(() => undefined);
  screenshots.push(name);
};
const pageText = (page) => page.evaluate(() => {
  const copy = document.body.cloneNode(true);
  copy.querySelectorAll('#evidence-caption, script, style, noscript, template').forEach((node) => node.remove());
  return copy.innerText.replace(/\s+/g, ' ');
});

async function signIn(page, who) {
  await page.evaluate(() => { try { localStorage.removeItem('deft-access-token'); localStorage.removeItem('deft-refresh-token'); } catch { /* none yet */ } }).catch(() => undefined);
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(who.email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST' && new URL(candidate.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  if (!response.ok()) throw new Error(`Sign-in failed with ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}

// ---------- Holding a channel's member read ----------
// One gate per channel: while it is shut, every GET of that channel's members
// waits; release() lets them all go on to the real API.
const gates = new Map();
function holdMembers(space) {
  let markArrived;
  let open;
  const gate = { space: space.name, requests: 0, armedAt: Date.now(), arrivedAt: null, releasedAt: null, opened: false };
  gate.arrived = new Promise((resolve) => { markArrived = resolve; });
  gate.opening = new Promise((resolve) => { open = resolve; });
  gate.markArrived = () => { if (!gate.arrivedAt) gate.arrivedAt = Date.now(); markArrived(); };
  gate.release = () => {
    if (gate.opened) return;
    gate.opened = true;
    gate.releasedAt = Date.now();
    open();
    holds.push({ space: gate.space, requests: gate.requests, heldMs: gate.arrivedAt ? gate.releasedAt - gate.arrivedAt : null });
  };
  gates.set(space.id, gate);
  return gate;
}
async function membersRoute(route) {
  const request = route.request();
  if (request.method() !== 'GET') return route.fallback();
  const spaceId = decodeURIComponent(new URL(request.url()).pathname.split('/')[3] ?? '');
  const gate = gates.get(spaceId);
  if (gate && !gate.opened) {
    gate.requests += 1;
    gate.markArrived();
    await Promise.race([gate.opening, sleep(HOLD_LIMIT_MS)]);
  }
  await route.continue().catch(() => undefined);
}
async function readStarted(gate) {
  const started = await Promise.race([gate.arrived.then(() => true), sleep(60_000).then(() => false)]);
  check(`The browser asks for #${gate.space}'s members (held back)`, started, `${gate.requests} request(s)`);
}
const membersAnswer = (page, space) => page.waitForResponse((candidate) => candidate.request().method() === 'GET'
  && new URL(candidate.url()).pathname === `/api/spaces/${space.id}/members`, { timeout: 60_000 });

// ---------- The header's member count ----------
const pill = (page) => page.locator('button[title="View members"]').filter({ visible: true }).first();
const pillText = (page) => pill(page).evaluate((element) => (element.textContent ?? '').trim());
async function settle(read, expected, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    last = await read().catch(() => undefined);
    if (last === expected) return last;
    await sleep(200);
  }
  return last;
}

const browser = await chromium.launch({ headless: true, slowMo: SLOW_MO_MS });

async function journey(name, { video = true, viewport = DESKTOP, contextOptions = {} } = {}, run) {
  const context = await browser.newContext({
    viewport, locale: 'en-US', ...contextOptions,
    ...(video ? { recordVideo: { dir: path.join(output, 'videos', 'raw'), size: DESKTOP_VIDEO } } : {}),
  });
  context.setDefaultTimeout(60_000);
  context.setDefaultNavigationTimeout(120_000);
  await context.route((url) => MEMBERS_PATH.test(url.pathname), membersRoute);
  await context.addInitScript(() => { try { localStorage.setItem('deft-theme', 'light'); } catch { /* storage not ready */ } });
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
        bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 16px;'
          + 'background:rgba(15,23,42,.94);color:#fff;font:600 15px/1.35 system-ui,sans-serif;pointer-events:none;';
        document.body.appendChild(bar);
      }
      if (bar.textContent !== text) bar.textContent = text;
      bar.style.display = text && !window.__evidenceCaptionHidden ? 'block' : 'none';
    };
    setInterval(window.__paintEvidenceCaption, 500);
  });
  // Every text the header's member count shows, in order, from the moment the
  // page loads: a MutationObserver sees each change React makes to it.
  await context.addInitScript(() => {
    window.__memberPillSeen = [];
    const read = () => {
      const button = document.querySelector('button[title="View members"]');
      if (!button) return;
      const text = (button.textContent ?? '').trim();
      const seen = window.__memberPillSeen;
      if (seen.length === 0 || seen[seen.length - 1] !== text) seen.push(text);
    };
    new MutationObserver(read).observe(document, { subtree: true, childList: true, characterData: true });
  });
  const page = await context.newPage();
  page.on('domcontentloaded', () => {
    const text = captionText.get(page);
    if (text !== undefined) void applyCaption(page, text);
  });
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${name}: ${response.status()} ${response.url().split('?')[0]}`); });
  const startedAt = Date.now();
  try {
    await run(page);
    if (video) {
      const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      videos.push({ file: `videos/${name}.webm`, seconds });
      check(`Video "${name}" runs ${VIDEO_MIN_SECONDS} to ${VIDEO_MAX_SECONDS} seconds of real steps`, seconds >= VIDEO_MIN_SECONDS && seconds <= VIDEO_MAX_SECONDS, `${seconds} s`);
    }
  } catch (error) {
    await page.screenshot({ path: path.join(output, `failure-${name}.png`), fullPage: true }).catch(() => undefined);
    console.log('URL', page.url());
    console.log((await pageText(page).catch(() => '')).slice(-3000));
    throw error;
  } finally {
    for (const gate of gates.values()) gate.release();
    gates.clear();
    const recording = page.video();
    await context.close();
    if (recording) await recording.saveAs(path.join(output, 'videos', `${name}.webm`)).catch(() => undefined);
  }
}

async function query(text, values) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
const membersInDatabase = async (space) => Number((await query(
  'SELECT count(*)::int AS n FROM space_members sm JOIN spaces s ON s.id = sm.space_id WHERE s.org_id = $1 AND sm.space_id = $2',
  [fixture.orgId, space.id],
))[0].n);

const chatHref = (space) => `${base}/chat?space=${encodeURIComponent(space.id)}`;
let failed = null;
try {
  check(`The database: #${ops.name} has ${ops.members} members`, await membersInDatabase(ops) === ops.members, await membersInDatabase(ops));
  check(`The database: #${design.name} has ${design.members} members`, await membersInDatabase(design) === design.members, await membersInDatabase(design));

  // The dev server compiles each page on its first visit; visit them once, unrecorded.
  await journey('warm-up', { video: false }, async (page) => {
    await signIn(page, owen);
    for (const url of [chatHref(ops), chatHref(design)]) {
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
    }
  });

  await journey('member-count', {}, async (page) => {
    // a. #ops, its member list held back.
    await caption(page, `${owen.name} opens #${ops.name}. We hold its member list back for a moment to see the header while it loads.`);
    await signIn(page, owen);
    const opsGate = holdMembers(ops);
    await page.goto(chatHref(ops), { waitUntil: 'domcontentloaded' });
    await readStarted(opsGate);
    await pill(page).waitFor();
    check(`While #${ops.name}'s list loads, the member count is blank (no "0")`, await pillText(page) === '', shown(await pillText(page)));
    await caption(page, `While the list loads, the members button shows no number. Before this fix it showed 0.`);
    check(`#${ops.name}: still blank, its read still held, after the caption`, await pillText(page) === '' && !opsGate.opened, shown(await pillText(page)));
    await shot(page, 'ops-loading-blank');

    const opsAnswer = membersAnswer(page, ops);
    opsGate.release();
    check(`The real API answers #${ops.name}'s members (200)`, (await opsAnswer).status() === 200, (await opsAnswer).status());
    const opsCount = await settle(() => pillText(page), String(ops.members));
    check(`#${ops.name}'s member count shows ${ops.members}`, opsCount === String(ops.members), shown(opsCount));
    await caption(page, `The list arrives: #${ops.name} has ${ops.members} members.`);
    await shot(page, 'ops-loaded-5');

    // b. Switch to #design, its member list held back.
    await caption(page, `Now ${owen.name.split(' ')[0]} switches to #${design.name}, which has ${design.members} members. Its list is held back too.`);
    const designGate = holdMembers(design);
    const designLink = page.locator(`a[href="/chat?space=${design.id}"]`).filter({ visible: true }).first();
    await designLink.waitFor();
    await designLink.click();
    await page.waitForURL((url) => url.searchParams.get('space') === design.id);
    await readStarted(designGate);
    check(`While #${design.name}'s list loads, the count is blank (not #${ops.name}'s ${ops.members}, not 0)`, await pillText(page) === '', shown(await pillText(page)));
    await caption(page, `While #${design.name} loads, the button shows no number, not the ${ops.members} from #${ops.name}.`);
    check(`#${design.name}: still blank, its read still held, after the caption`, await pillText(page) === '' && !designGate.opened, shown(await pillText(page)));
    await shot(page, 'design-loading-blank');

    const designAnswer = membersAnswer(page, design);
    designGate.release();
    check(`The real API answers #${design.name}'s members (200)`, (await designAnswer).status() === 200, (await designAnswer).status());
    const designCount = await settle(() => pillText(page), String(design.members));
    check(`#${design.name}'s member count shows ${design.members}`, designCount === String(design.members), shown(designCount));
    await caption(page, `The list arrives: #${design.name} has ${design.members} members.`);
    await shot(page, 'design-loaded-2');

    // Everything the count showed since #ops opened.
    pillSequence = await page.evaluate(() => window.__memberPillSeen.slice());
    const readable = pillSequence.map(shown);
    const allowed = new Set(['', String(ops.members), String(design.members)]);
    check('The count only ever showed blank or a channel\'s own count', pillSequence.every((text) => allowed.has(text)), JSON.stringify(readable));
    const afterSwitch = pillSequence.slice(pillSequence.indexOf(String(ops.members)) + 1);
    check(`After the switch to #${design.name} it never showed ${ops.members} or 0`,
      pillSequence.includes(String(ops.members)) && !afterSwitch.includes(String(ops.members)) && !pillSequence.includes('0'), JSON.stringify(readable));
    check('In order, the count showed: blank, 5, blank, 2',
      JSON.stringify(pillSequence) === JSON.stringify(['', String(ops.members), '', String(design.members)]), JSON.stringify(readable));
    await caption(page, `In order, the button showed: blank, ${ops.members}, blank, ${design.members}. Never 0, never the other channel's count.`);
    await page.waitForTimeout(1500);
  });

  // The "More channel actions" menu at phone width (unrecorded).
  await journey('phone', { video: false, viewport: PHONE, contextOptions: { isMobile: true, hasTouch: true } }, async (page) => {
    await signIn(page, owen);
    const opsGate = holdMembers(ops);
    await page.goto(chatHref(ops), { waitUntil: 'domcontentloaded' });
    await readStarted(opsGate);
    const more = page.getByRole('button', { name: 'More channel actions' });
    await more.waitFor();
    await more.click();
    const members = page.getByRole('menuitem', { name: /^Members/ });
    await members.waitFor();
    const itemText = () => members.evaluate((element) => (element.textContent ?? '').trim());
    check('Phone, list still loading: the menu item reads exactly "Members"', await itemText() === 'Members', await itemText());
    check('Phone: the page does not scroll sideways', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await shot(page, 'phone-menu-loading');
    check('Phone: still "Members" (the read is still held) after the screenshot wait', await itemText() === 'Members' && !opsGate.opened, await itemText());

    const opsAnswer = membersAnswer(page, ops);
    opsGate.release();
    check(`Phone: the real API answers #${ops.name}'s members (200)`, (await opsAnswer).status() === 200, (await opsAnswer).status());
    const loaded = await settle(itemText, `Members (${ops.members})`);
    check(`Phone, list loaded: the menu item reads "Members (${ops.members})"`, loaded === `Members (${ops.members})`, loaded);
    await shot(page, 'phone-menu-loaded');
  });
  check('Every held read waited for the script, then went to the real API',
    holds.length === 3 && holds.every((hold) => hold.requests >= 1 && hold.heldMs !== null && hold.heldMs >= HOLD_MS), JSON.stringify(holds));
  check('No page error and no 5xx response', errors.length === 0, errors.join(' | '));
} catch (error) {
  failed = error;
} finally {
  await browser.close();
  await writeFile(path.join(output, 'summary.json'), JSON.stringify({
    passed: failed === null && checks.every((entry) => entry.pass),
    pr: 780,
    failure: failed ? String(failed.message ?? failed) : null,
    total: checks.length, screenshots, videos,
    pillSequence: pillSequence === null ? null : pillSequence.map(shown),
    holds, errors, checks,
  }, null, 2));
}
if (failed) {
  console.error(failed);
  process.exit(1);
}
console.log(`Member-count evidence passed: ${checks.length} checks, ${screenshots.length} screenshots, ${videos.length} videos.`);
