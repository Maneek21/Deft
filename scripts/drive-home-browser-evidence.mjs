// Browser evidence for Drive Home (#710), run on GitHub Actions only
// (.github/workflows/drive-home-evidence.yml). Made-up people from
// apps/api/test/fixtures/seed-drive-home-evidence.ts; their documents and files
// are made here through the API.
//
// DEFT_HOME_EVIDENCE_PHASE=on (the API with DEFT_DRIVE_FILES_ENABLED=true):
//   one continuous desktop video (Recent with documents and files, newest
//   first, the type filter, starring from Recent, the Favourites strip, a
//   favourite opening its file, /drive/favorites, stars in the drive listing,
//   unstarring), dark mode, one continuous phone video (each Recent row takes
//   its own tap, a star tap stars without opening, a name tap opens), and what
//   Riley (member, one document shared), Gale (guest) and Ola (another
//   workspace) can and can't see or star.
//   Videos run with slowMo, a caption bar per step (hidden in screenshots) and
//   a hold on each step's final state; each must run 30 s or more, under 10 MB.
// DEFT_HOME_EVIDENCE_PHASE=off (the same API restarted with files switched off):
//   Drive Home and /drive/favorites show documents only, no type filter, and
//   the page asks for nothing under /api/drive-files but /capabilities.
// Every check goes to summary.json; the process exits 1 if any check failed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const fixturePath = process.env.DEFT_HOME_EVIDENCE_FIXTURE;
const output = process.env.DEFT_HOME_EVIDENCE_DIR;
const phase = process.env.DEFT_HOME_EVIDENCE_PHASE ?? 'on';
if (!fixturePath || !output) throw new Error('DEFT_HOME_EVIDENCE_FIXTURE and DEFT_HOME_EVIDENCE_DIR are required');
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const base = process.env.DEFT_WEB_URL ?? 'http://localhost:4010';
const apiBase = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4011';
const videoDir = path.join(output, 'videos');
await mkdir(videoDir, { recursive: true });
const summaryPath = path.join(output, 'summary.json');
// The run's state (ids and the signed-in session) stays out of the uploaded artifact.
const statePath = process.env.DEFT_HOME_EVIDENCE_STATE ?? path.join(os.tmpdir(), 'drive-home-evidence-state.json');
const summary = phase === 'on' ? { checks: [] } : JSON.parse(await readFile(summaryPath, 'utf8'));
const state = phase === 'on' ? {} : JSON.parse(await readFile(statePath, 'utf8'));
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 30;
const HOLD_MS = 1500;
const CAPTION_ID = 'deft-evidence-caption';

// ---------- what Jordan makes (made up), oldest first ----------
const BUDGET = 'Quarter,Item,Amount\nQ1,Venue deposit,4200\nQ1,Printing,850\nQ2,Catering,6100\n';
const NOTES = 'Kickoff notes for the spring launch\n- Venue: Quarry Yard\n- Owner: Jordan Vale\n';
/** A 1×1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const ITEMS = [
  { kind: 'document', title: 'Press kit notes' },
  { kind: 'file', title: 'launch-budget.csv', type: 'text/csv', body: Buffer.from(BUDGET) },
  { kind: 'document', title: 'Venue brief' },
  { kind: 'file', title: 'studio-mark.png', type: 'image/png', body: PNG },
  { kind: 'document', title: 'Launch timeline' },
  { kind: 'file', title: 'kickoff-notes.txt', type: 'text/plain', body: Buffer.from(NOTES) },
];
/** Recent: newest edit first. */
const RECENT_ORDER = ITEMS.map((item) => item.title).reverse();
const DOCUMENT_TITLES = ITEMS.filter((item) => item.kind === 'document').map((item) => item.title);
const FILE_NAMES = ITEMS.filter((item) => item.kind === 'file').map((item) => item.title);

// ---------- checks and screenshots ----------
let failed = 0;
const record = (name, pass, detail) => {
  summary.checks.push({ phase, name, pass, ...(detail ? { detail } : {}) });
  if (!pass) failed += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} [${phase}] ${name}${detail ? ` — ${detail}` : ''}`);
};
/** Runs one asserted step; a failure is recorded (with a screenshot) and the journey stops. */
async function check(page, name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : undefined);
  } catch (error) {
    record(name, false, String(error?.message ?? error).split('\n')[0].slice(0, 700));
    if (page) await page.screenshot({ path: path.join(output, `failure-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.png`), fullPage: true }).catch(() => {});
    throw error;
  }
}
/** A screenshot without the caption bar: the bar is hidden in the top page only, by the page itself. */
async function shot(page, name) {
  await page.evaluate((id) => { const bar = document.getElementById(id); if (bar) bar.style.visibility = 'hidden'; }, CAPTION_ID).catch(() => {});
  try {
    await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, caret: 'initial' });
  } finally {
    await page.evaluate((id) => { const bar = document.getElementById(id); if (bar) bar.style.visibility = ''; }, CAPTION_ID).catch(() => {});
  }
}
const caption = (page, text) => page.evaluate(([id, value]) => {
  try { sessionStorage.setItem(id, value); } catch {}
  window.__deftEvidenceCaption?.();
}, [CAPTION_ID, text]);
const hold = (page, ms = HOLD_MS) => page.waitForTimeout(ms);
function videoSeconds(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return out.split('\n').map(Number).filter(Number.isFinite).reduce((max, t) => Math.max(max, t), 0);
}
const errors = [];
const cancelled = [];
/** Every /api/drive-files request a page made in this phase, by who. */
const fileRequests = [];
const watch = (page, who) => {
  page.on('pageerror', (error) => errors.push(`${who}: ${error.message}`));
  page.on('response', (response) => { if (response.status() >= 500) errors.push(`${who}: ${response.status()} ${response.url().split('?')[0]}`); });
  page.on('request', (request) => {
    const address = new URL(request.url());
    if (address.pathname.startsWith('/api/drive-files')) fileRequests.push({ who, method: request.method(), path: address.pathname });
  });
  page.on('requestfailed', (request) => {
    const address = new URL(request.url());
    if (!address.pathname.startsWith('/api/')) return;
    const route = address.pathname.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id');
    cancelled.push(`${who}: ${request.method()} ${route} (${request.failure()?.errorText ?? 'failed'})`);
  });
};
/** Every 5xx the API itself logged in this phase. */
async function serverErrors() {
  const file = path.join(output, `api-${phase}.log`);
  let text;
  try { text = await readFile(file, 'utf8'); } catch (error) { return [`${path.basename(file)} could not be read (${error?.code ?? 'error'})`]; }
  const found = [];
  text.split('\n').forEach((line, index) => {
    const answer = /-->\s+([A-Z]+)\s+(\S+)\s+(5\d\d)\b/.exec(line);
    if (answer) found.push(`${path.basename(file)}:${index + 1} ${answer[1]} ${answer[3]}`);
  });
  return found;
}

// ---------- the API, for setup and for what each person may do ----------
async function apiLogin(email) {
  const res = await fetch(`${apiBase}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: fixture.password }),
  });
  const body = await res.json().catch(() => null);
  assert(res.ok && body?.accessToken, `API sign-in for ${email.split('@')[0]} answered ${res.status}`);
  return body.accessToken;
}
async function apiCall(token, method, route, { json, raw, headers = {} } = {}) {
  const res = await fetch(`${apiBase}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json !== undefined ? JSON.stringify(json) : raw,
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body };
}

// ---------- browsers ----------
const browser = await chromium.launch({ headless: true, slowMo: 300 });
const contexts = [];
async function newContext({ theme = 'light', phone = false, video = null, storageState } = {}) {
  const viewport = phone ? { width: 390, height: 844 } : { width: 1440, height: 960 };
  const context = await browser.newContext({
    viewport, ...(phone ? { isMobile: true, hasTouch: true } : {}), ...(storageState ? { storageState } : {}),
    ...(video ? { recordVideo: { dir: videoDir, size: viewport } } : {}),
  });
  await context.addInitScript((value) => { try { localStorage.setItem('deft-theme', value); } catch {} }, theme);
  if (video) {
    await context.addInitScript((id) => {
      const draw = () => {
        let text = null;
        try { text = sessionStorage.getItem(id); } catch {}
        if (!text || !document.documentElement) return;
        let bar = document.getElementById(id);
        if (!bar) {
          bar = document.createElement('div');
          bar.id = id;
          bar.setAttribute('aria-hidden', 'true');
          Object.assign(bar.style, {
            position: 'fixed', left: '0', right: '0', bottom: '0', zIndex: '2147483647', padding: '10px 16px',
            background: 'rgba(17, 17, 27, 0.9)', color: '#ffffff', font: '600 18px/1.35 system-ui, sans-serif',
            textAlign: 'center', pointerEvents: 'none',
          });
          document.documentElement.appendChild(bar);
        }
        if (bar.textContent !== text) bar.textContent = text;
      };
      window.__deftEvidenceCaption = draw;
      const start = () => { draw(); setInterval(draw, 250); };
      if (document.readyState === 'complete') start(); else window.addEventListener('load', start, { once: true });
    }, CAPTION_ID);
  }
  contexts.push({ context, video });
  return context;
}
async function finish(context, page) {
  const entry = contexts.find((c) => c.context === context);
  const video = page?.video();
  await context.close();
  if (entry?.video && video) {
    const target = path.join(output, `${entry.video}.webm`);
    await video.saveAs(target);
    await video.delete().catch(() => {});
    const size = (await stat(target)).size;
    record(`video ${entry.video}.webm is under 10 MB`, size < MAX_VIDEO_BYTES, `${(size / 1024 / 1024).toFixed(2)} MB`);
    let seconds = 0;
    let detail;
    try { seconds = videoSeconds(target); detail = `${seconds.toFixed(1)} s`; } catch (error) { detail = `ffprobe failed: ${String(error?.message ?? error).split('\n')[0]}`; }
    record(`video ${entry.video}.webm runs ${MIN_VIDEO_SECONDS} s or more`, seconds >= MIN_VIDEO_SECONDS, detail);
  }
}
async function signIn(page, email) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-deft-browser-features'));
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(fixture.password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/auth/login'),
    page.getByRole('button', { name: /Sign [Ii]n/ }).click(),
  ]);
  assert(response.ok(), `sign-in answered ${response.status()}`);
  await page.waitForURL((url) => !url.pathname.includes('login'));
}
/** Opens Drive Home and waits for Recent (a table, or its empty line) and Favourites to settle. */
async function openHome(page) {
  await page.goto(`${base}/drive`, { waitUntil: 'domcontentloaded' });
  const recent = page.getByRole('region', { name: 'Recent' });
  await recent.waitFor({ timeout: 30_000 });
  await page.waitForFunction(() => {
    const section = document.querySelector('section[aria-label="Recent"]');
    const favourites = document.querySelector('section[aria-label="Favourites"]');
    return section && !section.querySelector('[aria-busy="true"]') && favourites && !favourites.querySelector('[aria-busy="true"]');
  }, null, { timeout: 30_000 });
}
const recentNames = (page) => page.locator('table[aria-label="Recent"] [data-home-open]').allInnerTexts();
const favouriteNames = (page) => page.locator('section[aria-label="Favourites"] [data-favorite-card] span[title]').evaluateAll((els) => els.map((el) => el.getAttribute('title')));
const starIn = (scope, name) => scope.getByRole('button', { name: `Favourite ${name}`, exact: true });
async function pressed(locator) { return (await locator.getAttribute('aria-pressed')) === 'true'; }
async function waitPressed(locator, value) {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    if ((await pressed(locator)) === value && (await locator.getAttribute('aria-busy')) !== 'true') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`the star did not become ${value ? 'on' : 'off'}`);
}
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

let exitCode = 0;
try {
  if (phase === 'on') {
    // ---- 0. Setup: Jordan's documents and files in Launch plans, one share with Riley ----
    const jordanToken = await apiLogin(fixture.people.jordan.email);
    state.ids = {};
    for (const item of ITEMS) {
      if (item.kind === 'document') {
        const made = await apiCall(jordanToken, 'POST', '/api/documents', { json: { drive_id: fixture.launchDriveId, title: item.title } });
        assert.equal(made.status, 201, `create ${item.title}: ${made.status}`);
        state.ids[item.title] = made.body.document.id;
        if (item.title === 'Venue brief') {
          // Shared straight away, so a share that touches its edit time keeps it in its place in Recent.
          const share = await apiCall(jordanToken, 'POST', `/api/documents/${made.body.document.id}/shares`, {
            json: { principal_type: 'user', principal_id: fixture.people.riley.id, role: 'view' },
          });
          assert.equal(share.status, 201, `share Venue brief with Riley: ${share.status}`);
        }
      } else {
        const made = await apiCall(jordanToken, 'POST', `/api/drive-files?drive_id=${encodeURIComponent(fixture.launchDriveId)}`, {
          raw: item.body, headers: { 'Content-Type': item.type, 'X-Deft-File-Name': encodeURIComponent(item.title) },
        });
        assert.equal(made.status, 201, `upload ${item.title}: ${made.status}`);
        state.ids[item.title] = made.body.file.id;
      }
      // Distinct edit times, so Recent's order is plain.
      await new Promise((resolve) => setTimeout(resolve, 1100));
    }
    record('setup: 3 documents and 3 files in Launch plans, Venue brief shared with Riley', true);

    // ---- 1. Desktop: Recent, the filter, stars, Favourites, a favourite opening, the listing ----
    const desktop = await newContext({ video: 'desktop-home' });
    const page = await desktop.newPage();
    watch(page, 'jordan');
    await check(page, 'Jordan signs in and Drive Home lists Recent: documents and files, newest edit first, with where each is', async () => {
      await caption(page, 'Jordan signs in and opens Drives');
      await signIn(page, fixture.people.jordan.email);
      await openHome(page);
      await caption(page, 'Recent: documents and files, newest edit first');
      assert.deepEqual(await recentNames(page), RECENT_ORDER);
      const locations = await page.locator('table[aria-label="Recent"] tbody tr td:nth-child(2)').allInnerTexts();
      assert.ok(locations.length === 6 && locations.every((text) => text.includes('Launch plans')), `locations: ${locations.join(' | ')}`);
      await page.getByText('Star a document or file and it shows up here.').waitFor();
      await hold(page);
      await shot(page, '01-home-recent');
    });
    await check(page, 'the type filter shows only files, then only documents, then all', async () => {
      await caption(page, 'Filter Recent by type: Files, then Documents');
      await page.getByRole('button', { name: 'Type: All types' }).click();
      await page.getByRole('menuitemradio', { name: 'Files' }).click();
      await page.getByRole('button', { name: 'Type: Files' }).waitFor();
      assert.deepEqual(await recentNames(page), RECENT_ORDER.filter((name) => FILE_NAMES.includes(name)));
      await hold(page);
      await shot(page, '02-recent-files-only');
      await page.getByRole('button', { name: 'Type: Files' }).click();
      await page.getByRole('menuitemradio', { name: 'Documents' }).click();
      await page.getByRole('button', { name: 'Type: Documents' }).waitFor();
      assert.deepEqual(await recentNames(page), RECENT_ORDER.filter((name) => DOCUMENT_TITLES.includes(name)));
      await hold(page);
      await page.getByRole('button', { name: 'Type: Documents' }).click();
      await page.getByRole('menuitemradio', { name: 'All types' }).click();
      await page.getByRole('button', { name: 'Type: All types' }).waitFor();
      assert.deepEqual(await recentNames(page), RECENT_ORDER);
    });
    await check(page, 'starring a file and a document from Recent puts both in Favourites, newest star first', async () => {
      await caption(page, 'Star studio-mark.png, then Launch timeline');
      const recent = page.getByRole('table', { name: 'Recent' });
      await starIn(recent, 'studio-mark.png').click();
      await waitPressed(starIn(recent, 'studio-mark.png'), true);
      await starIn(recent, 'Launch timeline').click();
      await waitPressed(starIn(recent, 'Launch timeline'), true);
      await page.locator('section[aria-label="Favourites"] [data-favorite-card]').nth(1).waitFor();
      assert.deepEqual(await favouriteNames(page), ['Launch timeline', 'studio-mark.png']);
      await hold(page);
      await shot(page, '03-favourites-strip');
    });
    await check(page, 'a favourite file opens its file page', async () => {
      await caption(page, 'Open the starred file from Favourites');
      await page.locator('section[aria-label="Favourites"] [data-favorite-card="file"]').click();
      await page.waitForURL((url) => url.pathname === `/f/${state.ids['studio-mark.png']}`);
      await page.getByRole('heading', { level: 1, name: 'studio-mark.png' }).waitFor({ timeout: 30_000 });
      await hold(page);
      await shot(page, '04-favourite-opens-file');
    });
    await check(page, '/drive/favorites lists both stars', async () => {
      await caption(page, 'All favourites: /drive/favorites');
      await page.goto(`${base}/drive/favorites`, { waitUntil: 'domcontentloaded' });
      const table = page.getByRole('table', { name: 'Favourites' });
      await table.waitFor({ timeout: 30_000 });
      const names = await table.locator('[data-home-open]').allInnerTexts();
      assert.deepEqual([...names].sort(), ['Launch timeline', 'studio-mark.png']);
      await hold(page);
      await shot(page, '05-favorites-page');
    });
    await check(page, 'the drive listing marks starred rows, and its row menu stars a file', async () => {
      await caption(page, 'Stars in the drive listing; star kickoff-notes.txt from its menu');
      await page.goto(`${base}/drive/${fixture.launchDriveId}`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { level: 1, name: 'Launch plans' }).waitFor({ timeout: 30_000 });
      // The starred mark sits right after its row's link.
      const markOf = (name) => page.locator(`a.deft-row-link[title="${name}"] ~ [data-starred]`);
      await page.locator('a.deft-row-link[title="kickoff-notes.txt"]').waitFor({ timeout: 30_000 });
      await markOf('studio-mark.png').waitFor({ timeout: 30_000 });
      await markOf('Launch timeline').waitFor();
      assert.equal(await markOf('kickoff-notes.txt').count(), 0);
      await page.getByRole('button', { name: 'Actions for kickoff-notes.txt' }).click();
      await page.getByRole('menuitem', { name: 'Add to Favourites' }).click();
      await markOf('kickoff-notes.txt').waitFor({ timeout: 15_000 });
      await hold(page);
      await shot(page, '06-listing-stars');
    });
    await check(page, 'unstarring from the Favourites strip takes the card away', async () => {
      await caption(page, 'Unstar studio-mark.png from Favourites');
      await openHome(page);
      const strip = page.getByRole('region', { name: 'Favourites' });
      await starIn(strip, 'studio-mark.png').click();
      const end = Date.now() + 15_000;
      while ((await favouriteNames(page)).includes('studio-mark.png') && Date.now() < end) await page.waitForTimeout(100);
      assert.deepEqual(await favouriteNames(page), ['kickoff-notes.txt', 'Launch timeline']);
      assert.equal(await pressed(starIn(page.getByRole('table', { name: 'Recent' }), 'studio-mark.png')), false, 'Recent shows it unstarred');
      await hold(page, 2500);
    });
    state.storage = await desktop.storageState();
    await finish(desktop, page);

    // ---- 2. Dark mode ----
    const dark = await newContext({ theme: 'dark', storageState: state.storage });
    const dpage = await dark.newPage();
    watch(dpage, 'jordan-dark');
    await check(dpage, 'dark mode: Drive Home', async () => {
      await openHome(dpage);
      assert.deepEqual(await recentNames(dpage), RECENT_ORDER);
      await shot(dpage, '07-dark-home');
    });
    await finish(dark, dpage);

    // ---- 3. Phone: every Recent row takes its own tap; a star tap stars without opening ----
    const phone = await newContext({ phone: true, video: 'phone-home', storageState: state.storage });
    const ppage = await phone.newPage();
    watch(ppage, 'jordan-phone');
    await check(ppage, 'phone: Drive Home fits 390 px, and each Recent row, its star and its edges take their own tap', async () => {
      await caption(ppage, 'Drive Home on a phone');
      await openHome(ppage);
      assert.ok(await noSideScroll(ppage), 'nothing scrolls sideways');
      await hold(ppage);
      await caption(ppage, 'Recent on a phone: each row is its own tap target');
      const table = ppage.getByRole('table', { name: 'Recent' });
      await table.scrollIntoViewIfNeeded();
      await hold(ppage);
      const rows = await table.evaluate((el) => [...el.querySelectorAll('tbody tr')].map((row) => {
        const box = row.getBoundingClientRect();
        const link = row.querySelector('a[data-home-open]');
        const star = row.querySelector('[data-star]');
        const s = star.getBoundingClientRect();
        const midY = box.y + box.height / 2;
        const at = (x, y) => document.elementFromPoint(x, y);
        return {
          name: link.textContent.trim(), height: Math.round(box.height),
          name_tap: at(box.x + 12, midY)?.closest('a[data-home-open]') === link,
          edges: at(box.x + box.width / 2, box.y + 2)?.closest('tr') === row && at(box.x + box.width / 2, box.bottom - 2)?.closest('tr') === row,
          star_tap: at(s.x + s.width / 2, s.y + s.height / 2)?.closest('[data-star]') === star,
          star_size: Math.round(Math.min(s.width, s.height)),
        };
      }));
      assert.equal(rows.length, 6);
      for (const row of rows) {
        assert.ok(row.height >= 44, `${row.name}: row ${row.height} px`);
        assert.ok(row.name_tap && row.edges && row.star_tap, `${row.name}: ${JSON.stringify(row)}`);
      }
      await shot(ppage, '08-phone-home');
      // For the video: each row in turn, outlined, the row and its star.
      for (const name of rows.map((row) => row.name)) {
        await caption(ppage, `${name}: its row opens it, its star stars it`);
        const row = table.locator('tbody tr').filter({ has: ppage.locator(`a[data-home-open][title="${name}"]`) });
        await row.evaluate((el) => { el.style.outline = '3px solid #f59e0b'; el.style.outlineOffset = '-3px'; });
        await hold(ppage, 2000);
        await row.evaluate((el) => { el.style.outline = ''; el.style.outlineOffset = ''; });
      }
      return rows.map((row) => `${row.name}: row ${row.height}px, star ${row.star_size}px`).join(', ');
    });
    await check(ppage, 'phone: tapping a file\'s star stars it and stays on Drive Home', async () => {
      await caption(ppage, 'Tap the star on launch-budget.csv');
      const star = starIn(ppage.getByRole('table', { name: 'Recent' }), 'launch-budget.csv');
      await star.tap();
      await waitPressed(star, true);
      assert.equal(new URL(ppage.url()).pathname, '/drive', 'the tap did not open the file');
      await ppage.getByRole('region', { name: 'Favourites' }).scrollIntoViewIfNeeded();
      const end = Date.now() + 15_000;
      while (!(await favouriteNames(ppage)).includes('launch-budget.csv') && Date.now() < end) await ppage.waitForTimeout(100);
      assert.ok((await favouriteNames(ppage)).includes('launch-budget.csv'), 'it is in Favourites');
      await hold(ppage, 3000);
      await shot(ppage, '09-phone-starred');
    });
    await check(ppage, 'phone: tapping a document\'s name opens it', async () => {
      await caption(ppage, 'Tap Venue brief to open it');
      const link = ppage.getByRole('table', { name: 'Recent' }).getByRole('link', { name: 'Venue brief', exact: true });
      await link.scrollIntoViewIfNeeded();
      await hold(ppage, 800);
      await link.tap();
      await ppage.waitForURL((url) => url.pathname === `/d/${state.ids['Venue brief']}`, { timeout: 30_000 });
      await hold(ppage, 4000);
      await caption(ppage, 'Back to Drive Home');
      await ppage.goBack({ waitUntil: 'domcontentloaded' });
      await ppage.getByRole('region', { name: 'Recent' }).waitFor({ timeout: 30_000 });
      await hold(ppage, 3500);
    });
    await finish(phone, ppage);

    // ---- 4. Who can see and star what ----
    const riley = await newContext();
    const rpage = await riley.newPage();
    watch(rpage, 'riley');
    await check(rpage, 'Riley (not in Launch plans) sees only the shared document: in Shared with me, and none of Jordan\'s files', async () => {
      await signIn(rpage, fixture.people.riley.email);
      await rpage.goto(`${base}/drive/shared`, { waitUntil: 'domcontentloaded' });
      const table = rpage.getByRole('table', { name: 'Shared with me' });
      await table.waitFor({ timeout: 30_000 });
      assert.deepEqual(await table.locator('[data-home-open]').allInnerTexts(), ['Venue brief']);
      await shot(rpage, '10-riley-shared-with-me');
      await openHome(rpage);
      const names = await rpage.locator('table[aria-label="Recent"] [data-home-open]').allInnerTexts().catch(() => []);
      const leaked = names.filter((name) => name !== 'Venue brief' && RECENT_ORDER.includes(name));
      assert.deepEqual(leaked, [], `Riley's Recent: ${names.join(', ')}`);
      await shot(rpage, '11-riley-home');
    });
    await finish(riley, rpage);
    for (const [key, who] of [['riley', 'a member without access'], ['gale', 'a guest'], ['ola', 'someone in another workspace']]) {
      await check(null, `the API: ${who} (${fixture.people[key].name}) gets none of Jordan's files and can't star one`, async () => {
        const token = await apiLogin(fixture.people[key].email);
        const recent = await apiCall(token, 'GET', '/api/drive-files/recent');
        assert.equal(recent.status, 200);
        const seen = (recent.body.files ?? []).filter((file) => FILE_NAMES.includes(file.name));
        assert.deepEqual(seen, [], 'no file of Jordan\'s in Recent');
        const star = await apiCall(token, 'POST', `/api/drive-files/${state.ids['kickoff-notes.txt']}/favorite`);
        assert.equal(star.status, 404, `star answered ${star.status}`);
        const docStar = await apiCall(token, 'POST', `/api/documents/${state.ids['Launch timeline']}/favorite`);
        assert.equal(docStar.status, 404, `document star answered ${docStar.status}`);
        const shared = await apiCall(token, 'GET', '/api/documents/shared');
        const sharedTitles = (shared.body?.documents ?? []).map((doc) => doc.title);
        assert.deepEqual(sharedTitles, key === 'riley' ? ['Venue brief'] : [], `shared: ${sharedTitles.join(', ')}`);
        return `recent 200 (0 of Jordan's files), file star ${star.status}, document star ${docStar.status}, shared [${sharedTitles.join(', ')}]`;
      }).catch(() => {});
    }
    record('no page errors and no 5xx responses', errors.length === 0, errors.join(' | ').slice(0, 500) || undefined);
  } else {
    // ---- 5. Files switched off: Drive Home shows documents only and asks for no file ----
    const off = await newContext({ storageState: state.storage });
    const opage = await off.newPage();
    watch(opage, 'jordan-off');
    await check(opage, 'switched off: Recent lists only the documents, with no type filter', async () => {
      await openHome(opage);
      // As a set: the phone journey opened Venue brief, which may count as recent use.
      assert.deepEqual([...(await recentNames(opage))].sort(), [...DOCUMENT_TITLES].sort());
      assert.equal(await opage.getByRole('button', { name: /^Type:/ }).count(), 0, 'no type filter');
      for (const name of FILE_NAMES) assert.equal(await opage.getByText(name, { exact: true }).count(), 0, `${name} is not shown`);
      await shot(opage, '12-off-home');
    });
    await check(opage, 'switched off: Favourites keeps the starred document and shows no starred file', async () => {
      assert.deepEqual(await favouriteNames(opage), ['Launch timeline']);
      await opage.goto(`${base}/drive/favorites`, { waitUntil: 'domcontentloaded' });
      const table = opage.getByRole('table', { name: 'Favourites' });
      await table.waitFor({ timeout: 30_000 });
      assert.deepEqual(await table.locator('[data-home-open]').allInnerTexts(), ['Launch timeline']);
      await shot(opage, '13-off-favorites-page');
    });
    await check(opage, 'switched off: the pages asked for nothing under /api/drive-files but /capabilities', async () => {
      await opage.waitForTimeout(1000);
      const asked = fileRequests.filter((r) => r.path !== '/api/drive-files/capabilities').map((r) => `${r.method} ${r.path}`);
      assert.deepEqual(asked, []);
      return `${fileRequests.length} capabilities request(s), nothing else`;
    });
    await check(null, 'switched off: the API answers 404 for recent and starred files and for a file star', async () => {
      const token = await apiLogin(fixture.people.jordan.email);
      const answers = [
        (await apiCall(token, 'GET', '/api/drive-files/recent')).status,
        (await apiCall(token, 'GET', '/api/drive-files/favorites')).status,
        (await apiCall(token, 'POST', `/api/drive-files/${state.ids['studio-mark.png']}/favorite`)).status,
      ];
      assert.deepEqual(answers, [404, 404, 404]);
      const recentDocs = await apiCall(token, 'GET', '/api/documents/recent');
      assert.equal(recentDocs.status, 200, 'documents still answer');
    });
    await finish(off, opage);
    record('switched off: no page errors and no 5xx responses', errors.length === 0, errors.join(' | ').slice(0, 500) || undefined);
  }
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  for (const { context } of contexts) await context.close().catch(() => {});
  await browser.close();
  if (cancelled.length) (summary.notes ??= []).push(`[${phase}] API requests the pages cancelled themselves: ${cancelled.join(' | ').slice(0, 1500)}`);
  const logged = await serverErrors();
  record(`${phase === 'off' ? 'switched off: ' : ''}the API logged no 5xx response (api-${phase}.log)`, logged.length === 0,
    logged.join(' | ').slice(0, 1500) || undefined);
  if (phase === 'on') await writeFile(statePath, JSON.stringify({ ...state }, null, 2));
  summary.passed = summary.checks.filter((c) => c.pass).length;
  summary.failed = summary.checks.filter((c) => !c.pass).length;
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
  await rm(videoDir, { recursive: true, force: true });
  if (failed > 0) exitCode = 1;
  process.exit(exitCode);
}
